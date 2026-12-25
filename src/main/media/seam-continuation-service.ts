import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { isVideoMediaPath, resolveActiveVisualTake, resolveShotTrimWindow } from "../../shared/media-selection";
import { buildSeamVisualReviewSheetPatch, formatTrimSig } from "../../shared/seam-continuity-audit";
import { computeInsertTimelineImpact } from "../../shared/seam-continuation-planner";
import type { EpisodeBgmCue, EpisodeSubtitleCue } from "../../shared/types/domain";
import { ShotPerformanceSheetSchema } from "../../shared/types/performance-sheet";
import type {
  AdoptSeamCandidateInput,
  AdoptSeamCandidateResult,
  ImportSeamCandidateInput,
  ImportSeamCandidateResult,
  SeamContinuationCandidate,
} from "../../shared/types/seam-continuation";
import { sha256FileSyncChunked, stageContentAddressedAsset } from "../storage/cas-file";
import { importShotTakeInDb } from "../storage/media-import";
import type { ProjectStore } from "../storage/project-store";
import { selectTakeInDb, syncEpisodeShotOrdinalsInDb } from "../storage/shot-mutations";
import { markDependentDownstreamSeamsNeedsReview } from "../storage/upstream-seam-invalidation";
import { resolveConfinedMediaPath } from "./media-protocol";
import { probeFileDurationSec } from "./motion-filters";
import {
  checkPreservedSeamDuration,
  preserveShotOriginalAudioBeforeVideoSwap,
  restoreShotNativeAudioOnVideoSwap,
} from "./preserve-original-audio";
import { upsertSeamCandidateOnNextShot } from "./seam-continuation-analysis";
import { isSessionSeamDrop } from "./seam-session-bindings";
import { recordSeamAdoption, snapshotSeamEpisode } from "../storage/seam-adoption-history";
import { checkVideoFileCoverage } from "./source-coverage";
import { probeFfmpegStatus } from "./ffmpeg-locator";

export { submitSeamContinuationViaApi } from "./seam-continuation-api";

const VIDEO_EXTS = new Set([".mp4", ".mov", ".webm", ".m4v", ".mkv"]);
const TEMP_EXTS = new Set([".part", ".crdownload", ".tmp", ".download"]);

function findCandidateTakeId(projects: ProjectStore, projectId: string, shotId: string, sha: string, mediaPath: string): string | null {
  return projects.withProjectDb(projectId, (db) =>
    db.get<{ id: string }>(
      `SELECT id FROM takes WHERE shot_id = ? AND kind = 'video' AND (media_sha256 = ? OR media_path = ?) ORDER BY version_number DESC LIMIT 1`,
      shotId, sha, mediaPath,
    )?.id ?? null,
  );
}

