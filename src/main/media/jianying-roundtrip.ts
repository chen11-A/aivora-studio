import { clipSubtitles } from "./clip-subtitles";
import { isEpisodeFrozen } from "../../shared/rework-impact";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { resolveActiveVisualTake, resolveEffectiveSpeechTake, resolveShotTrimWindow } from "../../shared/media-selection";
import { randomUUID } from "node:crypto";
import { episodeSubtitleCutDigest } from "../../shared/episode-subtitle-track";
import { EpisodeSubtitleCueSchema } from "../../shared/types/domain";
import { exchangeCues, type JianyingClock } from "./jianying-clock";
import type { EpisodeSubtitleCue } from "../../shared/types/domain";
import type {
  FcpxmlSrtFallbackInput,
  FcpxmlSrtFallbackResult,
  JianyingImportApplyInput,
  JianyingImportApplyResult,
  JianyingInspectResult,
} from "../../shared/types/jianying-roundtrip";
import { readWorkspaceFromDb } from "../storage/project-reader";
import type { SqliteDriver } from "../storage/sqlite-driver";
import { TIMING_TOLERANCE_MS, computeBaselineShotWindows } from "./jianying-format";

import { inspectInternal } from "./jianying-inspection";

/**
 * Inspects a Jianying draft directory using strict plaintext vs v6+ encrypted detection.
 * For <= 5.9 plaintext drafts, computes a 3-way diff against the AIVORA episode timeline.
 * For >= 6.0 encrypted drafts, blocks parsing without decryption and recommends FCPXML+SRT.
 */
export function inspectJianyingDraftDiff(params: {
  db: SqliteDriver;
  clock?: JianyingClock;
  projectDir: string;
  projectId: string;
  episodeId: string;
  draftDir: string;
}): JianyingInspectResult {
  return inspectInternal(params).result;
}

/**
 * Applies verified <= 5.9 plaintext Jianying draft timing and subtitle diffs back into SQLite
 * inside a single atomic transaction guarded by `expectedRevision`.
 * Rejects >= 6.0 encrypted drafts without attempting decryption.
 */
