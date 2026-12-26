import type { DirectorShotAssistantTurn } from "./director-v33-types";
import { isEpisodeSubtitleTrackStale } from "./episode-subtitle-track";
import { isVideoMediaPath, resolveActiveVisualTake } from "./media-selection";
import { computePerformanceSheetDependencyDigest } from "./performance-sheet";
import type { ProjectWorkspace, Shot } from "./types/domain";
import { deterministicDigestHex } from "./script-sync";
import type { ModelCenterSnapshot } from "./types/provider";
import type { ShotFeedback } from "./types/shot-feedback";

type FeedbackAnchor = Partial<Pick<ShotFeedback, "episodeTimeSec" | "sourceTimeSec" | "annotations">>;
export type DirectorFeedbackNote = FeedbackAnchor & Partial<Pick<ShotFeedback, "episodeId" | "takeId" | "episodeDigest">>
  & { id: string; note: string; shotId?: string };

/** Only the selected note's normalized coordinates and labels, never the full record or its IDs. */
export function directorFeedbackEvidence(note?: FeedbackAnchor | null) {
  if (!note || (!note.annotations?.length && note.episodeTimeSec == null && note.sourceTimeSec == null)) return undefined;
  const percent = (value: number) => Math.round(value * 100) + "%";
  return {
    feedbackTimecode: { episodeTimeSec: note.episodeTimeSec ?? null, sourceTimeSec: note.sourceTimeSec ?? null },
    frameAnnotations: (note.annotations ?? []).map(({ kind, label, x, y, w, h }, i) => ({
      index: i + 1, kind, label, x, y,
      ...(kind === "rect" && w && h
        ? { w, h, regionSummary: `矩形框(${percent(x)}-${percent(x + w)}, ${percent(y)}-${percent(y + h)})` }
        : { regionSummary: `点位(${percent(x)}, ${percent(y)})` }),
    })),
  };
}

/**
 * Shared text-only shot context builder matching `buildShotFeedbackContext` in main storage.
 * Never includes binary image/video/audio bytes.
 */
export function buildDirectorShotAssistantContext(
  workspace: ProjectWorkspace,
  shotId: string,
  candidateTakeId?: string,
  selectedFeedback?: FeedbackAnchor | null,
): string {
  const shot = workspace.shots.find((item) => item.id === shotId);
  if (!shot) throw new Error("镜头不存在");
  const candidate = candidateTakeId !== undefined
    ? workspace.takes.find(t => t.id === candidateTakeId && t.shotId === shot.id &&
        t.kind === "video" && !t.rejected && isVideoMediaPath(t.mediaPath)) : null;
  if (candidateTakeId !== undefined && (!candidate || !candidate.mediaSha256 ||
      !/^[a-f\d]{64}$/i.test(candidate.mediaSha256))) {
    throw new Error("返修版本不存在、未校验、已拒绝或属于其他镜头，请重新选择。");
  }
  const repair = candidate ? {
    takeId: candidate.id, versionNumber: candidate.versionNumber, mediaSha256: candidate.mediaSha256,
    durationSec: candidate.durationSec, adopted: shot.selectedVideoTakeId === candidate.id,
    dependencyDigest: computePerformanceSheetDependencyDigest(workspace, shot),
    sheetDigest: deterministicDigestHex(JSON.stringify(shot.performanceSheet ?? null)),
    frameId: shot.selectedImageTakeId,
    heldAudio: deterministicDigestHex(JSON.stringify(shot.preservedNativeAudio ?? null)),
    previousDirection: shot.performanceSheet ? {
      beats: shot.performanceSheet.beats.map(b => ({ time: b.timeRange, action: b.action })),
      constraints: shot.performanceSheet.keepConstraints,
      ending: shot.performanceSheet.endingState,
    } : null,
    scope: "所选版本的返修。上轮节拍是原目标，实际缺陷由作者描述。只调整本镜动作，锁定声音、景别、镜长、相邻镜头和机位。禁止把后期字幕混入生成画面。",
  } : undefined;
  const episode = workspace.episodes.find((item) => item.id === shot.episodeId);
  const scene = workspace.scenes.find((item) => item.id === shot.sceneId);
  const shots = workspace.shots
    .filter((item) => item.episodeId === shot.episodeId)
    .sort((a, b) => a.orderIndex - b.orderIndex);
  const index = shots.findIndex((item) => item.id === shotId);
  const describe = (item: Shot | undefined) => {
    if (!item) return null;
    const take = resolveActiveVisualTake(item, workspace.takes);
    return {
      title: item.title,
      authorIntent: item.visualPrompt,
      dialogue: item.dialogue,
      speaker: item.speaker,
      scale: item.scale,
      cameraMove: item.cameraMove,
      durationSec: item.durationSec,
      trimInSec: item.trimInSec,
      trimOutSec: item.trimOutSec,
      playbackRate: item.playbackRate ?? 1,
      freezeTailSec: item.freezeTailSec ?? 0,
      seamTransitionType: item.seamTransitionType ?? "cut",
      seamTransitionSec: item.seamTransitionSec ?? 0.4,
      selectedVisualMetadata: take
        ? {
            id: take.id,
            kind: take.kind,
            sha256: take.mediaSha256,
            version: take.versionNumber,
            durationSec: take.durationSec,
            hasAudio: take.hasAudio ?? null,
          }
        : null,
      overlayConfiguration: item.overlayCard
        ? {
            title: item.overlayCard.title,
            subtitle: item.overlayCard.subtitle,
            startSec: item.overlayCard.startSec,
            durationSec: item.overlayCard.durationSec,
          }
        : null,
      shotSubtitleText: item.subtitle,
      dialogueCues: item.dialogueCues ?? [],
    };
  };
  const anchors =
    shot.sourceSpan && episode
      ? episode.sourceAnchors
          .filter(
            (item) =>
              item.paragraphIndex >= shot.sourceSpan!.paragraphStart &&
              item.paragraphIndex <= shot.sourceSpan!.paragraphEnd,
          )
          .map((item) => item.excerpt)
      : [];
  return JSON.stringify(
    {
      repair,
      project: workspace.project.name,
      episode: episode?.title ?? null,
      scene: scene ? { title: scene.title, summary: scene.summary } : null,
      sourceExcerpts: anchors,
      previous: describe(shots[index - 1]),
      current: describe(shot),
      next: describe(shots[index + 1]),
      boundCharacters: shot.characterAssetIds
        .map((id) => workspace.assets.find((item) => item.id === id)?.name)
        .filter(Boolean),
      ...directorFeedbackEvidence(selectedFeedback),
      subtitleTrackMetadata: {
        freshness: !episode?.subtitleCues?.length
          ? "无配置字幕条目"
          : isEpisodeSubtitleTrackStale(workspace, episode)
            ? "已过期，不能作为当前成片字幕"
            : "已配置，尚未核验实际导出文件",
        // The episode track has no shot ID. Never send the full track for a local question.
        cueCount: episode?.subtitleCues?.length ?? 0,
      },
      evidenceLimits:
        "这部分仅为镜头文字和选版记录，不能证明成片内容。若附有首帧，只能描述该图可见的内容，无法判断整段动作或声音。",
    },
    null,
    2,
  );
}

