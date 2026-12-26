import { isEpisodeSubtitleTrackStale } from "../../shared/episode-subtitle-track";
import { frameBoundary, readFrameClock } from "../media/frame-clock";
import { assertCutGrid, planAstraCut } from "./astra-cut";
import { createHash, randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import { isVideoMediaPath, resolveEffectiveSpeechTake, resolvePreviewVisualTake, resolveShotTrimWindow } from "../../shared/media-selection";
import {
  type AstraAppliedChange,
  type AstraApplyChangeInput,
  type AstraFieldDiff,
  type AstraLocalToolResult,
  type AstraRunLocalToolInput,
  type AstraUndoChangeInput,
} from "../../shared/types/astra-local-tools";
import type { ProjectWorkspace } from "../../shared/types/domain";
import { hashConfinedFile } from "../jobs/locked-media-integrity";
import { applyMcpChange, proposeMcpChange, rejectMcpChange, simulateMcpChangeWorkspace, undoMcpChange } from "../mcp/mcp-change-review";
import { probeFfmpegStatus, runMediaBinary } from "../media/ffmpeg-locator";
import { resolveConfinedMediaPath } from "../media/media-protocol";
import { getEpisodePreviewTimeline } from "../media/preview-timeline";
import { probeLastIncludedVideoTimeSec } from "../media/video-selection-frame";
import type { ProjectStore } from "../storage/project-store";
import { buildShotFeedbackContext } from "../storage/shot-feedback";

import { renderIsolatedShotPreview } from "./astra-shot-preview";
import { selectAuthorizedTool } from "./astra-suggestions";
export { suggestAstraLocalTools, listAstraSuggestionTurns, type AstraModelRequestPayload, type AstraLocalTextModel } from "./astra-suggestions";

const MAX_STAGE_BYTES = 2 * 1024 * 1024 * 1024; // 2 GiB
const APPROVAL_TTL_MS = 10 * 60_000;

const pendingApprovals = new Map<
  string,
  {
    projectId: string;
    shotId: string;
    turnId: string;
    changeId: string;
    fingerprint: string;
    mediaDigest: string;
    episodeId: string;
    expiresAt: number;
  }
>();

function relevantMedia(ws: ProjectWorkspace, episodeId: string) {
  const takes = ws.shots
    .filter((shot) => shot.episodeId === episodeId)
    .flatMap((shot) => [
      resolvePreviewVisualTake(shot, ws.takes),
      resolveEffectiveSpeechTake(shot, ws.takes, ws.assets).take,
    ])
    .filter((take): take is NonNullable<typeof take> => take !== null);
  return [
    ...ws.shots.flatMap(s => s.episodeId === episodeId && s.preservedNativeAudio
      ? [{ path: s.preservedNativeAudio.mediaPath, expected: s.preservedNativeAudio.mediaSha256 }] : []),
    ...takes.map((t) => ({ path: t.mediaPath, expected: t.mediaSha256 })),
    ...ws.assets
      .filter((a) => a.mediaPath)
      .map((a) => ({ path: a.mediaPath!, expected: a.mediaSha256 })),
  ];
}

function verifiedMedia(ws: ProjectWorkspace, episodeId: string): string {
  const paths = relevantMedia(ws, episodeId);
  const files = paths.map(({ path: rel, expected }) => {
    const hash = hashConfinedFile(ws.dirPath, rel);
    if (!hash || (expected && hash !== expected)) {
      throw new Error("素材丢失或字节摘要不一致，请重新核对素材。");
    }
    return [rel, hash];
  });
  return createHash("sha256").update(JSON.stringify(files)).digest("hex");
}

function verifiedSource(ws: ProjectWorkspace, episodeId: string): string {
  return createHash("sha256")
    .update(JSON.stringify({ ws, media: verifiedMedia(ws, episodeId) }))
    .digest("hex");
}

function stageMedia(ws: ProjectWorkspace, episodeId: string, destination: string): void {
  const media = [...new Set(relevantMedia(ws, episodeId).map((item) => item.path))];
  let total = 0;
  for (const rel of media) {
    const source = resolveConfinedMediaPath(ws.dirPath, rel);
    if (!source || !rel.startsWith("assets/")) {
      throw new Error("试排素材路径不在作品 assets 中，无法隔离预览。");
    }
    total += statSync(source).size;
    if (total > MAX_STAGE_BYTES) {
      throw new Error("试排素材超过 2 GiB 隔离上限，请缩小工程范围。");
    }
    const target = path.join(destination, ...rel.split("/"));
    mkdirSync(path.dirname(target), { recursive: true });
    const expected = hashConfinedFile(ws.dirPath, rel);
    copyFileSync(source, target);
    if (!expected || hashConfinedFile(destination, rel) !== expected) {
      throw new Error("复制试排素材期间内容变化，请重新确认。");
    }
  }
}


/**
 * Executes ONE individually-consented local tool with strict isolation, drift checks,
 * local FFmpeg rendering, and zero implicit network egress.
 * Mutating tools NEVER write to the project DB until `applyAstraLocalChange` is explicitly confirmed.
 */
export async function runAstraLocalTool(
  projects: ProjectStore,
  req: AstraRunLocalToolInput,
): Promise<AstraLocalToolResult> {
  const { ws, shot, tool, accessMode, instruction } = selectAuthorizedTool(projects, req);
  const before = verifiedSource(ws, shot.episodeId);
  const verifyUnchanged = () => {
    if (verifiedSource(projects.openProject(req.projectId), shot.episodeId) !== before) {
      throw new Error("作品或素材在本地处理期间发生变化，请重新确认。");
    }
  };

  if (tool.kind === "read_current_shot") {
    return {
      kind: tool.kind,
      text: buildShotFeedbackContext(ws, req.shotId),
      accessMode,
      message: "已本地读取当前镜文字描述与选版元数据；未外发任何图片或视频。",
    };
  }

  if (tool.kind === "preview_timeline") {
    const timeline = await getEpisodePreviewTimeline({
      workspace: ws,
      episodeId: shot.episodeId,
    });
    verifyUnchanged();
    if (!timeline.ok) throw new Error(timeline.message);
    return {
      kind: tool.kind,
      text: JSON.stringify(timeline.timeline, null, 2),
      accessMode,
      message: "已本地读取整集时间轴与素材时长；未修改工程、未外发媒体。",
    };
  }

  if (tool.kind === "show_keyframe") {
    const take = resolvePreviewVisualTake(shot, ws.takes);
    if (!take) throw new Error("当前镜头没有可用于抽帧的画面版本。");
    const absolute = resolveConfinedMediaPath(ws.dirPath, take.mediaPath);
    if (!absolute || !existsSync(absolute)) {
      throw new Error("当前镜头选版素材文件不存在。");
    }
    const ff = await probeFfmpegStatus();
    if (!ff.available || !ff.ffmpegPath || !ff.ffprobePath) {
      throw new Error(ff.message || "未检测到 FFmpeg，无法本地抽取关键帧。");
    }
    const dir = path.join(ws.dirPath, ".cache", "seam-previews");
    mkdirSync(dir, { recursive: true });
    const relative = `.cache/seam-previews/astra-frame-${randomUUID()}.png`;
    const out = path.join(ws.dirPath, relative);
    try {
      if (isVideoMediaPath(take.mediaPath)) {
        const win = resolveShotTrimWindow(shot);
        const seek =
          tool.edge === "first"
            ? win.trimInSec
            : await probeLastIncludedVideoTimeSec({
                filePath: absolute,
                ffprobePath: ff.ffprobePath,
                trimInSec: win.trimInSec,
                trimOutSec: win.trimOutSec,
              });
        await runMediaBinary(ff.ffmpegPath, [
          "-hide_banner",
          "-nostdin",
          "-y",
          "-ss",
          String(seek),
          "-i",
          absolute,
          "-frames:v",
          "1",
          "-update",
          "1",
          out,
        ]);
      } else {
        await runMediaBinary(ff.ffmpegPath, [
          "-hide_banner",
          "-nostdin",
          "-y",
          "-i",
          absolute,
          "-frames:v",
          "1",
          "-update",
          "1",
          out,
        ]);
      }
      verifyUnchanged();
    } catch (error) {
      rmSync(out, { force: true });
      throw error;
    }
    return {
      kind: tool.kind,
      mediaPath: relative,
      mediaKind: "image",
      accessMode,
      message: "已由本地 FFmpeg 抽取关键帧仅供作者查看；未发送给文本模型，未出网。",
    };
  }

  if (tool.kind === "render_preview") {
    const isolatedRel = `.cache/seam-previews/astra-preview-${randomUUID()}`;
    const isolated = path.join(ws.dirPath, isolatedRel);
    try {
      mkdirSync(isolated, { recursive: true });
      stageMedia(ws, shot.episodeId, isolated);
      verifyUnchanged();
      const hypothetical: ProjectWorkspace = { ...ws, dirPath: isolated };
      const preview = await renderIsolatedShotPreview({
        workspace: hypothetical,
        isolatedDir: isolated,
        isolatedRel,
        episodeId: shot.episodeId,
        shotId: shot.id,
        preferSeam: tool.scope === "seam",
      });
      verifyUnchanged();
      return {
        kind: tool.kind,
        mediaPath: preview.mediaPath,
        mediaKind: "video",
        accessMode,
        message: "已使用本地 FFmpeg 生成当前镜头隔离预览；未修改作品、未出网。",
      };
    } catch (error) {
      rmSync(isolated, { recursive: true, force: true });
      throw error;
    }
  }

  if (tool.kind === "preview_cut") {
    assertCutGrid(tool.trimInSec, tool.trimOutSec);
    const fps = planAstraCut(instruction, shot)?.sourceFps;
    if (fps) {
      const source = resolvePreviewVisualTake(shot, ws.takes);
      const absolute = source && resolveConfinedMediaPath(ws.dirPath, source.mediaPath);
      const ff = await probeFfmpegStatus();
      if (!absolute || !ff.ffprobePath || source?.kind !== "video") throw Error("缺少可核对原片时基的视频。");
      const actual = await readFrameClock(ff.ffprobePath, absolute);
      if (actual.fps !== fps) throw Error("原片实际为 " + actual.fps + " 帧/秒，请按实测帧率重新提案。");
      frameBoundary(tool.trimInSec, fps);
      frameBoundary(tool.trimOutSec, fps);
      verifyUnchanged();
    }
  }
  // Mutating tools: preview_cut | adjust_speed | add_subtitle
  const sessionId = `astra:${req.turnId}`;
  const patch: Record<string, unknown> =
    tool.kind === "preview_cut"
      ? {
          projectId: req.projectId,
          shotId: req.shotId,
          trimInSec: tool.trimInSec,
          trimOutSec: tool.trimOutSec,
        }
      : tool.kind === "adjust_speed"
        ? {
            projectId: req.projectId,
            shotId: req.shotId,
            playbackRate: tool.playbackRate,
          }
        : {
            projectId: req.projectId,
            shotId: req.shotId,
            subtitle: tool.subtitle,
            ...(tool.dialogueCues ? { dialogueCues: tool.dialogueCues } : {}),
          };

  const proposal = proposeMcpChange(projects, req.projectId, sessionId, "shot", patch);
  const isolatedRel = `.cache/seam-previews/astra-work-${randomUUID()}`;
  const isolated = path.join(ws.dirPath, isolatedRel);
  try {
    mkdirSync(isolated, { recursive: true });
    stageMedia(ws, shot.episodeId, isolated);
    verifyUnchanged();

    const simulated = simulateMcpChangeWorkspace(projects, req.projectId, sessionId, proposal.id);
    const hypothetical: ProjectWorkspace = { ...simulated, dirPath: isolated };
    const timeline = await getEpisodePreviewTimeline({
      workspace: hypothetical,
      episodeId: shot.episodeId,
    });
    if (!timeline.ok) throw new Error(timeline.message);

    const preview = await renderIsolatedShotPreview({
      workspace: hypothetical,
      isolatedDir: isolated,
      isolatedRel,
      episodeId: shot.episodeId,
      shotId: shot.id,
      preferSeam: tool.kind === "preview_cut",
    });
    verifyUnchanged();

    const episode = hypothetical.episodes.find(ep => ep.id === shot.episodeId);
    const subtitleNotice = episode?.subtitleCues?.length
      ? "局部试排未叠加整集字幕。原字幕保持不变。" + (isEpisodeSubtitleTrackStale(hypothetical, episode)
        ? "采纳后整集字幕轨将处于失效状态，请重新对时后再交付。"
        : "采纳前请核对整集字幕与新画面的同步。")
      : undefined;
    const approvalId = randomUUID();
    pendingApprovals.set(approvalId, {
      projectId: req.projectId,
      shotId: req.shotId,
      turnId: req.turnId,
      changeId: proposal.id,
      fingerprint: before,
      mediaDigest: verifiedMedia(ws, shot.episodeId),
      episodeId: shot.episodeId,
      expiresAt: Date.now() + APPROVAL_TTL_MS,
    });

    const diff = proposal.preview as AstraFieldDiff[];
    const actionLabel =
      tool.kind === "preview_cut"
        ? "裁切"
        : tool.kind === "adjust_speed"
          ? "调速"
          : "加字幕";
    return {
      kind: tool.kind,
      mediaPath: preview.mediaPath,
      mediaKind: "video",
      diff,
      text: JSON.stringify({ changes: diff, timeline: timeline.timeline, subtitleNotice }, null, 2),
      subtitleNotice,
      approvalId,
      accessMode,
      message: `已在隔离副本通过本地 FFmpeg 完成「${actionLabel}」试排预览；尚未写入作品、未出网。${subtitleNotice ?? ""}请作者核对前后差异后决定是否确认采纳。`,
    };
  } catch (error) {
    try {
      rejectMcpChange(projects, req.projectId, sessionId, proposal.id);
    } catch {
      // ignore rollback errors
    }
    rmSync(isolated, { recursive: true, force: true });
    throw error;
  }
}

export function applyAstraLocalChange(
  projects: ProjectStore,
  input: AstraApplyChangeInput,
): { changeId: string; workspace: ProjectWorkspace } {
  const approval = pendingApprovals.get(input.approvalId);
  pendingApprovals.delete(input.approvalId);
  if (
    !approval ||
    approval.expiresAt < Date.now() ||
    approval.projectId !== input.projectId ||
    approval.shotId !== input.shotId ||
    approval.turnId !== input.turnId
  ) {
    throw new Error("本地预览确认令牌不存在或已过期，请重新执行本地试排预览。");
  }
  if (verifiedSource(projects.openProject(input.projectId), approval.episodeId) !== approval.fingerprint) {
    throw new Error("作品或素材在预览后已变化，为防错改已拒绝采纳，请重新试排。");
  }
  applyMcpChange(
    projects,
    input.projectId,
    `astra:${input.turnId}`,
    approval.changeId,
    approval.mediaDigest,
  );
  return {
    changeId: approval.changeId,
    workspace: projects.openProject(input.projectId),
  };
}

export function undoAstraLocalChange(
  projects: ProjectStore,
  input: AstraUndoChangeInput,
): ProjectWorkspace {
  const evidence = projects.withProjectDb(input.projectId, (db) =>
    db.get<{ object_id: string; details_json: string }>(
      `SELECT r.object_id, a.details_json
       FROM mcp_change_reviews r
       JOIN mcp_change_audit a ON a.change_id = r.id AND a.action = 'applied'
       WHERE r.id = ? AND r.origin_project_id = ? AND r.session_id = ? AND r.status = 'applied'`,
      input.changeId,
      input.projectId,
      `astra:${input.turnId}`,
    ),
  );
  if (!evidence) {
    throw new Error("没有可撤销的本地工具变更。");
  }
  const ws = projects.openProject(input.projectId);
  const shot = ws.shots.find((item) => item.id === evidence.object_id);
  const mediaDigest = (JSON.parse(evidence.details_json) as { sourceMediaDigest?: string })
    .sourceMediaDigest;
  if (!shot || !mediaDigest || verifiedMedia(ws, shot.episodeId) !== mediaDigest) {
    throw new Error("关联素材已变化，不能安全自动撤销；请人工核对。");
  }
  undoMcpChange(projects, input.projectId, input.changeId);
  return projects.openProject(input.projectId);
}

export function listAstraLocalChanges(
  projects: ProjectStore,
  input: { projectId: string; turnId: string },
): AstraAppliedChange[] {
  return projects.withProjectDb(input.projectId, (db) =>
    db
      .all<{ id: string; object_id: string; preview_json: string; created_at: string }>(
        `SELECT id, object_id, preview_json, created_at
         FROM mcp_change_reviews
         WHERE origin_project_id = ? AND session_id = ? AND status = 'applied'
         ORDER BY created_at DESC`,
        input.projectId,
        `astra:${input.turnId}`,
      )
      .map((row) => ({
        id: row.id,
        shotId: row.object_id,
        createdAt: row.created_at,
        preview: JSON.parse(row.preview_json) as unknown,
      })),
  );
}
