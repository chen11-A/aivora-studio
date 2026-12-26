import { deliverySelectionIssue, deliveryVisual } from "../../shared/delivery-selection";
import { resolveActivePreservedNativeAudio, resolveEffectiveSpeechTake } from "../../shared/media-selection";
import type { ProjectWorkspace } from "../../shared/types/domain";
import { hashConfinedFile } from "../jobs/locked-media-integrity";
import type { ProjectStore } from "../storage/project-store";
import { computeEpisodeExportSnapshotDigest } from "../../shared/studio-truth";
import { hasEpisodeReviewSignOff } from "./delivery-journal";
import { exportVisualReviewProblem } from "./export-visual-review-gate";

// Read only at review/export boundaries. Never trust a thumbnail or a cached path for sign-off.
export function deliveryIntegrityProblem(projects: ProjectStore, ws: ProjectWorkspace, episodeId: string,
  formal: boolean, requireSignature = false): string | null {
  const selected = ws.shots.filter(s => s.episodeId === episodeId);
  const episode = ws.episodes.find(e => e.id === episodeId);
  if (!episode || !selected.length) return "分集不存在或尚无镜头。";
  const verified = new Map<string, string | null>();
  const check = (value: { mediaPath: string | null; mediaSha256: string | null }, label: string) => {
    const rel = value.mediaPath;
    if (rel && !verified.has(rel)) {
      try { verified.set(rel, hashConfinedFile(ws.dirPath, rel)); } catch { verified.set(rel, null); }
    }
    if (!rel || !value.mediaSha256 || verified.get(rel) !== value.mediaSha256.toLowerCase()) {
      return label + "文件缺失、摘要不可用或内容已改变，请重新导入并复审。";
    }
    return null;
  };
  for (const shot of selected) {
    const visual = deliveryVisual(ws, shot);
    const speech = shot.audioMode === "native_dialogue" ? null : resolveEffectiveSpeechTake(shot, ws.takes, ws.assets).take;
    const original = resolveActivePreservedNativeAudio(shot, !!speech);
    const issue = deliverySelectionIssue(ws, shot, formal, take => !check(take, "另批来源")) || (visual && check(visual, "画面")) ||
      (speech && check(speech, "配音")) || (original && check(original, "保留原声"));
    if (issue) return "「" + shot.title + "」" + issue;
  }
  const musicIds = new Set([ws.project.bgmAssetId, ...(episode.bgmCues ?? []).map(cue => cue.assetId)]);
  for (const id of musicIds) {
    if (!id) continue;
    const asset = ws.assets.find(a => a.id === id);
    const problem = asset ? check(asset, "配乐") : "配乐资产已移除，请重新选择。";
    if (problem) return problem;
  }
  if (!formal) return null;
  return projects.withProjectDb(ws.project.id, db => {
    if (requireSignature && !hasEpisodeReviewSignOff(db, episodeId, computeEpisodeExportSnapshotDigest(ws, episodeId))) {
      return "当前版本尚未签核，请重新审片。";
    }
    return exportVisualReviewProblem(ws, ws.dirPath, episodeId, { db });
  });
}