export async function importSeamContinuationCandidate(
  deps: { projects: ProjectStore },
  input: ImportSeamCandidateInput,
): Promise<ImportSeamCandidateResult> {
  const ws = deps.projects.openProject(input.projectId);
  const nextShot = ws.shots.find((s) => s.id === input.nextShotId);
  const prevShot = ws.shots.find((s) => s.id === input.prevShotId);
  if (!prevShot || !nextShot) return { ok: false, message: "找不到对应的接缝镜头" };
  const existing = input.candidateId ? nextShot.performanceSheet?.seamContinuations?.find((c) => c.id === input.candidateId) : undefined;
  if (existing?.status === "discarded") return { ok: false, message: "该候选已拒绝，不能通过回流覆盖历史；请另建并核对新候选。" };

  let chosenAbs = input.sourceFilePath?.trim() ? path.resolve(input.sourceFilePath) : "";
  if (!chosenAbs && input.scanDropDir) {
    const dirAbs = path.resolve(input.scanDropDir);
    if (!isSessionSeamDrop(dirAbs, input)) return { ok: false, message: "该回流目录未在当前作品会话中绑定，请重新导出接缝包或手动选择回片。" };
    if (!existsSync(dirAbs)) return { ok: false, message: `回流目录不存在：${dirAbs}` };
    const existingShas = new Set((nextShot.performanceSheet?.seamContinuations ?? []).map((c) => c.mediaSha256).filter(Boolean));
    const files = readdirSync(dirAbs, { withFileTypes: true })
      .filter((d) => d.isFile() && !d.name.startsWith("."))
      .map((d) => {
        const ext = path.extname(d.name).toLowerCase();
        const full = path.join(dirAbs, d.name);
        return { ext, full, mtimeMs: statSync(full).mtimeMs };
      })
      .filter((f) => !TEMP_EXTS.has(f.ext) && VIDEO_EXTS.has(f.ext))
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    const fresh = files.find((f) => !existingShas.has(sha256FileSyncChunked(f.full)));
    if (!fresh) {
      return { ok: false, message: files.length === 0 ? "回流目录中尚无可用 MP4/MOV 视频文件" : "回流目录中的视频均已入库为候选" };
    }
    chosenAbs = fresh.full;
  }
  if (!chosenAbs || !existsSync(chosenAbs)) {
    return { ok: false, message: "未选择或找不到有效回片视频文件" };
  }
  const incomingHash = sha256FileSyncChunked(chosenAbs);
  if (ws.takes.some((take) => take.rejected && take.mediaSha256 === incomingHash) || ws.shots.some((shot) => (shot.seamState?.seamContinuations ?? shot.performanceSheet?.seamContinuations ?? []).some((candidate) => candidate.status === "discarded" && candidate.mediaSha256 === incomingHash))) return { ok: false, message: "这份素材已被拒绝，请选择不同回片；原记录仍在历史中。" };

  const dur = await probeFileDurationSec(chosenAbs, "video");
  const staged = stageContentAddressedAsset({ projectDir: ws.dirPath, sourceFilePath: chosenAbs, allowedExts: VIDEO_EXTS, prefix: "seam_" });
  let candidateTakeId: string | null = null;
  let finalMediaPath = staged.mediaPath;

  if (input.placement === "replace_next" || input.placement === "replace_prev") {
    const targetShotId = input.placement === "replace_prev" ? prevShot.id : nextShot.id;
    deps.projects.withProjectDb(input.projectId, (db) => {
      importShotTakeInDb(db, ws.dirPath, {
        projectId: input.projectId, shotId: targetShotId, kind: "video",
        sourceFilePath: chosenAbs, durationSec: dur, preserveExistingSelection: true,
      });
    });
    candidateTakeId = findCandidateTakeId(deps.projects, input.projectId, targetShotId, staged.mediaSha256, staged.mediaPath);
    if (candidateTakeId) {
      const latestWs = deps.projects.openProject(input.projectId);
      finalMediaPath = latestWs.takes.find((t) => t.id === candidateTakeId)?.mediaPath ?? finalMediaPath;
    }
  }

  const now = new Date().toISOString();
  const prevWin = resolveShotTrimWindow(prevShot);
  const cand: SeamContinuationCandidate = {
    ...(existing ?? {
      id: input.candidateId || `scand_${randomUUID().replaceAll("-", "").slice(0, 10)}`,
      prevShotId: prevShot.id, nextShotId: nextShot.id, strategy: input.strategy, placement: input.placement,
      handoffTarget: input.handoffTarget, prompt: input.prompt ?? "", actionBeat: input.actionBeat ?? "",
      referenceLabels: [], excludedZoneLabels: [], sourcePrevTakeId: resolveActiveVisualTake(prevShot, ws.takes)?.id ?? null,
      sourcePrevTrimInSec: prevWin.trimInSec, sourcePrevTrimOutSec: prevWin.trimOutSec,
      packDir: null, dropDir: input.scanDropDir ?? null, flowUrl: null, jobId: null, createdAt: now,
    }),
    status: "returned_candidate", candidateTakeId, mediaPath: finalMediaPath,
    mediaSha256: staged.mediaSha256, durationSec: dur, updatedAt: now,
  };
  const updatedWs = upsertSeamCandidateOnNextShot(deps.projects, input.projectId, nextShot.id, cand);
  return {
    ok: true, candidate: cand, workspace: updatedWs,
    message: "回片已挂为该接缝新候选（原定稿、字幕、配音与剪点均未改动），可先双边连播对比再决定是否采用。",
  };
}