export function buildDirectorShotAssistantConnection(modelCenter: ModelCenterSnapshot): string {
  const route = modelCenter.routing.script;
  if (!route) return "unconfigured";
  if (route.source === "provider") {
    const provider = modelCenter.providers.find((p) => p.id === route.sourceId);
    if (!provider) return `provider:${route.sourceId}:missing`;
    const stamp = provider.catalogCheckedAt || provider.catalogError
      ? ":" + deterministicDigestHex(JSON.stringify([provider.catalogCheckedAt, provider.catalogError, provider.catalogModels?.includes(route.modelId)]))
      : "";
    return `provider:${provider.id}:${provider.protocol}:${provider.baseUrl}:${route.modelId}${stamp}`;
  }
  const account = modelCenter.oauthAccounts.find((a) => a.providerId === route.sourceId);
  const binding = deterministicDigestHex(JSON.stringify([
    account?.accountLabel ?? null,
    account?.catalog?.fetchedAt ?? null,
    account?.catalog?.imageInputs?.[route.modelId] ?? null,
  ]));
  return `oauth:${route.sourceId}:${account?.status ?? "unknown"}:${route.modelId}:${binding}`;
}

export function buildDirectorAssistantHistory(
  turns: ReadonlyArray<Pick<DirectorShotAssistantTurn, "id" | "parentId" | "question" | "rawResponse">>,
  parentId: string | null,
): string {
  if (!parentId) return "";
  const byId = new Map(turns.map((turn) => [turn.id, turn]));
  const chain: Array<Pick<DirectorShotAssistantTurn, "id" | "parentId" | "question" | "rawResponse">> = [];
  const seen = new Set<string>();
  let current: string | null = parentId;
  while (current) {
    if (seen.has(current) || chain.length >= 8) {
      throw new Error("历史对话过长或存在循环，请开始新对话。");
    }
    seen.add(current);
    const turn = byId.get(current);
    if (!turn) {
      throw new Error("历史对话不存在或已变化，请重新选择。");
    }
    chain.unshift(turn);
    current = turn.parentId;
  }
  return JSON.stringify(
    chain.map((turn) => ({ question: turn.question, response: turn.rawResponse })),
    null,
    2,
  );
}

export function repairTakeFromContext(raw: string): string | null {
  try {
    const repair = JSON.parse(raw)?.repair;
    return typeof repair?.takeId === "string" && repair.takeId ? repair.takeId : null;
  } catch {
    return null;
  }
}
