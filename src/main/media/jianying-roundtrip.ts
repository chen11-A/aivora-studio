import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { resolveActiveVisualTake, resolveEffectiveSpeechTake, resolveShotTrimWindow } from "../../shared/media-selection";
import { computeEpisodeExportSnapshotDigest } from "../../shared/studio-truth";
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
  projectDir: string;
  input: JianyingImportApplyInput;
}): JianyingImportApplyResult {
  const { db, projectDir, input } = params;
  const inspected = inspectInternal({
    db,
    projectDir,
    projectId: input.projectId,
    episodeId: input.episodeId,
    draftDir: input.draftDir,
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

  if (input.expectedRevision && input.expectedRevision !== inspected.result.timelineRevision) {
    return {
      ok: false,
      updatedShotCount: 0,
      updatedSubtitleCount: 0,
      fallbackUsed: null,
      encryptedDetected: false,
      message: "工程时间轴版本已变化，请重新对比草稿后再写回。",
    };
  }

  const applyTiming = input.applyTiming ?? true;
  const applySubtitles = input.applySubtitles ?? true;
  let updatedShotCount = 0;
  let updatedSubtitleCount = 0;

  db.transaction(() => {
    const currentWs = readWorkspaceFromDb(db, input.projectId, projectDir);
    const currentRev = computeEpisodeExportSnapshotDigest(currentWs, input.episodeId);
    if (currentRev !== inspected.result.timelineRevision) {
      throw new Error("工程时间轴在写入事务期间发生变化，已中止写回。");
    }

    const now = new Date().toISOString();

    if (applyTiming) {
      for (const vm of inspected.videoMatches) {
        if (!vm.shot) continue;
        const win = resolveShotTrimWindow(vm.shot);
        const beforeDurMs = Math.round(Math.max(0.5, win.effectiveDurationSec) * 1000);
        const beforeTrimInMs = Math.round(win.trimInSec * 1000);
        const beforeTrimOutMs = Math.round(win.trimOutSec * 1000);

        const nextDurSec = Number(Math.max(0.5, Math.min(30, vm.afterDurationMs / 1000)).toFixed(2));
        const nextTrimInSec =
          vm.afterSrcStartMs !== undefined
            ? Number(Math.max(0, vm.afterSrcStartMs / 1000).toFixed(2))
            : vm.shot.trimInSec;
        const srcSpanSec =
          vm.afterSrcDurationMs !== undefined
            ? Math.max(0.5, vm.afterSrcDurationMs / 1000)
            : nextDurSec;
        const nextTrimOutSec = Number((nextTrimInSec + srcSpanSec).toFixed(2));

        const changed =
          Math.abs(vm.afterDurationMs - beforeDurMs) > TIMING_TOLERANCE_MS ||
          Math.abs(Math.round(nextTrimInSec * 1000) - beforeTrimInMs) > TIMING_TOLERANCE_MS ||
          Math.abs(Math.round(nextTrimOutSec * 1000) - beforeTrimOutMs) > TIMING_TOLERANCE_MS;

        if (changed) {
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

    if (applySubtitles) {
      if (inspected.usesEpisodeCues) {
        const ep = currentWs.episodes.find((e) => e.id === input.episodeId);
        const priorCues = ep?.subtitleCues ?? [];
        const priorById = new Map(priorCues.map((c) => [c.id, c]));
        const nextCues: EpisodeSubtitleCue[] = inspected.textMatches
          .filter((tm) => tm.afterText.trim().length > 0)
          .map((tm, idx) => {
            const prev = tm.cueId ? priorById.get(tm.cueId) : undefined;
            const startSec = Number(Math.max(0, tm.afterStartMs / 1000).toFixed(3));
            const endSec = Number(
              Math.max(startSec + 0.08, (tm.afterStartMs + tm.afterDurationMs) / 1000).toFixed(3),
            );
            return {
              id: prev?.id ?? `cue_jy_${idx + 1}`,
              startSec,
              endSec,
              text: tm.afterText.trim(),
              ...(prev?.speaker ? { speaker: prev.speaker } : {}),
            };
          });
        if (JSON.stringify(nextCues) !== JSON.stringify(priorCues)) {
          db.run(
            `UPDATE episodes SET subtitle_cues_json = ?, updated_at = ? WHERE id = ? AND project_id = ?`,
            JSON.stringify(nextCues),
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
  const normalized = absPath.replaceAll("\\", "/");
  return normalized.startsWith("/") ? `file://${normalized}` : `file:///${normalized}`;
}

/**
 * Generates compliant standard Final Cut Pro XML (.fcpxml) and companion .srt subtitle file
 * for legal, zero-decryption interoperability with Jianying >= 6.0 and external NLEs.
 */
export function exportFcpxmlSrtFallback(params: {
  db: SqliteDriver;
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
    : path.join(projectDir, "exports", `fcpxml_${episode.id}`);
  mkdirSync(outputDir, { recursive: true });

  const width = workspace.project.aspectRatio === "9:16" ? 1080 : 1920;
  const height = workspace.project.aspectRatio === "9:16" ? 1920 : 1080;
  const orderedShots = workspace.shots
    .filter((s) => s.episodeId === episode.id)
    .sort((a, b) => a.orderIndex - b.orderIndex);

  const windows = computeBaselineShotWindows(orderedShots);
  const totalDurationSec =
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
    const offsetSec = (win.startMs / 1000).toFixed(3);
    const durSec = (win.durationMs / 1000).toFixed(3);
    const srcStartSec = (win.srcStartMs / 1000).toFixed(3);
    const visualTake = resolveActiveVisualTake(shot, workspace.takes);
    const speechTake = resolveEffectiveSpeechTake(shot, workspace.takes, workspace.assets).take;

    if (visualTake?.mediaPath) {
      const assetId = `r_vid_${i + 1}`;
      const absMedia = path.resolve(projectDir, visualTake.mediaPath);
      const hasAudio = visualTake.kind === "video" && visualTake.hasAudio !== false ? "1" : "0";
      assetDefs.push(
        `    <asset id="${assetId}" name="${escapeXml(shot.title)}" src="${escapeXml(toFileUrl(absMedia))}" start="0s" duration="${durSec}s" hasVideo="1" hasAudio="${hasAudio}" format="r1"/>`,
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
        `    <asset id="${audioAssetId}" name="${escapeXml(`${shot.speaker || "配音"} - ${shot.title}`)}" src="${escapeXml(toFileUrl(absAudio))}" start="0s" duration="${speechDurSec}s" hasVideo="0" hasAudio="1"/>`,
      );
    }

    if (!episode.subtitleCues?.length && win.subtitleText) {
      srtEntries.push({
        startSec: win.startMs / 1000,
        endSec: (win.startMs + win.durationMs) / 1000,
        text: win.subtitleText,
      });
    }
  }

  if (episode.subtitleCues && episode.subtitleCues.length > 0) {
    for (const cue of episode.subtitleCues) {
      const text = cue.text.trim();
      if (!text) continue;
      srtEntries.push({
        startSec: Math.max(0, cue.startSec),
        endSec: Math.max(cue.startSec + 0.08, cue.endSec),
        text,
      });
    }
  }

  const safeBase = `${workspace.project.name}_${episode.title}`
    .replace(/[<>:"/\\|?*\p{Cc}]/gu, "_")
    .slice(0, 64) || episode.id;
  const fcpxmlPath = path.join(outputDir, `${safeBase}.fcpxml`);
  const srtPath = path.join(outputDir, `${safeBase}.srt`);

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
    `        <sequence format="r1" duration="${totalDurationSec.toFixed(3)}s" tcStart="0s" tcFormat="NDF">`,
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

  writeFileSync(fcpxmlPath, fcpxml, "utf8");
  writeFileSync(srtPath, srtContent, "utf8");

  return {
    ok: true,
    fcpxmlPath,
    srtPath,
    outputDir,
    message: `已合规导出标准 FCPXML + SRT 文件（${orderedShots.length} 镜，${srtEntries.length} 条字幕），可直接导入新版剪映或任意 NLE。`,
  };
}