export function applyJianyingDraftDiff(params: {
  db: SqliteDriver;
  clock?: JianyingClock;
  projectDir: string;
  input: JianyingImportApplyInput;
}): JianyingImportApplyResult {
  const { db, projectDir, input } = params;
  const inspected = inspectInternal({
    db,
    projectDir,
    projectId: input.projectId,
    episodeId: input.episodeId,
    draftDir: input.draftDir, clock: params.clock,
  });

  if (inspected.result.encryptedDetected) {
    return {
      ok: false,
      updatedShotCount: 0,
      updatedSubtitleCount: 0,
      fallbackUsed: "fcpxml_srt",
      encryptedDetected: true,
      message: inspected.result.message,
    };
  }

  if (!inspected.result.ok) {
    return {
      ok: false,
      updatedShotCount: 0,
      updatedSubtitleCount: 0,
      fallbackUsed: null,
      encryptedDetected: false,
      message: inspected.result.message,
    };
  }

  if (!input.expectedRevision || input.expectedRevision !== inspected.result.timelineRevision) {
    return {
      ok: false,
      updatedShotCount: 0,
      updatedSubtitleCount: 0,
      fallbackUsed: null,
      encryptedDetected: false,
      message: "工程时间轴版本已变化或剪映草稿已变更，请重新对比草稿后再写回。",
    };
  }

  const applyTiming = (input.applyTiming ?? true) === true;
  const applySubtitles = (input.applySubtitles ?? true) === true;
  const subtitleChange = inspected.result.diffs.some(d => d.trackType === "text" && d.changeKind !== "unchanged");
  if (!applyTiming && !applySubtitles) throw new Error("请明确选择时序或字幕后再写回。");
  if (params.clock && applyTiming && inspected.result.diffs.some(d => d.trackType === "video" &&
      (d.changeKind === "reordered" || d.changeKind === "added" || d.changeKind === "deleted")))
    throw new Error("当前草稿存在增删或重排，不能按原镜头安全写回时序。可取消时序写回，单独核对字幕。");
  let updatedShotCount = 0;
  let updatedSubtitleCount = 0;

  db.transaction(() => {
    const currentWs = readWorkspaceFromDb(db, input.projectId, projectDir);
    if (isEpisodeFrozen(currentWs, input.episodeId)) throw new Error("本集已冻结，不能写回剪映改动。");
    const currentRev = inspectInternal({ db, projectDir, projectId: input.projectId, episodeId: input.episodeId,
      draftDir: input.draftDir, clock: params.clock }).result.timelineRevision;
    if (currentRev !== inspected.result.timelineRevision) {
      throw new Error("工程时间轴在写入事务期间发生变化，已中止写回。");
    }

    const now = new Date().toISOString();

    let expectedStart = 0;
    if (applyTiming) {
      for (const vm of inspected.videoMatches) {
        if (!vm.shot) continue;
        if (params.clock) {
          if (Math.abs(vm.afterStartMs - expectedStart) > 16)
            throw new Error("草稿存在额外空隙或转场重叠，当前剪辑无法准确还原，请核对后再写回。");
          const record = params.clock.plan.shots.find(s => s.shot.id === vm.shot!.id);
          expectedStart += vm.afterDurationMs - Math.round((record?.outgoingTransition?.overlapReductionSec ?? 0) * 1000);
        }
        const win = resolveShotTrimWindow(vm.shot);
        const beforeDurMs = vm.originalDurationMs ?? Math.round(Math.max(0.5, win.effectiveDurationSec) * 1000);
        const beforeTrimInMs = Math.round(win.trimInSec * 1000);
        const beforeTrimOutMs = Math.round(win.trimOutSec * 1000);

        if ((vm.afterDurationMs < 500 || vm.afterDurationMs > 30_000) && vm.afterDurationMs !== beforeDurMs)
          throw new Error("镜头时长超出可写范围，未裁短或延长。");
        const nextTrimInSec = Number(((vm.afterSrcStartMs ?? beforeTrimInMs) / 1000).toFixed(2));
        const srcSpanSec = vm.afterSrcDurationMs !== undefined ? vm.afterSrcDurationMs / 1000
          : vm.afterDurationMs === beforeDurMs ? win.sourceDurationSec
          : (vm.afterDurationMs / 1000 - win.freezeTailSec) * win.playbackRate;
        const nextTrimOutSec = Number((nextTrimInSec + srcSpanSec).toFixed(2));

        const changed =
          Math.abs(vm.afterDurationMs - beforeDurMs) > TIMING_TOLERANCE_MS ||
          Math.abs(Math.round(nextTrimInSec * 1000) - beforeTrimInMs) > TIMING_TOLERANCE_MS ||
          Math.abs(Math.round(nextTrimOutSec * 1000) - beforeTrimOutMs) > TIMING_TOLERANCE_MS;

        if (changed) {
          if (vm.shot.locked) throw new Error("草稿修改了锁定镜头的裁窗，请先解锁后重新对比。");
          if (srcSpanSec < 0.5 || srcSpanSec > 30 || nextTrimOutSec > 60 ||
              Math.abs(srcSpanSec / win.playbackRate + win.freezeTailSec - vm.afterDurationMs / 1000) > 0.016)
            throw new Error("源裁窗与成片时长不匹配，可能含变速、配音延长或定格，请先核对镜头。");
          const media = resolveActiveVisualTake(vm.shot, currentWs.takes);
          if (params.clock && media?.kind === "video" && media.durationSec && nextTrimOutSec > media.durationSec + 0.016)
            throw new Error("源裁窗超出已选视频，未写回。");
          const nextDurSec = Number(srcSpanSec.toFixed(2));
          db.run(
            `UPDATE shots SET duration_sec = ?, trim_in_sec = ?, trim_out_sec = ?, updated_at = ? WHERE id = ? AND episode_id = ?`,
            nextDurSec,
            nextTrimInSec,
            nextTrimOutSec,
            now,
            vm.shot.id,
            input.episodeId,
          );
          updatedShotCount += 1;
        }
      }
    }

    if (applySubtitles && subtitleChange) {
      if (inspected.usesEpisodeCues || params.clock) {
        const ep = currentWs.episodes.find((e) => e.id === input.episodeId);
        const priorCues = params.clock ? exchangeCues(currentWs, params.clock.plan) : ep?.subtitleCues ?? [];
        if (!inspected.textMatches.length || inspected.textMatches.length > 2000 ||
            inspected.textMatches.some(tm => tm.afterDurationMs < 50 || !tm.afterText.trim()))
          throw new Error("字幕轨为空、条目过多、缺字或显示时长无效，未覆盖原字幕。");
        const priorById = new Map(priorCues.map((c) => [c.id, c]));
        const nextCues: EpisodeSubtitleCue[] = inspected.textMatches
          .filter((tm) => tm.afterText.trim().length > 0)
          .map((tm) => {
            const finish = applyTiming ? expectedStart : (params.clock?.plan.totalDurationSec ?? 0) * 1000;
            if (params.clock && tm.afterStartMs + tm.afterDurationMs > finish + 1)
              throw new Error("字幕超出成片时间，请先核对草稿及同步时序选项。");
            const prev = tm.cueId ? priorById.get(tm.cueId) : undefined;
            const startSec = Number(Math.max(0, tm.afterStartMs / 1000).toFixed(3));
            const endSec = Number(
              ((tm.afterStartMs + tm.afterDurationMs) / 1000).toFixed(3),
            );
            return EpisodeSubtitleCueSchema.parse({
              id: prev?.id ?? "cue_jy_" + randomUUID(),
              startSec,
              endSec,
              text: tm.afterText.trim(),
              ...(prev?.speaker ? { speaker: prev.speaker } : {}),
            });
          });
        if (JSON.stringify(nextCues) !== JSON.stringify(priorCues)) {
          db.run(
            `UPDATE episodes SET subtitle_cues_json = ?, subtitle_cut_digest = ?, updated_at = ? WHERE id = ? AND project_id = ?`,
            JSON.stringify(nextCues), episodeSubtitleCutDigest(readWorkspaceFromDb(db, input.projectId, projectDir), input.episodeId),
            now,
            input.episodeId,
            input.projectId,
          );
          updatedSubtitleCount += Math.max(1, nextCues.length);
        }
      } else {
        for (const tm of inspected.textMatches) {
          if (!tm.shotId) continue;
          const shot = currentWs.shots.find((s) => s.id === tm.shotId);
          if (!shot) continue;
          const prevSub = (shot.subtitle || shot.dialogue || "").trim();
          const nextSub = tm.afterText.trim();
          if (nextSub !== prevSub) {
            if (shot.locked) throw new Error("草稿修改了锁定镜头的字幕，请先解锁后重新对比。");
            db.run(
              `UPDATE shots SET subtitle = ?, updated_at = ? WHERE id = ? AND episode_id = ?`,
              nextSub,
              now,
              shot.id,
              input.episodeId,
            );
            updatedSubtitleCount += 1;
          }
        }
      }
    }

    if (updatedShotCount > 0 || updatedSubtitleCount > 0) {
      db.run(`UPDATE episodes SET updated_at = ? WHERE id = ?`, now, input.episodeId);
      db.run(`UPDATE projects SET updated_at = ? WHERE id = ?`, now, input.projectId);
    }
  });

  const updatedWorkspace = readWorkspaceFromDb(db, input.projectId, projectDir);
  return {
    ok: true,
    updatedShotCount,
    updatedSubtitleCount,
    fallbackUsed: null,
    encryptedDetected: false,
    message: `已从明文草稿安全写回 ${updatedShotCount} 个镜头时序与 ${updatedSubtitleCount} 条字幕变更。`,
    workspace: updatedWorkspace,
  };
}

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function formatSrtTimestamp(sec: number): string {
  const totalMs = Math.max(0, Math.round(sec * 1000));
  const hours = Math.floor(totalMs / 3_600_000);
  const minutes = Math.floor(totalMs / 60_000) % 60;
  const seconds = Math.floor(totalMs / 1000) % 60;
  const ms = totalMs % 1000;
  const pad = (n: number, len = 2) => String(n).padStart(len, "0");
  return `${pad(hours)}:${pad(minutes)}:${pad(seconds)},${pad(ms, 3)}`;
}

