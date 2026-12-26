import type { ProjectWorkspace, Shot } from "./types/domain";
import type { ModelCenterSnapshot } from "./types/provider";
import type { ShotFeedback } from "./types/shot-feedback";
import { resolveActiveVisualTake } from "./media-selection";
import { isEpisodeSubtitleTrackStale } from "./episode-subtitle-track";

export function shotFeedbackConnection(center: ModelCenterSnapshot): string {
  const route = center.routing.script;
  if (!route) return "";
  if (route.source === "provider") {
    const provider = center.providers.find((item) => item.id === route.sourceId);
    return JSON.stringify(provider ? { id: provider.id, name: provider.name, protocol: provider.protocol, baseUrl: provider.baseUrl, updatedAt: provider.updatedAt, enabled: provider.enabled, hasSecret: provider.hasSecret } : null);
  }
  const account = center.oauthAccounts.find((item) => item.providerId === route.sourceId);
  return JSON.stringify(account ? { providerId: account.providerId, status: account.status, accountLabel: account.accountLabel } : null);
}

/** Exactly the text shown for consent and sent to the model; no media paths or bytes. */
export function shotFeedbackContext(workspace: ProjectWorkspace, shotId: string, selectedFeedback?: ShotFeedback | null): string {
  const shot = workspace.shots.find((item) => item.id === shotId);
  if (!shot) throw new Error("镜头不存在");
  const episode = workspace.episodes.find((item) => item.id === shot.episodeId);
  const scene = workspace.scenes.find((item) => item.id === shot.sceneId);
  const shots = workspace.shots.filter((item) => item.episodeId === shot.episodeId).sort((a, b) => a.orderIndex - b.orderIndex);
  const index = shots.findIndex((item) => item.id === shotId);
  const describe = (item: Shot | undefined) => {
    if (!item) return null;
    const take = resolveActiveVisualTake(item, workspace.takes);
    return {
      title: item.title, authorIntent: item.visualPrompt, dialogue: item.dialogue, speaker: item.speaker,
      scale: item.scale, cameraMove: item.cameraMove, durationSec: item.durationSec,
      trimInSec: item.trimInSec, trimOutSec: item.trimOutSec, playbackRate: item.playbackRate ?? 1, freezeTailSec: item.freezeTailSec ?? 0, seamTransitionType: item.seamTransitionType ?? "cut", seamTransitionSec: item.seamTransitionSec ?? 0.4,
      selectedVisualMetadata: take ? { id: take.id, kind: take.kind, sha256: take.mediaSha256, version: take.versionNumber, durationSec: take.durationSec, hasAudio: take.hasAudio ?? null } : null,
      overlayConfiguration: item.overlayCard ? { title: item.overlayCard.title, subtitle: item.overlayCard.subtitle, startSec: item.overlayCard.startSec, durationSec: item.overlayCard.durationSec } : null,
      shotSubtitleText: item.subtitle, dialogueCues: item.dialogueCues ?? [],
    };
  };
  const anchors = shot.sourceSpan && episode ? episode.sourceAnchors.filter((item) => item.paragraphIndex >= shot.sourceSpan!.paragraphStart && item.paragraphIndex <= shot.sourceSpan!.paragraphEnd).map((item) => item.excerpt) : [];
  const frameAnnotations = selectedFeedback?.annotations?.length
    ? selectedFeedback.annotations.map((ann, idx) => ({
        index: idx + 1,
        kind: ann.kind,
        label: ann.label,
        x: ann.x,
        y: ann.y,
        ...(ann.kind === "rect" && ann.w && ann.h
          ? { w: ann.w, h: ann.h, regionSummary: `矩形框(${Math.round(ann.x * 100)}%-${Math.round((ann.x + ann.w) * 100)}%, ${Math.round(ann.y * 100)}%-${Math.round((ann.y + ann.h) * 100)}%)` }
          : { regionSummary: `点位(${Math.round(ann.x * 100)}%, ${Math.round(ann.y * 100)}%)` }),
      }))
    : undefined;
  return JSON.stringify({
    project: workspace.project.name,
    episode: episode?.title ?? null,
    scene: scene ? { title: scene.title, summary: scene.summary } : null,
    sourceExcerpts: anchors,
    previous: describe(shots[index - 1]),
    current: describe(shot),
    next: describe(shots[index + 1]),
    boundCharacters: shot.characterAssetIds.map((id) => workspace.assets.find((item) => item.id === id)?.name).filter(Boolean),
    ...(frameAnnotations ? { feedbackTimecode: { episodeTimeSec: selectedFeedback!.episodeTimeSec, sourceTimeSec: selectedFeedback!.sourceTimeSec }, frameAnnotations } : {}),
    subtitleTrackMetadata: { freshness: !episode?.subtitleCues?.length ? "无配置字幕条目" : isEpisodeSubtitleTrackStale(workspace, episode) ? "已过期，不能作为当前成片字幕" : "已配置，尚未核验实际导出文件", configuredCues: episode?.subtitleCues ?? [] },
    evidenceLimits: "只读取工程文本及选版元数据，未读取或上传画面、声音、外部字幕文件；摘要为工程记录，缺失时未知，这些配置不能证明成片实际内容。",
  }, null, 2);
}
