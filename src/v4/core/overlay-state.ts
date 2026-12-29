import { compileOverlay, overlayTimelineBasis, type OverlayDocument, type OverlayPlan } from "../overlay/domain";
import { compileTimeline, type RenderPlan, type TimelineDocument } from "../timeline";
import { canonicalJson, detached } from "./json";
import type { ProjectAsset, ProjectContent } from "./types";
import type { EpisodeOverlay } from "../production/types";

function assetsForOverlay(document: OverlayDocument, assets: readonly ProjectAsset[]): void {
  for (const clip of document.clips) {
    const asset = assets.find((entry) => entry.id === clip.assetId);
    if (!asset || asset.sha256 !== clip.sha256 || asset.kind !== (clip.kind === "still" ? "image" : "video")) {
      throw new Error("叠加素材未登记或摘要、类型错配。");
    }
    if (clip.kind === "video" && (asset.durationTick === undefined || clip.sourceOutTick > asset.durationTick)) {
      throw new Error("叠加视频源区间超出实际素材时长。");
    }
  }
}

/** The saved picture basis preserves its exact compiled spans, dimensions, and frame clock.
 * Re-compile old intent against this basis, NOT a potentially shortened current cut. */
function boundPlan(record: EpisodeOverlay): RenderPlan {
  const plan = JSON.parse(record.timelineBasis) as RenderPlan;
  if (!plan || plan.version !== 1 || !Array.isArray(plan.videoSpans) ||
      overlayTimelineBasis(plan) !== record.timelineBasis) throw new Error("叠加轨绑定的主画面依据无效。");
  return plan;
}

function timelineFor<T>(content: ProjectContent<T>, episodeId: string): TimelineDocument | undefined {
  if (content.production.activeEpisodeId === episodeId) return content.timeline as unknown as TimelineDocument;
  return content.production.episodeTimelines.find((record) => record.episodeId === episodeId)?.timeline as TimelineDocument | undefined;
}

export interface EpisodeOverlayStatus {
  record: EpisodeOverlay;
  status: "current" | "stale";
  currentTimelineBasis: string | null;
}

export function getEpisodeOverlayStatus<T>(
  content: ProjectContent<T>, episodeId = content.production.activeEpisodeId,
): EpisodeOverlayStatus | undefined {
  const record = content.production.episodeOverlays?.find((item) => item.episodeId === episodeId);
  if (!record || episodeId === undefined) return;
  const timeline = timelineFor(content, episodeId);
  const currentTimelineBasis = timeline === undefined ? null : overlayTimelineBasis(compileTimeline(timeline));
  return { record: detached(record), status: currentTimelineBasis === record.timelineBasis ? "current" : "stale", currentTimelineBasis };
}

/** Sole renderer/export preparation path: a stale overlay cannot silently disappear or render against a wrong cut. */
export function compileCurrentOverlay<T>(content: ProjectContent<T>): OverlayPlan | undefined {
  const status = getEpisodeOverlayStatus(content);
  if (!status) return;
  if (status.status !== "current") throw new Error("叠加轨的主画面依据已变化，请明确重新绑定后再预览或导出。");
  assetsForOverlay(status.record.document, content.assets);
  return compileOverlay(status.record.document, compileTimeline(timelineFor(content, status.record.episodeId)!));
}

export function validateOverlayState<T>(content: ProjectContent<T>): void {
  const records = content.production.episodeOverlays ?? [];
  if (!Array.isArray(records)) throw new Error("分集叠加轨记录无效。");
  const seen = new Set<string>();
  for (const record of records) {
    if (!record || !content.episodes.some((episode) => episode.id === record.episodeId) || seen.has(record.episodeId) ||
        !record.document?.clips?.length || !timelineFor(content, record.episodeId)) throw new Error("分集叠加轨记录不存在或重复。");
    seen.add(record.episodeId);
    compileOverlay(record.document, boundPlan(record));
    assetsForOverlay(record.document, content.assets);
  }
}

export function setEpisodeOverlay<T>(
  content: ProjectContent<T>, episodeId: string, document: OverlayDocument, timelineBasis: string,
): boolean {
  if (!content.episodes.some((episode) => episode.id === episodeId) || content.production.activeEpisodeId !== episodeId) {
    throw new Error("请先选择要编辑叠加轨的当前分集。");
  }
  const timeline = timelineFor(content, episodeId);
  if (!timeline) throw new Error("当前分集缺少时间线。");
  const master = compileTimeline(timeline);
  const basis = overlayTimelineBasis(master);
  if (timelineBasis !== basis) throw new Error("叠加轨绑定的主画面依据已变化。");
  if (!document || document.version !== 1 || !Array.isArray(document.clips) ||
      Object.keys(document).some((key) => !["version", "clips"].includes(key))) throw new Error("叠加轨文档无效。");
  const records = content.production.episodeOverlays ??= [];
  const index = records.findIndex((record) => record.episodeId === episodeId);
  if (!document.clips.length) {
    if (index < 0) return false;
    records.splice(index, 1);
    return true;
  }
  const plan = compileOverlay(document, master);
  assetsForOverlay(plan.document, content.assets);
  const record = { episodeId, timelineBasis: plan.timelineBasis, document: detached(plan.document) };
  if (index >= 0) {
    if (canonicalJson(records[index]) === canonicalJson(record)) return false;
    records[index] = record;
  } else records.push(record);
  return true;
}
