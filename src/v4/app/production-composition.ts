import { compileCurrentOverlay, type ProjectSnapshot } from "../core";
import { compileTimeline, type TimelineDocument } from "../timeline";
import { assertAppliedSubtitleVoices, compileSubtitles } from "../subtitles";
import type {StoredSpeechEvidence} from "../core/speech-state";
import {prepareWordHighlights} from "./word-highlight";
import type { MediaRenderOptions } from "../media";

/** One production render preparation for desktop and MCP. The caller chooses
 * the exact project revision and verifies the returned referenced assets. */
export function prepareProductionComposition(snapshot: ProjectSnapshot<TimelineDocument>, settings: {
  subtitleFontPath?: string; normalizeAudio?: boolean; validateAppliedVoice?: boolean; speechEvidence?: readonly StoredSpeechEvidence[];
}) {
  const plan = compileTimeline(snapshot.timeline);
  if (!plan.videoSpans.length || !plan.totalFrames) throw new Error("请先采用至少一个视频镜头。");
  const overlay = compileCurrentOverlay(snapshot);
  const subtitleDocument = snapshot.production.subtitleDocuments.find(item => item.episodeId === snapshot.production.activeEpisodeId)?.document;
  if (settings.validateAppliedVoice) assertAppliedSubtitleVoices(snapshot.timeline, subtitleDocument, snapshot.assets);
  const highlights=subtitleDocument?prepareWordHighlights(subtitleDocument,compileSubtitles(subtitleDocument,plan),plan,settings.speechEvidence):undefined;
  const subtitles=highlights?.plan;
  const options: MediaRenderOptions = {};
  if (overlay?.clips.length) options.overlay = overlay;
  if (subtitles?.issues.some(issue => issue.severity === "error")) throw new Error("字幕语种或时序有错误，先修正。");
  if (subtitles?.cues.length) {
    if (!settings.subtitleFontPath) throw new Error("字幕字体未配置。");
    options.subtitles = { plan: subtitles, fontPath: settings.subtitleFontPath, fontName: "Noto Sans CJK SC" };
  }
  if (settings.normalizeAudio) options.loudness = { targetLufs: -16, truePeakDb: -1.5, lra: 11 };
  const assetIds = [...new Set([...plan.videoSpans, ...plan.audioSpans, ...(overlay?.clips ?? [])].map(span => span.assetId))];
  return { plan, overlay, subtitles, options, assetIds, subtitleNotes:highlights?.notes??[] };
}
