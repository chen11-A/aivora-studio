import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { resolveActiveVisualTake, resolveShotTrimWindow } from "../../shared/media-selection";
import { hasRejectedMedia } from "../../shared/rejected-media";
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
import { recordSeamAdoption, snapshotSeamEpisode } from "../storage/seam-adoption-history";
import type { SqliteDriver } from "../storage/sqlite-driver";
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

export { rejectSeamCandidate } from "../storage/seam-candidate-rejection";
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
  if (!prevShot || !nextShot || nextShot.episodeId !== input.episodeId || prevShot.episodeId !== input.episodeId) return { ok: false, message: "找不到对应的接缝镜头" };

  const scanDir = input.scanDropDir;
  const unbound = { ok: false, message: "该回流目录未在当前作品会话中绑定，请重新导出接缝包或手动选择回片。" };
  let scanSha: string | undefined;
  let chosenAbs = input.sourceFilePath?.trim() ? path.resolve(input.sourceFilePath) : "";
  if (scanDir) {
    if (chosenAbs || !isSessionSeamDrop(scanDir, input, deps.projects)) return unbound;
    const dirAbs = path.resolve(scanDir);
    const candidates = nextShot.seamState?.seamContinuations ?? nextShot.performanceSheet?.seamContinuations ?? [];
    const pack = candidates.find(c => c.id === input.candidateId);
    if (!pack || pack.dropDir !== dirAbs || pack.status !== "packed_awaiting_manual_flow" ||
        pack.prevShotId !== prevShot.id || pack.nextShotId !== nextShot.id || pack.placement !== input.placement ||
        pack.handoffTarget !== input.handoffTarget || pack.strategy !== input.strategy) return unbound;
    const existingShas = new Set(candidates.map(c => c.mediaSha256).filter(Boolean));
    const files = readdirSync(dirAbs, { withFileTypes: true })
      .filter((d) => d.isFile() && !d.name.startsWith("."))
      .map((d) => {
        const ext = path.extname(d.name).toLowerCase();
        const full = path.join(dirAbs, d.name);
        return { ext, full, mtimeMs: statSync(full).mtimeMs };
      })
      .filter((f) => !TEMP_EXTS.has(f.ext) && VIDEO_EXTS.has(f.ext))
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    const fresh = files.find(f => {
      if (!lstatSync(f.full).isFile()) return false;
      scanSha = sha256FileSyncChunked(f.full);
      return !existingShas.has(scanSha);
    });
    if (!fresh) {
      return { ok: false, message: files.length === 0 ? "回流目录中尚无可用 MP4/MOV 视频文件" : "回流目录中的视频均已入库为候选" };
    }
    chosenAbs = fresh.full;
  }
  if (!chosenAbs || !existsSync(chosenAbs)) {
    return { ok: false, message: "未选择或找不到有效回片视频文件" };
  }

  const dur = await probeFileDurationSec(chosenAbs, "video");
  if (scanDir && (!isSessionSeamDrop(scanDir, input, deps.projects) || !existsSync(chosenAbs) ||
      !lstatSync(chosenAbs).isFile() || scanSha !== sha256FileSyncChunked(chosenAbs))) return unbound;
  const latestWs = deps.projects.openProject(input.projectId);
  const latest = latestWs.shots.find(s => s.id === nextShot.id && s.episodeId === input.episodeId);
  if (!latest || latestWs.dirPath !== ws.dirPath ||
      !latestWs.shots.some(s => s.id === prevShot.id && s.episodeId === input.episodeId)) return unbound;
  const existing = (latest?.seamState?.seamContinuations ?? latest?.performanceSheet?.seamContinuations)?.find((c) => c.id === input.candidateId);
  if (input.candidateId && (!existing || existing.prevShotId !== prevShot.id || existing.nextShotId !== nextShot.id ||
      (scanDir && existing.dropDir !== path.resolve(scanDir)) || existing.placement !== input.placement || existing.status !== "packed_awaiting_manual_flow")) {
    return { ok: false, message: "接缝包已回流或镜头不匹配，请重新核对。" };
  }
  const staged = stageContentAddressedAsset({ projectDir: ws.dirPath, sourceFilePath: chosenAbs, allowedExts: VIDEO_EXTS, prefix: "seam_" });
  if (scanDir && (staged.mediaSha256 !== scanSha ||
      sha256FileSyncChunked(path.join(ws.dirPath, staged.mediaPath)) !== scanSha)) return unbound;
  let candidateTakeId: string | null = null;
  let finalMediaPath = staged.mediaPath;

  if (input.placement === "replace_next" || input.placement === "replace_prev") {
    const targetShotId = input.placement === "replace_prev" ? prevShot.id : nextShot.id;
    deps.projects.withProjectDb(input.projectId, (db) => {
      importShotTakeInDb(db, ws.dirPath, {
        projectId: input.projectId, shotId: targetShotId, kind: "video",
        sourceFilePath: path.join(ws.dirPath, staged.mediaPath), durationSec: dur, preserveExistingSelection: true,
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
  try {
    return await adoptChecked(deps, input);
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : "接缝采用失败" };
  }
}

async function adoptChecked(
  deps: { projects: ProjectStore },
  input: AdoptSeamCandidateInput,
): Promise<AdoptSeamCandidateResult> {
  const ws = deps.projects.openProject(input.projectId);
  const nextShot = ws.shots.find((s) => s.id === input.nextShotId);
  const candidates = nextShot?.seamState?.seamContinuations ?? nextShot?.performanceSheet?.seamContinuations ?? [];
  const cand = candidates.find((c) => c.id === input.candidateId);
  if (!nextShot || !cand) return { ok: false, message: "找不到指定的接缝候选记录" };
  const candAbs = cand.mediaPath ? resolveConfinedMediaPath(ws.dirPath, cand.mediaPath) : null;
  if (!cand.mediaPath || !candAbs || !existsSync(candAbs)) {
    return { ok: false, message: "候选视频文件缺失或路径受限，无法采用" };
  }
  const prevShot = ws.shots.find((s) => s.id === cand.prevShotId);
  const shots = ws.shots.filter((s) => s.episodeId === input.episodeId).sort((a, b) => a.orderIndex - b.orderIndex);
  if (!prevShot || prevShot.episodeId !== input.episodeId || cand.nextShotId !== nextShot.id ||
      shots[shots.indexOf(prevShot) + 1]?.id !== nextShot.id || cand.status !== "returned_candidate") {
    throw new Error("接缝候选状态已变或不属于本集相邻的两镜。");
  }
  const trim = resolveShotTrimWindow(prevShot);
  if ((cand.sourcePrevTakeId && resolveActiveVisualTake(prevShot, ws.takes)?.id !== cand.sourcePrevTakeId) ||
      (cand.sourcePrevTrimOutSec > 0 && (trim.trimInSec !== cand.sourcePrevTrimInSec || trim.trimOutSec !== cand.sourcePrevTrimOutSec))) {
    throw new Error("接缝前镜版本或剪点已变，请重新核对。");
  }
  const bound = cand.candidateTakeId ? ws.takes.find((t) => t.id === cand.candidateTakeId) : undefined;
  if (cand.candidateTakeId && (!bound || bound.kind !== "video" || bound.rejected ||
      bound.shotId !== (cand.placement === "replace_prev" ? prevShot.id : nextShot.id) ||
      bound.mediaPath !== cand.mediaPath || bound.mediaSha256 !== cand.mediaSha256)) {
    throw new Error("接缝候选已拒绝、缺失或与镜头素材不匹配。");
  }
  const before = snapshotSeamEpisode(deps.projects, input.projectId, input.episodeId);
  const duration = await probeFileDurationSec(candAbs, "video");
  if (!duration || !Number.isFinite(duration) || duration <= 0) throw new Error("无法验证候选视频时长。");
  const now = new Date().toISOString();
  const commit = (write: (db: SqliteDriver) => void, insertedShotId?: string) =>
    deps.projects.withProjectDb(input.projectId, (db) => db.transaction(() => {
      if (snapshotSeamEpisode(deps.projects, input.projectId, input.episodeId) !== before ||
          !cand.mediaSha256 || sha256FileSyncChunked(candAbs) !== cand.mediaSha256) {
        throw new Error("核验期间分集或候选素材已改变，请刷新后重试。");
      }
      if (hasRejectedMedia(deps.projects.openProject(input.projectId), [cand.mediaSha256])) {
        throw new Error("该视频内容已被拒绝，无法通过接缝候选重新采用。");
      }
      write(db);
      recordSeamAdoption(deps.projects, { ...input, before, insertedShotId });
    }));

  if (cand.placement === "replace_next" || cand.placement === "replace_prev") {
    const targetShot = cand.placement === "replace_prev" ? prevShot : nextShot;
    checkPreservedSeamDuration(targetShot, duration);
    const takeId = bound?.id ?? ws.takes.find((t) => t.shotId === targetShot.id && t.kind === "video" &&
      t.mediaPath === cand.mediaPath && t.mediaSha256 === cand.mediaSha256)?.id;
    if (!takeId) throw new Error("指定的接缝候选版本不存在。");
    const audio = input.keepOriginalAudio ? await preserveShotOriginalAudioBeforeVideoSwap({
      projects: deps.projects, projectId: input.projectId, shotId: targetShot.id,
      incomingVideoTakeId: takeId, prepareOnly: true,
    }) : null;
    const audioNote = audio ? "（" + audio.note + "）" : "";
    commit((db) => {
      if (audio && targetShot.nativeAudioEnabled !== false) {
        const source = audio.preservedNativeAudio;
        if (source) {
          const file = resolveConfinedMediaPath(ws.dirPath, source.mediaPath);
          if (!file || sha256FileSyncChunked(file) !== source.mediaSha256) throw new Error("原声素材已改变。");
        }
        deps.projects.updateShot({
          projectId: input.projectId, shotId: targetShot.id,
          nativeAudioEnabled: false, preservedNativeAudio: source,
        });
      } else if (input.keepOriginalAudio === false) {
        restoreShotNativeAudioOnVideoSwap({ projects: deps.projects, projectId: input.projectId, shotId: targetShot.id });
      }
      selectTakeInDb(db, { projectId: input.projectId, shotId: targetShot.id, takeId, kind: "video", verifiedDurationSec: duration },
        audio?.preserved ? "preserved" : undefined);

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
    });
    return {
      ok: true, workspace: deps.projects.openProject(input.projectId),
      message: `已局部采用为「${targetShot.title}」当前视频，旧版与字幕均已保留${audioNote}。`,
    };
  }

  if (duration < 0.5) throw new Error("过渡镜不足 0.5 秒，无法插入。");
  const impact = computeInsertTimelineImpact(ws, input.episodeId, prevShot.id, duration);
  if (!input.confirmTimelineShift) {
    return { ok: false, requiresShiftConfirmation: true, impact, message: `插入过渡镜将顺移时间线，请确认影响范围后再采用：${impact.summary}` };
  }

  const bridgeShotId = `sh_${randomUUID().replaceAll("-", "").slice(0, 10)}`;
  const bridgeTakeId = `tk_${randomUUID().replaceAll("-", "").slice(0, 10)}`;
  const bridgeDur = Number(Math.max(0.5, duration).toFixed(2));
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
    seamContinuations: candidates.map((c) => (c.id === cand.id ? { ...c, status: "adopted" as const, updatedAt: now } : c)),
    seamVisualReview: { status: "pending_watch", prevShotId: bridgeShotId, prevTakeId: bridgeTakeId, nextTakeId: resolveActiveVisualTake(nextShot, ws.takes)?.id ?? null, note: "前序已插入补拍过渡镜，待人眼看片确认", updatedAt: now },
    updatedAt: now,
  });

  commit((db) => {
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
  }, bridgeShotId);

  return {
    ok: true, insertedShotId: bridgeShotId, impact, workspace: deps.projects.openProject(input.projectId),
    message: `已插入 ${bridgeDur.toFixed(1)}s 过渡镜，其余分镜未重拍；后续 ${impact.downstreamShotCount} 镜已按确认方案顺移。`,
  };
}