function toFileUrl(absPath: string): string {
  return pathToFileURL(absPath).href;
}

/**
 * Generates compliant standard Final Cut Pro XML (.fcpxml) and companion .srt subtitle file
 * for legal, zero-decryption interoperability with Jianying >= 6.0 and external NLEs.
 */
export function exportFcpxmlSrtFallback(params: {
  db: SqliteDriver;
  clock?: JianyingClock;
  projectDir: string;
  input: FcpxmlSrtFallbackInput;
}): FcpxmlSrtFallbackResult {
  const { db, projectDir, input } = params;
  const workspace = readWorkspaceFromDb(db, input.projectId, projectDir);
  const episode = workspace.episodes.find((e) => e.id === input.episodeId);
  if (!episode) {
    return { ok: false, message: "分集不存在" };
  }

  const outputDir = input.outputDir?.trim()
    ? path.resolve(input.outputDir)
    : path.join(projectDir, "exports", `fcpxml_${episode.id}_${randomUUID().slice(0, 8)}`);
  mkdirSync(outputDir, { recursive: true });

  const width = workspace.project.aspectRatio === "9:16" ? 1080 : 1920;
  const height = workspace.project.aspectRatio === "9:16" ? 1920 : 1080;
  const orderedShots = workspace.shots
    .filter((s) => s.episodeId === episode.id)
    .sort((a, b) => a.orderIndex - b.orderIndex);

  const windows = computeBaselineShotWindows(orderedShots, params.clock);
  const track = params.clock ? exchangeCues(workspace, params.clock.plan) : episode.subtitleCues;
  const totalDurationSec = params.clock ? Math.round(params.clock.plan.totalDurationSec * 1000) / 1000 :
    windows.length > 0
      ? Number(
          Math.max(
            0.5,
            (windows[windows.length - 1]!.startMs + windows[windows.length - 1]!.durationMs) / 1000,
          ).toFixed(3),
        )
      : 0;

  const assetDefs: string[] = [];
  const spineClips: string[] = [];
  const srtEntries: Array<{ startSec: number; endSec: number; text: string }> = [];

  for (let i = 0; i < windows.length; i += 1) {
    const win = windows[i]!;
    const shot = win.shot;
    // Raw-media fallback uses a hard cut at the midpoint of each dissolve.
    // Round absolute boundaries so fractional-frame error never accumulates.
    const prior = windows[i - 1];
    const next = windows[i + 1];
    const inHandle = prior ? Math.max(0, (prior.startMs + prior.durationMs - win.startMs) / 2) : 0;
    const outHandle = next ? Math.max(0, (win.startMs + win.durationMs - next.startMs) / 2) : 0;
    const startFrame = Math.round((win.startMs + inHandle) * 0.03);
    const endFrame = Math.round((win.startMs + win.durationMs - outHandle) * 0.03);
    const offsetSec = startFrame + "/30";
    const durSec = (endFrame - startFrame) + "/30";
    const rate = resolveShotTrimWindow(shot).playbackRate;
    const sourceStart = win.srcStartMs + Math.min(win.srcDurationMs, Math.round(inHandle * rate));
    const srcStartSec = sourceStart + "/1000";
    const visualTake = resolveActiveVisualTake(shot, workspace.takes);
    const speechTake = resolveEffectiveSpeechTake(shot, workspace.takes, workspace.assets).take;

    if (visualTake?.mediaPath) {
      const assetId = `r_vid_${i + 1}`;
      const absMedia = path.resolve(projectDir, visualTake.mediaPath);
      const hasAudio = visualTake.kind === "video" && visualTake.hasAudio !== false ? "1" : "0";
      assetDefs.push(
        `    <asset id="${assetId}" name="${escapeXml(shot.title)}" start="0s" duration="${Math.max(win.srcStartMs + win.srcDurationMs, Math.round((visualTake.durationSec ?? 0) * 1000))}/1000s" hasVideo="1" hasAudio="${hasAudio}" format="r1"><media-rep kind="original-media" src="${escapeXml(toFileUrl(absMedia))}"/></asset>`,
      );
      spineClips.push(
        `            <asset-clip ref="${assetId}" offset="${offsetSec}s" name="${escapeXml(shot.title)}" duration="${durSec}s" start="${srcStartSec}s" format="r1"/>`,
      );
    } else {
      spineClips.push(
        `            <gap name="${escapeXml(shot.title)}" offset="${offsetSec}s" duration="${durSec}s" start="0s"/>`,
      );
    }

    if (speechTake?.mediaPath) {
      const audioAssetId = `r_aud_${i + 1}`;
      const absAudio = path.resolve(projectDir, speechTake.mediaPath);
      const speechDurSec = Math.max(0.1, speechTake.durationSec ?? win.durationMs / 1000).toFixed(3);
      assetDefs.push(
        `    <asset id="${audioAssetId}" name="${escapeXml(`${shot.speaker || "配音"} - ${shot.title}`)}" start="0s" duration="${Math.round(Number(speechDurSec) * 1000)}/1000s" hasVideo="0" hasAudio="1"><media-rep kind="original-media" src="${escapeXml(toFileUrl(absAudio))}"/></asset>`,
      );
    }

    if (!params.clock && !track?.length && win.subtitleText) {
      srtEntries.push({
        startSec: win.startMs / 1000,
        endSec: (win.startMs + win.durationMs) / 1000,
        text: win.subtitleText,
      });
    }
  }

  if (track?.length) {
    for (const cue of track) {
      const text = cue.text.trim();
      if (!text || !Number.isFinite(cue.startSec) || !Number.isFinite(cue.endSec)) continue;
      const startSec = Math.max(0, Math.round(cue.startSec * 1000) / 1000);
      const endSec = Math.min(totalDurationSec, Math.round(cue.endSec * 1000) / 1000);
      if (endSec > startSec) srtEntries.push({ startSec, endSec, text });
    }
  }

  const safeBase = `${workspace.project.name}_${episode.title}`
    .replace(/[<>:"/\\|?*\p{Cc}]/gu, "_")
    .slice(0, 64) || episode.id;
  const fcpxmlPath = path.join(outputDir, `${safeBase}.fcpxml`);
  const srtPath = path.join(outputDir, `${safeBase}.srt`);

  const clip = input.clip;
  if (clip !== undefined && (!clip || !Number.isSafeInteger(clip.startMs) || !Number.isSafeInteger(clip.endMs) ||
      clip.startMs < 0 || clip.endMs <= clip.startMs || clip.endMs > Math.round(totalDurationSec * 1000)))
    return { ok: false, message: "片段需在成片内，终点须晚于起点。整集长度 " + totalDurationSec + " 秒。" };
  const clipSrtPath = clip && path.join(outputDir, safeBase + "_" + clip.startMs + "-" + clip.endMs + "ms.srt");
  const local = clip && clipSubtitles(srtEntries.map(c => ({ start: c.startSec, end: c.endSec, text: c.text })),
    clip.startMs / 1000, (clip.endMs - clip.startMs) / 1000, totalDurationSec, workspace.project.aspectRatio === "9:16");

  const fcpxml = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    "<!DOCTYPE fcpxml>",
    '<fcpxml version="1.10">',
    "  <resources>",
    `    <format id="r1" name="FFVideoFormat1080p30" frameDuration="100/3000s" width="${width}" height="${height}"/>`,
    ...assetDefs,
    "  </resources>",
    "  <library>",
    `    <event name="${escapeXml(workspace.project.name)}">`,
    `      <project name="${escapeXml(episode.title)}">`,
    `        <sequence format="r1" duration="${Math.round(totalDurationSec * 30)}/30s" tcStart="0s" tcFormat="NDF">`,
    "          <spine>",
    ...spineClips,
    "          </spine>",
    "        </sequence>",
    "      </project>",
    "    </event>",
    "  </library>",
    "</fcpxml>",
    "",
  ].join("\n");

  const srtContent = srtEntries
    .map((entry, idx) => {
      return `${idx + 1}\n${formatSrtTimestamp(entry.startSec)} --> ${formatSrtTimestamp(entry.endSec)}\n${entry.text}`;
    })
    .join("\n\n") + (srtEntries.length > 0 ? "\n" : "");

  if (existsSync(fcpxmlPath) || existsSync(srtPath) || (clipSrtPath && existsSync(clipSrtPath))) return { ok: false, message: "目标已有同名文件，请改选目录。" };
  writeFileSync(fcpxmlPath, fcpxml, { encoding: "utf8", flag: "wx" });
  writeFileSync(srtPath, srtContent, { encoding: "utf8", flag: "wx" });
  if (clipSrtPath && local) writeFileSync(clipSrtPath, local.srt, { encoding: "utf8", flag: "wx" });

  return {
    ok: true,
    fcpxmlPath, clipSrtPath,
    srtPath,
    outputDir,
    message: (local ? `另附片段 [${local.originMs}, ${local.endExclusiveMs}) 毫秒归零字幕 ${local.cueCount} 条。` : "") + `已导出 FCPXML + SRT（${orderedShots.length} 镜，${srtEntries.length} 条字幕）。字幕按成片时间排列。XML 按 30 fps、溶解中点硬切，叠层需另核。变速、定格和混音请用精剪包并在客户端复核。`,
  };
}