export async function adoptSeamContinuationCandidate(
  deps: { projects: ProjectStore },
  input: AdoptSeamCandidateInput,
): Promise<AdoptSeamCandidateResult> {
  const ws = deps.projects.openProject(input.projectId);
  const nextShot = ws.shots.find((s) => s.id === input.nextShotId);
  const cand = nextShot?.performanceSheet?.seamContinuations?.find((c) => c.id === input.candidateId);
  if (!nextShot || !cand) return { ok: false, message: "找不到指定的接缝候选记录" };
  if (nextShot.episodeId !== input.episodeId || cand.nextShotId !== nextShot.id) return { ok: false, message: "候选不属于当前分集或接缝。" };
  if (cand.status === "discarded") return { ok: false, message: "该候选已被拒绝，不能采用。" };
  if (cand.status === "adopted") return { ok: false, message: "该候选已采用，请先撤销后再重新操作。" };
  const candAbs = cand.mediaPath ? resolveConfinedMediaPath(ws.dirPath, cand.mediaPath) : null;
  if (!cand.mediaPath || !candAbs || !existsSync(candAbs)) {
    return { ok: false, message: "候选视频文件缺失或路径受限，无法采用" };
  }
  const prevShot = ws.shots.find((s) => s.id === cand.prevShotId);
  if (!prevShot) return { ok: false, message: "找不到接缝前镜" };
  const now = new Date().toISOString();

  if (cand.placement === "replace_next" || cand.placement === "replace_prev") {
    const before = snapshotSeamEpisode(deps.projects, input.projectId, input.episodeId);
    const targetShot = cand.placement === "replace_prev" ? prevShot : nextShot;
    const ff = await probeFfmpegStatus();
    if (!ff.available || !ff.ffprobePath) return { ok: false, message: "无法核验候选画面和声音覆盖。" };
    const coverage = await checkVideoFileCoverage({ workspace: ws, shot: targetShot, file: candAbs, ffprobePath: ff.ffprobePath, keepOriginalAudio: input.keepOriginalAudio });
    if (coverage) return { ok: false, message: coverage };
    if (input.keepOriginalAudio && targetShot.nativeAudioEnabled !== false && !targetShot.preservedNativeAudio) {
      const original = resolveActiveVisualTake(targetShot, ws.takes), source = original && resolveConfinedMediaPath(ws.dirPath, original.mediaPath);
      if (source && isVideoMediaPath(source)) {
        const originalCoverage = await checkVideoFileCoverage({ workspace: ws, shot: targetShot, file: source, ffprobePath: ff.ffprobePath });
        if (originalCoverage) return { ok: false, message: `原声音画：${originalCoverage}` };
      }
    }
    const effectiveCandDur = cand.durationSec ?? (await probeFileDurationSec(candAbs, "video"));
    let audioNote = "";
    if (input.keepOriginalAudio) {
      try { checkPreservedSeamDuration(targetShot, effectiveCandDur); }
      catch (error) { return { ok: false, message: error instanceof Error ? error.message : "无法保留原声" }; }
      const audioOutcome = await preserveShotOriginalAudioBeforeVideoSwap({
        projects: deps.projects,
        projectId: input.projectId,
        shotId: targetShot.id,
        incomingVideoTakeId: cand.candidateTakeId,
      });
      audioNote = `（${audioOutcome.note}）`;
    } else if (input.keepOriginalAudio === false) {
      restoreShotNativeAudioOnVideoSwap({ projects: deps.projects, projectId: input.projectId, shotId: targetShot.id });
    }
    let takeId = cand.candidateTakeId;
    if (!takeId && cand.mediaSha256) takeId = findCandidateTakeId(deps.projects, input.projectId, targetShot.id, cand.mediaSha256, cand.mediaPath);
    deps.projects.withProjectDb(input.projectId, (db) => {
      if (!takeId) {
        takeId = `tk_${randomUUID().replaceAll("-", "").slice(0, 10)}`;
        const maxVer = db.get<{ v: number | null }>(`SELECT MAX(version_number) AS v FROM takes WHERE shot_id = ? AND kind IN ('image','video')`, targetShot.id)?.v ?? 0;
        db.run(
          `INSERT INTO takes (id, shot_id, kind, version_number, media_path, media_sha256, prompt_snapshot, provider_info, is_selected, duration_sec, created_at)
           VALUES (?, ?, 'video', ?, ?, ?, ?, '接缝回片候选', 0, ?, ?)`,
          takeId, targetShot.id, Number(maxVer) + 1, cand.mediaPath, cand.mediaSha256, cand.prompt, effectiveCandDur, now,
        );
      }
      selectTakeInDb(db, { projectId: input.projectId, shotId: targetShot.id, takeId, kind: "video" });
    });

    let trimNote = "";
    const win = resolveShotTrimWindow(targetShot);
    if (effectiveCandDur && win.trimOutSec > effectiveCandDur + 0.05) {
      const nextOut = Number(Math.max(0.5, effectiveCandDur).toFixed(2));
      const nextIn = Number(Math.min(win.trimInSec, Math.max(0, nextOut - 0.5)).toFixed(2));
      deps.projects.updateShot({ projectId: input.projectId, shotId: targetShot.id, trimInSec: nextIn, trimOutSec: nextOut });
      trimNote = `（原出点 ${win.trimOutSec}s 超出新回片时长，已顺修为 ${nextOut}s）`;
    }

    const updatedWs0 = upsertSeamCandidateOnNextShot(deps.projects, input.projectId, nextShot.id, { ...cand, status: "adopted", updatedAt: now });
    const latestNext = updatedWs0.shots.find((s) => s.id === nextShot.id)!;
    const latestPrev = updatedWs0.shots.find((s) => s.id === prevShot.id)!;
    const resetSheet = buildSeamVisualReviewSheetPatch(latestNext, {
      status: "pending_watch", prevShotId: prevShot.id,
      prevTakeId: resolveActiveVisualTake(latestPrev, updatedWs0.takes)?.id ?? null,
      nextTakeId: resolveActiveVisualTake(latestNext, updatedWs0.takes)?.id ?? null,
      prevTrimSig: formatTrimSig(resolveShotTrimWindow(latestPrev).trimInSec, resolveShotTrimWindow(latestPrev).trimOutSec),
      nextTrimSig: formatTrimSig(resolveShotTrimWindow(latestNext).trimInSec, resolveShotTrimWindow(latestNext).trimOutSec),
      note: "已采用接缝候选版本，待人眼看片确认", updatedAt: now,
    });
    deps.projects.updateShot({ projectId: input.projectId, shotId: nextShot.id, performanceSheet: resetSheet });
    recordSeamAdoption(deps.projects, { projectId: input.projectId, episodeId: input.episodeId, candidateId: cand.id, before });
    return {
      ok: true, workspace: deps.projects.openProject(input.projectId),
      message: `已局部采用为「${targetShot.title}」当前视频，旧版与字幕均已保留${audioNote}${trimNote}。`,
    };
  }

  const impact = computeInsertTimelineImpact(ws, input.episodeId, prevShot.id, cand.durationSec ?? 3);
  if (!input.confirmTimelineShift) {
    return { ok: false, requiresShiftConfirmation: true, impact, message: `插入过渡镜将顺移时间线，请确认影响范围后再采用：${impact.summary}` };
  }

  const bridgeShotId = `sh_${randomUUID().replaceAll("-", "").slice(0, 10)}`;
  const bridgeTakeId = `tk_${randomUUID().replaceAll("-", "").slice(0, 10)}`;
  const bridgeDur = Number(Math.max(0.5, cand.durationSec ?? 3).toFixed(2));
  const charIds = Array.from(new Set([...nextShot.characterAssetIds, ...prevShot.characterAssetIds]));
  const propIds = Array.from(new Set([...(nextShot.propAssetIds ?? []), ...(prevShot.propAssetIds ?? [])]));
  const prevCont = prevShot.performanceSheet?.continuityOut ?? prevShot.performanceSheet?.continuityIn;
  const nextCont = nextShot.performanceSheet?.continuityIn;
  const bridgeIn = nextCont ? { ...nextCont, propHolders: prevCont?.propHolders ?? nextCont.propHolders } : prevCont;
  const bridgeOut = nextCont ?? prevCont;
  const bridgeChanges = (bridgeOut?.propHolders ?? []).flatMap((op) => {
    const ip = bridgeIn?.propHolders?.find((p) => p.propName === op.propName);
    return ip && ip.holder !== op.holder
      ? [{ kind: "prop_transfer" as const, propName: op.propName, fromHolder: ip.holder, toHolder: op.holder, summary: cand.actionBeat || "接缝补拍交接", storyJustification: "接缝补拍完成交接" }]
      : [];
  });
  const bridgeSheet = ShotPerformanceSheetSchema.parse({
    intent: cand.actionBeat || "接缝补拍过渡镜", openingState: "",
    beats: [{ order: 1, timeRange: `0.0-${bridgeDur.toFixed(1)}s`, action: cand.actionBeat || cand.prompt || "过渡衔接" }],
    keepConstraints: [], endingState: "",
    continuityIn: bridgeIn, continuityOut: bridgeOut,
    ...(bridgeChanges.length > 0 ? { allowedChanges: bridgeChanges } : {}),
    seamVisualReview: { status: "pending_watch", prevShotId: prevShot.id, prevTakeId: resolveActiveVisualTake(prevShot, ws.takes)?.id ?? null, nextTakeId: bridgeTakeId, note: "新插入的接缝过渡镜，待看片核验", updatedAt: now },
    sourceMode: "offline_draft", providerSummary: "接缝补拍插入镜", dependencyDigest: "", updatedAt: now,
  });
  const fallbackSheet = {
    intent: nextShot.visualPrompt || nextShot.title, openingState: "",
    beats: [{ order: 1, timeRange: `0.0-${Math.max(0.5, nextShot.durationSec).toFixed(1)}s`, action: nextShot.title }],
    keepConstraints: [], endingState: "", sourceMode: "offline_draft" as const, providerSummary: "接缝续拍", dependencyDigest: "", updatedAt: now,
  };
  const nextSheetWithAdopted = ShotPerformanceSheetSchema.parse({
    ...(nextShot.performanceSheet ?? fallbackSheet),
    seamContinuations: (nextShot.performanceSheet?.seamContinuations ?? []).map((c) => (c.id === cand.id ? { ...c, status: "adopted" as const, updatedAt: now } : c)),
    seamVisualReview: { status: "pending_watch", prevShotId: bridgeShotId, prevTakeId: bridgeTakeId, nextTakeId: resolveActiveVisualTake(nextShot, ws.takes)?.id ?? null, note: "前序已插入补拍过渡镜，待人眼看片确认", updatedAt: now },
    updatedAt: now,
  });

  deps.projects.withProjectDb(input.projectId, (db) => {
    db.transaction(() => {
      const rows = db.all<{ id: string }>(`SELECT id FROM shots WHERE episode_id = ? ORDER BY order_index ASC, id ASC`, input.episodeId);
      const prevIdx = rows.findIndex((r) => r.id === prevShot.id);
      if (prevIdx < 0) throw new Error("找不到前镜排序位置");
      for (let i = rows.length - 1; i > prevIdx; i -= 1) {
        db.run(`UPDATE shots SET order_index = ?, updated_at = ? WHERE id = ?`, i + 1, now, rows[i]!.id);
      }
      db.run(
        `INSERT INTO shots (
           id, scene_id, episode_id, order_index, title, scale, camera_move, duration_sec,
           visual_prompt, dialogue, speaker, speaker_status, subtitle, performance_sheet_json,
           character_asset_ids_json, prop_asset_ids_json, selected_video_take_id, updated_at
         ) VALUES (?, ?, ?, ?, ?, '中景', '固定', ?, ?, '', '', 'none', '', ?, ?, ?, ?, ?)`,
        bridgeShotId, nextShot.sceneId, input.episodeId, prevIdx + 1,
        `镜 ${String(prevIdx + 2).padStart(2, "0")} · 接缝补拍`,
        bridgeDur, cand.prompt || cand.actionBeat, JSON.stringify(bridgeSheet),
        JSON.stringify(charIds), JSON.stringify(propIds), bridgeTakeId, now,
      );
      db.run(
        `INSERT INTO takes (id, shot_id, kind, version_number, media_path, media_sha256, prompt_snapshot, provider_info, is_selected, duration_sec, created_at)
         VALUES (?, ?, 'video', 1, ?, ?, ?, '接缝补拍过渡镜', 1, ?, ?)`,
        bridgeTakeId, bridgeShotId, cand.mediaPath, cand.mediaSha256, cand.prompt, bridgeDur, now,
      );
      const nextSeamJson = JSON.stringify({ ...(nextShot.seamState ?? {}), seamContinuations: nextSheetWithAdopted.seamContinuations, seamVisualReview: nextSheetWithAdopted.seamVisualReview });
      db.run(`UPDATE shots SET performance_sheet_json = ?, seam_state_json = ?, updated_at = ? WHERE id = ?`, JSON.stringify(nextSheetWithAdopted), nextSeamJson, now, nextShot.id);
      syncEpisodeShotOrdinalsInDb(db, input.episodeId);

      const epRow = db.get<{ subtitle_cues_json: string | null; subtitle_cut_digest: string | null; bgm_cues_json: string | null }>(
        `SELECT subtitle_cues_json, subtitle_cut_digest, bgm_cues_json FROM episodes WHERE id = ?`, input.episodeId,
      );
      if (input.shiftEpisodeSubtitles && epRow?.subtitle_cues_json && !epRow.subtitle_cut_digest) {
        const shiftedSubs = (JSON.parse(epRow.subtitle_cues_json) as EpisodeSubtitleCue[]).map((c) =>
          c.startSec >= impact.cutTimeSec - 0.05
            ? { ...c, startSec: Number((c.startSec + bridgeDur).toFixed(3)), endSec: Number((c.endSec + bridgeDur).toFixed(3)) }
            : c,
        );
        db.run(`UPDATE episodes SET subtitle_cues_json = ?, updated_at = ? WHERE id = ?`, JSON.stringify(shiftedSubs), now, input.episodeId);
      }
      if (epRow?.bgm_cues_json) {
        const shiftedBgm = (JSON.parse(epRow.bgm_cues_json) as EpisodeBgmCue[]).map((c) => ({
          ...c,
          startShotIndex: c.startShotIndex > prevIdx ? c.startShotIndex + 1 : c.startShotIndex,
          endShotIndex: c.endShotIndex > prevIdx ? c.endShotIndex + 1 : c.endShotIndex,
        }));
        db.run(`UPDATE episodes SET bgm_cues_json = ?, updated_at = ? WHERE id = ?`, JSON.stringify(shiftedBgm), now, input.episodeId);
      }
      markDependentDownstreamSeamsNeedsReview(db, { sourceShotId: bridgeShotId, reason: "已插入接缝过渡镜，请重新看片确认", now });
      db.run(`UPDATE projects SET updated_at = ? WHERE id = ?`, now, input.projectId);
    });
  });

  return {
    ok: true, insertedShotId: bridgeShotId, impact, workspace: deps.projects.openProject(input.projectId),
    message: `已插入 ${bridgeDur.toFixed(1)}s 过渡镜，其余分镜未重拍；后续 ${impact.downstreamShotCount} 镜已按确认方案顺移。`,
  };
}
