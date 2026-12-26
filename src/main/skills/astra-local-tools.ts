import { createHash, randomUUID } from "node:crypto";
import { copyFileSync, mkdirSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import { resolveEffectiveSpeechTake, resolvePreviewVisualTake, resolveShotTrimWindow } from "../../shared/media-selection";
import { shotFeedbackContext } from "../../shared/shot-feedback-context";
import { parseAstraLocalTools } from "../../shared/types/astra-local-tools";
import type { ProjectWorkspace } from "../../shared/types/domain";
import { hashConfinedFile } from "../jobs/locked-media-integrity";
import { applyMcpChange, proposeMcpChange, rejectMcpChange, simulateMcpChangeWorkspace, undoMcpChange } from "../mcp/mcp-change-review";
import { probeFfmpegStatus, runMediaBinary } from "../media/ffmpeg-locator";
import { resolveConfinedMediaPath } from "../media/media-protocol";
import { getEpisodePreviewTimeline } from "../media/preview-timeline";
import { renderShotSeamPreview } from "../media/seam-preview";
import { probeLastIncludedVideoTimeSec } from "../media/video-selection-frame";
import { listShotFeedback } from "../storage/shot-feedback";
import { listShotFeedbackAiTurns } from "../storage/shot-feedback-ai";
import type { ProjectStore } from "../storage/project-store";

type Request = { projectId: string; shotId: string; turnId: string; toolIndex: number };
const approvals = new Map<string, { projectId: string; shotId: string; turnId: string; changeId: string; fingerprint: string; mediaDigest: string; episodeId: string; expiresAt: number }>();
function relevantMedia(ws: ProjectWorkspace, episodeId: string) {
  const takes = ws.shots.filter((shot) => shot.episodeId === episodeId).flatMap((shot) => [resolvePreviewVisualTake(shot, ws.takes), resolveEffectiveSpeechTake(shot, ws.takes, ws.assets).take]).filter((take) => take !== null);
  return [...takes.map((t) => ({ path: t.mediaPath, expected: t.mediaSha256 })), ...ws.assets.filter((a) => a.mediaPath).map((a) => ({ path: a.mediaPath!, expected: a.mediaSha256 }))];
}
function verifiedMedia(ws: ProjectWorkspace, episodeId: string): string {
  const paths = relevantMedia(ws, episodeId);
  const files = paths.map(({ path: rel, expected }) => { const hash = hashConfinedFile(ws.dirPath, rel); if (!hash || (expected && hash !== expected)) throw new Error("素材丢失或字节摘要不一致，请重新核对素材。"); return [rel, hash]; });
  return createHash("sha256").update(JSON.stringify(files)).digest("hex");
}
function verifiedSource(ws: ProjectWorkspace, episodeId: string): string {
  return createHash("sha256").update(JSON.stringify({ ws, media: verifiedMedia(ws, episodeId) })).digest("hex");
}
function stageMedia(ws: ProjectWorkspace, episodeId: string, destination: string): void {
  const media = [...new Set(relevantMedia(ws, episodeId).map((item) => item.path))];
  let total = 0;
  for (const rel of media) {
    const source = resolveConfinedMediaPath(ws.dirPath, rel);
    if (!source || !rel.startsWith("assets/")) throw new Error("试排素材路径不在作品 assets 中，无法隔离预览。");
    total += statSync(source).size; if (total > 2 * 1024 * 1024 * 1024) throw new Error("试排素材超过 2 GiB 隔离上限，请缩小工程范围。");
    const target = path.join(destination, ...rel.split("/")); mkdirSync(path.dirname(target), { recursive: true });
    const expected = hashConfinedFile(ws.dirPath, rel); copyFileSync(source, target);
    if (!expected || hashConfinedFile(destination, rel) !== expected) throw new Error("复制试排素材期间内容变化，请重新确认。");
  }
}
function selectedTurn(projects: ProjectStore, req: Request) {
  if (!Number.isSafeInteger(req.toolIndex) || req.toolIndex < 0) throw new Error("工具序号无效");
  const ws = projects.openProject(req.projectId), turn = listShotFeedbackAiTurns(projects, req.projectId, req.shotId).find((item) => item.id === req.turnId);
  const linkedFeedback = turn?.feedbackId ? listShotFeedback(projects, req.projectId, req.shotId).find((item) => item.id === turn.feedbackId) ?? null : null;
  if (!turn || !turn.rawResponse || turn.approvedContext !== shotFeedbackContext(ws, req.shotId, linkedFeedback)) throw new Error("AI 对话或镜头证据已变化，请重新提问并确认。");
  const tool = parseAstraLocalTools(turn.rawResponse)[req.toolIndex];
  if (!tool) throw new Error("真实模型回复中没有此项有效工具建议。");
  const shot = ws.shots.find((item) => item.id === req.shotId); if (!shot) throw new Error("镜头不存在");
  return { ws, shot, tool, linkedFeedback };
}
export async function runAstraLocalTool(projects: ProjectStore, req: Request) {
  const { ws, shot, tool, linkedFeedback } = selectedTurn(projects, req), before = verifiedSource(ws, shot.episodeId);
  const verify = () => { if (verifiedSource(projects.openProject(req.projectId), shot.episodeId) !== before) throw new Error("作品或素材在本地处理期间变化，请重新确认。"); };
  if (tool.kind === "read_current_shot") return { kind: tool.kind, text: shotFeedbackContext(ws, req.shotId, linkedFeedback), message: "已本地读取文字与选版元数据；没有上传媒体。" };
  if (tool.kind === "preview_timeline") {
    const timeline = await getEpisodePreviewTimeline({ workspace: ws, episodeId: shot.episodeId }); verify();
    if (!timeline.ok) throw new Error(timeline.message);
    return { kind: tool.kind, text: JSON.stringify(timeline.timeline, null, 2), message: "已在本地计算整集时间轴；没有上传媒体。" };
  }
  if (tool.kind === "show_keyframe") {
    const take = resolvePreviewVisualTake(shot, ws.takes); if (!take) throw new Error("当前镜头没有可查看的画面版本。");
    const absolute = resolveConfinedMediaPath(ws.dirPath, take.mediaPath); if (!absolute) throw new Error("画面路径无效。");
    if (take.kind !== "video") { verify(); return { kind: tool.kind, mediaPath: take.mediaPath, message: "本地展示当前图片；文本模型没有看到此图，也没有上传。" }; }
    const ff = await probeFfmpegStatus(); if (!ff.ffmpegPath || !ff.ffprobePath) throw new Error("需要 FFmpeg 和 FFprobe 才能读取关键帧。");
    const win = resolveShotTrimWindow(shot), seek = tool.edge === "first" ? win.trimInSec : await probeLastIncludedVideoTimeSec({ filePath: absolute, ffprobePath: ff.ffprobePath, trimInSec: win.trimInSec, trimOutSec: win.trimOutSec });
    const dir = path.join(ws.dirPath, ".cache", "seam-previews"); mkdirSync(dir, { recursive: true });
    const relative = `.cache/seam-previews/astra-frame-${randomUUID()}.png`, out = path.join(ws.dirPath, relative);
    try { await runMediaBinary(ff.ffmpegPath, ["-hide_banner", "-nostdin", "-y", "-ss", String(seek), "-i", absolute, "-frames:v", "1", "-update", "1", out]); verify(); }
    catch (error) { rmSync(out, { force: true }); throw error; }
    return { kind: tool.kind, mediaPath: relative, message: "本地抽取裁切范围内关键帧；文本模型没有看到此图，也没有上传。" };
  }
  const sessionId = `astra:${req.turnId}`;
  const proposal = proposeMcpChange(projects, req.projectId, sessionId, "shot", { projectId: req.projectId, shotId: req.shotId, trimInSec: tool.trimInSec, trimOutSec: tool.trimOutSec });
  const isolatedRel = `.cache/seam-previews/astra-work-${randomUUID()}`, isolated = path.join(ws.dirPath, isolatedRel);
  try {
    mkdirSync(isolated, { recursive: true }); stageMedia(ws, shot.episodeId, isolated); verify();
    const simulated = simulateMcpChangeWorkspace(projects, req.projectId, sessionId, proposal.id), hypothetical = { ...simulated, dirPath: isolated };
    const timeline = await getEpisodePreviewTimeline({ workspace: hypothetical, episodeId: shot.episodeId });
    if (!timeline.ok) throw new Error(timeline.message);
    const preview = await renderShotSeamPreview({ workspace: hypothetical, projectDir: isolated, episodeId: shot.episodeId, shotId: shot.id });
    verify();
    if (!preview.ok || !preview.mediaPath) throw new Error(preview.message);
    const approvalId = randomUUID(); approvals.set(approvalId, { projectId: req.projectId, shotId: req.shotId, turnId: req.turnId, changeId: proposal.id, fingerprint: before, mediaDigest: verifiedMedia(ws, shot.episodeId), episodeId: shot.episodeId, expiresAt: Date.now() + 10 * 60_000 });
    return { kind: tool.kind, mediaPath: `${isolatedRel}/${preview.mediaPath}`, text: JSON.stringify({ changes: proposal.preview, timeline: timeline.timeline }, null, 2), approvalId, message: "已在隔离副本本地试排并渲染接缝预览；未改采用版、未上传媒体。采纳需再次确认。" };
  } catch (error) { rejectMcpChange(projects, req.projectId, sessionId, proposal.id); rmSync(isolated, { recursive: true, force: true }); throw error; }
}
export function applyAstraLocalCut(projects: ProjectStore, input: { projectId: string; shotId: string; turnId: string; approvalId: string }): string {
  const approval = approvals.get(input.approvalId); approvals.delete(input.approvalId);
  if (!approval || approval.expiresAt < Date.now() || approval.projectId !== input.projectId || approval.shotId !== input.shotId || approval.turnId !== input.turnId) throw new Error("本地预览授权不存在或已过期，请重新试排。");
  if (verifiedSource(projects.openProject(input.projectId), approval.episodeId) !== approval.fingerprint) throw new Error("作品或素材已变化，请重新试排。");
  applyMcpChange(projects, input.projectId, `astra:${input.turnId}`, approval.changeId, approval.mediaDigest);
  return approval.changeId;
}
export function undoAstraLocalCut(projects: ProjectStore, input: { projectId: string; turnId: string; changeId: string }): void {
  const evidence = projects.withProjectDb(input.projectId, (db) => db.get<{ object_id: string; details_json: string }>("SELECT r.object_id, a.details_json FROM mcp_change_reviews r JOIN mcp_change_audit a ON a.change_id = r.id AND a.action = 'applied' WHERE r.id = ? AND r.origin_project_id = ? AND r.session_id = ? AND r.status = 'applied'", input.changeId, input.projectId, `astra:${input.turnId}`));
  if (!evidence) throw new Error("没有可撤销的本地工具变更。");
  const ws = projects.openProject(input.projectId), shot = ws.shots.find((item) => item.id === evidence.object_id), mediaDigest = (JSON.parse(evidence.details_json) as { sourceMediaDigest?: string }).sourceMediaDigest;
  if (!shot || !mediaDigest || verifiedMedia(ws, shot.episodeId) !== mediaDigest) throw new Error("素材已变化，不能安全撤销；请人工核对。");
  undoMcpChange(projects, input.projectId, input.changeId);
}
export function listAstraLocalChanges(projects: ProjectStore, input: { projectId: string; turnId: string }): Array<{ id: string; createdAt: string }> {
  return projects.withProjectDb(input.projectId, (db) => db.all<{ id: string; created_at: string }>("SELECT id, created_at FROM mcp_change_reviews WHERE origin_project_id = ? AND session_id = ? AND status = 'applied' ORDER BY created_at DESC", input.projectId, `astra:${input.turnId}`).map((row) => ({ id: row.id, createdAt: row.created_at })));
}
