import {
  compileConcreteContinuityDirectives,
  resolveUpstreamAdoptedTakeForShot,
} from "./continuity-validator";
export { performanceContractConflict } from "./performance-sheet-contract";
import { techniqueLine } from "./technique-line";
import { suppressFaceDirection } from "./prompt-compiler-focus";
import { resolveConfirmedFirstFrameTake } from "./media-selection";
import {
  buildAudioMouthContract,
  buildPositiveAntiDriftLine,
  resolveSceneLightingNotes,
  resolveShotSceneAsset,
} from "./prompt-compiler";
import {
  isSyntheticMetadataOnlyPerformanceSheet,
  resolveShotSeamState,
} from "./shot-seam-helpers";
import {
  compileSpatialBlockingPromptLine,
  computeSpatialBlockingDigest,
} from "./spatial-auto-blocking";
import type { ProjectWorkspace, Shot } from "./types/domain";
import {
  MOTION_AMPLITUDE_LABELS,
  PERFORMANCE_PROFILE_META,
  type ShotPerformanceSheet,
} from "./types/performance-sheet";

/**
 * Deterministic 64-bit FNV-1a hex digest usable in both Electron main and browser renderer
 * without depending on `node:crypto`.
 */
function stableHash(raw: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0xcbf29ce4;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= ch ^ ((i + 1) & 0xff);
    h2 = Math.imul(h2, 0x01000193);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, "0")}${(h2 >>> 0).toString(16).padStart(8, "0")}`;
}

function normalizeAnchorSnippet(raw: string): string {
  return raw.replace(/[\s，。！？、；：“”"'‘’（）()【】[\]—…·.,!?;:-]+/g, "").trim();
}

function paragraphMatchesAnchor(paragraph: string, anchor: string): boolean {
  const normP = normalizeAnchorSnippet(paragraph);
  const normA = normalizeAnchorSnippet(anchor);
  if (!normP || !normA) return false;
  const probe = normA.slice(0, Math.min(normA.length, 18));
  if (probe.length < 3) return normP.includes(normA);
  return normP.includes(probe) || normA.includes(normP.slice(0, Math.min(normP.length, 18)));
}

export function resolveAlignedShotScript(
  workspace: ProjectWorkspace,
  shot: Shot,
): { text: string; status: "none" | "matched" | "shifted" | "unverified" } {
  const episode = workspace.episodes.find((e) => e.id === shot.episodeId);
  if (!episode || !episode.scriptText.trim() || !shot.sourceSpan) {
    return { text: "", status: "none" };
  }
  const paragraphs = episode.scriptText
    .split(/\r?\n+/)
    .map((p) => p.trim())
    .filter(Boolean);
  if (paragraphs.length === 0) return { text: "", status: "unverified" };

  const spanWidth = Math.max(0, shot.sourceSpan.paragraphEnd - shot.sourceSpan.paragraphStart);
  const rawStart = shot.sourceSpan.paragraphStart;
  const expectedAnchor =
    shot.sourceAnchor?.trim() ||
    episode.sourceAnchors.find((a) => a.paragraphIndex === rawStart)?.excerpt?.trim() ||
    "";

  if (expectedAnchor) {
    // 1. Check original index first
    if (rawStart >= 0 && rawStart < paragraphs.length && paragraphMatchesAnchor(paragraphs[rawStart]!, expectedAnchor)) {
      const end = Math.min(paragraphs.length - 1, rawStart + spanWidth);
      return { text: paragraphs.slice(rawStart, end + 1).join("\n"), status: "matched" };
    }
    // 2. Paragraphs above were inserted/deleted: locate unique matching anchor so we NEVER grab another scene's text
    const hits: number[] = [];
    for (let i = 0; i < paragraphs.length; i += 1) {
      if (paragraphMatchesAnchor(paragraphs[i]!, expectedAnchor)) hits.push(i);
    }
    if (hits.length === 1) {
      const shiftedStart = hits[0]!;
      const shiftedEnd = Math.min(paragraphs.length - 1, shiftedStart + spanWidth);
      return { text: paragraphs.slice(shiftedStart, shiftedEnd + 1).join("\n"), status: "shifted" };
    }
    return { text: "", status: "unverified" };
  }

  if (rawStart < 0 || rawStart >= paragraphs.length) {
    return { text: "", status: "unverified" };
  }
  const end = Math.max(rawStart, Math.min(paragraphs.length - 1, shot.sourceSpan.paragraphEnd));
  return { text: paragraphs.slice(rawStart, end + 1).join("\n"), status: "matched" };
}

export function extractAlignedShotScriptText(workspace: ProjectWorkspace, shot: Shot): string {
  return resolveAlignedShotScript(workspace, shot).text;
}

function findPreviousEpisodeShot(workspace: ProjectWorkspace, shot: Shot): Shot | null {
  const epShots = workspace.shots
    .filter((s) => s.episodeId === shot.episodeId)
    .sort((a, b) => a.orderIndex - b.orderIndex);
  const idx = epShots.findIndex((s) => s.id === shot.id);
  return idx > 0 ? epShots[idx - 1]! : null;
}

/**
 * Computes a deterministic dependency digest covering every shot input that could invalidate
 * a saved performance sheet: project aspectRatio, duration/trim, framing, verified script alignment,
 * visualPrompt, dialogue/speaker, on-screen characters, zone-scoped scene location, confirmed
 * first/last/reference media, and upstream adopted take version when a seam link is recorded.
 */
export function computePerformanceSheetDependencyDigest(
  workspace: ProjectWorkspace,
  shot: Shot,
): string {
  const scene = workspace.scenes.find((s) => s.id === shot.sceneId);
  const locAsset = resolveShotSceneAsset(workspace, shot);
  const onScreenAssets = shot.characterAssetIds
    .map((id) => workspace.assets.find((a) => a.id === id))
    .filter((a): a is NonNullable<typeof a> => Boolean(a))
    .map((a) => ({
      id: a.id,
      name: a.name.trim(),
      desc: a.description.trim(),
      locked: a.lockedRef,
      sha: a.mediaSha256 ?? a.mediaPath ?? "",
    }));
  const firstFrame = resolveConfirmedFirstFrameTake(shot, workspace.takes);
  const aligned = resolveAlignedShotScript(workspace, shot);
  const episode = workspace.episodes.find((e) => e.id === shot.episodeId);
  const rawParagraphAtSpan =
    episode && shot.sourceSpan
      ? (episode.scriptText
          .split(/\r?\n+/)
          .map((p) => p.trim())
          .filter(Boolean)[shot.sourceSpan.paragraphStart] ?? "")
      : "";
  const upstreamSeam = resolveShotSeamState(shot)?.upstreamSeam;
  const upstreamAdopted = upstreamSeam
    ? resolveUpstreamAdoptedTakeForShot(workspace, shot, false)
    : null;

  const payload = {
    aspectRatio: workspace.project.aspectRatio,
    durationSec: Number(shot.durationSec.toFixed(2)),
    trimInSec: Number(shot.trimInSec.toFixed(2)),
    trimOutSec: Number(shot.trimOutSec.toFixed(2)),
    scale: shot.scale,
    cameraMove: shot.cameraMove,
    visualPrompt: shot.visualPrompt.trim(),
    dialogue: shot.dialogue.trim(),
    speaker: shot.speaker.trim(),
    alignedScript: aligned.text,
    alignedScriptStatus: aligned.status,
    rawParagraphAtSpan,
    onScreenAssets,
    locationZoneId: scene?.locationZoneId ?? null,
    locationZoneLabel: scene?.locationZoneLabel ?? "",
    location: locAsset
      ? {
          id: locAsset.id,
          name: locAsset.name.trim(),
          desc: locAsset.description.trim(),
          lighting: locAsset.lightingNotes?.trim() ?? "",
          sha: locAsset.mediaSha256 ?? locAsset.mediaPath ?? "",
        }
      : (scene?.title ?? ""),
    firstFrameSha: firstFrame?.mediaSha256 ?? firstFrame?.mediaPath ?? "",
    endFramePath: shot.endFrameMediaPath ?? "",
    refVideoPath: shot.referenceVideoPath ?? "",
    spatialDigest: shot.spatialBlocking ? computeSpatialBlockingDigest(shot.spatialBlocking) : "",
    nativeAudioEnabled: shot.nativeAudioEnabled ?? true,
    ...(upstreamSeam && upstreamAdopted
      ? {
          upstreamAdopted: {
            shotId: upstreamAdopted.shotId,
            takeId: upstreamAdopted.takeId,
            trimInSec: upstreamAdopted.trimInSec,
            trimOutSec: upstreamAdopted.trimOutSec,
            seamStatus: upstreamAdopted.seamStatus,
          },
        }
      : {}),
  };
  return `ps1_${stableHash(JSON.stringify(payload))}`;
}

export type PerformanceSheetReviewState = {
  status: "none" | "ready" | "needs_review";
  currentDigest: string;
};

export function evaluatePerformanceSheetState(
  workspace: ProjectWorkspace,
  shot: Shot,
): PerformanceSheetReviewState {
  const currentDigest = computePerformanceSheetDependencyDigest(workspace, shot);
  const sheet = shot.performanceSheet ?? null;
  if (!sheet || isSyntheticMetadataOnlyPerformanceSheet(sheet)) {
    return { status: "none", currentDigest };
  }
  const isFresh = Boolean(sheet.dependencyDigest) && sheet.dependencyDigest === currentDigest;
  return {
    status: isFresh ? "ready" : "needs_review",
    currentDigest,
  };
}

export function formatPlainFlowPrompt(workspace: ProjectWorkspace, shot: Shot): string {
  const lockedRefs = workspace.assets
    .filter((a) => !suppressFaceDirection(shot.visualPrompt) && a.lockedRef && shot.characterAssetIds.includes(a.id))
    .map((a) => `${a.name}：${a.description || "保持设定一致"}`)
    .join("；");
  const locAsset = resolveShotSceneAsset(workspace, shot);
  const lighting = resolveSceneLightingNotes(workspace, shot);
  const prevShot = findPreviousEpisodeShot(workspace, shot);
  const continuityDirectives = compileConcreteContinuityDirectives(workspace, shot, prevShot);
  const spatialLine = compileSpatialBlockingPromptLine(shot.spatialBlocking, shot.visualPrompt, shot.characterAssetIds);
  const positiveGuard = buildPositiveAntiDriftLine(workspace, shot);
  const audioContract = buildAudioMouthContract(workspace, shot, shot.nativeAudioEnabled ?? true);
  return [
    workspace.project.aspectRatio === "9:16" ? "竖屏 9:16" : "横屏 16:9",
    workspace.project.stylePreset ? `画风：${workspace.project.stylePreset}` : "",
    lockedRefs ? `参考设定：${lockedRefs}` : "",
    locAsset?.lockedRef
      ? `场景空间：${locAsset.name}${locAsset.description.trim() ? `（${locAsset.description.trim()}）` : ""}`
      : "",
    lighting ? `场次光影基调：${lighting}` : "",
    spatialLine,
    continuityDirectives.length > 0 ? `连戏约束：${continuityDirectives.join("；")}` : "",
    `${shot.scale}，${shot.cameraMove}，${shot.durationSec}秒`,
    shot.visualPrompt.trim() || shot.title,
    positiveGuard ? `镜头守恒：${positiveGuard}` : "",
    audioContract,
  ]
    .filter(Boolean)
    .join("。");
}

export function compilePerformanceSheetPrompt(
  workspace: ProjectWorkspace,
  shot: Shot,
  sheet: ShotPerformanceSheet,
): string {
  const locAsset = resolveShotSceneAsset(workspace, shot);
  const prevShot = findPreviousEpisodeShot(workspace, shot);
  const continuityDirectives = compileConcreteContinuityDirectives(workspace, shot, prevShot);
  const spatialLine = compileSpatialBlockingPromptLine(shot.spatialBlocking, shot.visualPrompt, shot.characterAssetIds);
  const visibleChars = suppressFaceDirection(shot.visualPrompt) ? [] : shot.characterAssetIds
    .map((id) => workspace.assets.find((a) => a.id === id))
    .filter((a): a is NonNullable<typeof a> => Boolean(a))
    .map((a) => (a.description.trim() ? `${a.name}（${a.description.trim()}）` : a.name));

  const profileKey = sheet.profile ?? "standard";
  const profileMeta = PERFORMANCE_PROFILE_META[profileKey] ?? PERFORMANCE_PROFILE_META.standard;
  const ampKey = sheet.amplitude ?? profileMeta.defaultAmplitude;
  const ampLabel = MOTION_AMPLITUDE_LABELS[ampKey] ?? "自然适中";
  const lighting = resolveSceneLightingNotes(workspace, shot);

  const headerParts = [
    workspace.project.aspectRatio === "9:16" ? "竖屏 9:16" : "横屏 16:9",
    `${shot.scale} · ${shot.cameraMove} · ${shot.durationSec}秒`,
    `表演档位：${profileMeta.label}（幅度：${ampLabel}）`,
    workspace.project.stylePreset ? `画风：${workspace.project.stylePreset}` : "",
  ].filter(Boolean);

  const lines: string[] = [headerParts.join("，") + "。"];
  if (visibleChars.length > 0 || locAsset) {
    const refBits = [
      visibleChars.length > 0 ? `在场角色：${visibleChars.join("、")}` : "",
      locAsset ? `场景：${locAsset.name}${locAsset.description.trim() ? `（${locAsset.description.trim()}）` : ""}` : "",
    ].filter(Boolean);
    lines.push(refBits.join("；") + "。");
  }
  if (lighting) {
    lines.push(`场次光影与光学基调：${lighting}（全镜光源方向与色温保持连续）。`);
  }
  if (spatialLine) {
    lines.push(`${spatialLine}。`);
  }
  if (continuityDirectives.length > 0) {
    lines.push(`连戏约束：${continuityDirectives.join("；")}。`);
  }
  if (sheet.intent.trim()) lines.push(`表演意图：${sheet.intent.trim()}`);
  if (sheet.technique && !sheet.beats.some(b => b.action.trim() === sheet.technique!.instruction.trim())) lines.push(techniqueLine(sheet.technique));
  if (sheet.openingState.trim()) lines.push(`开场状态：${sheet.openingState.trim()}`);

  const beatLines = sheet.beats
    .map((b, idx) => {
      const prefix = b.timeRange?.trim() ? `${b.timeRange.trim()}｜` : `${idx + 1}. `;
      return `${prefix}${b.action.trim()}`;
    })
    .filter(Boolean);
  if (beatLines.length > 0) {
    lines.push("动作节拍：\n" + beatLines.join("\n"));
  }

  const keeps = sheet.keepConstraints.map((k) => k.trim()).filter(Boolean);
  const extraPositiveGuard = buildPositiveAntiDriftLine(workspace, shot, keeps);
  const mergedKeeps = extraPositiveGuard ? [...keeps, extraPositiveGuard] : keeps;
  if (mergedKeeps.length > 0) {
    lines.push(`必须保持：${mergedKeeps.join("；")}`);
  }
  if (sheet.endingState.trim()) {
    lines.push(`收镜状态：${sheet.endingState.trim()}`);
  }
  lines.push(buildAudioMouthContract(workspace, shot, shot.nativeAudioEnabled ?? true));
  if (shot.dialogue.trim()) {
    const sp = shot.speaker.trim();
    lines.push(`本镜原台词（不得改动）：${sp ? `${sp}：` : ""}${shot.dialogue.trim()}`);
  }
  return lines.join("\n");
}

export type FlowPromptResolution = {
  prompt: string;
  usedPerformanceSheet: boolean;
  skippedStaleSheet: boolean;
  reviewStatus: "none" | "ready" | "needs_review";
};

/**
 * Resolves the prompt text to copy for Google Flow or write into an external pack.
 * - `auto` NEVER silently uses a `needs_review` (stale) performance sheet: falls back to plain prompt
 *   and sets `skippedStaleSheet: true` so the caller can warn the user honestly.
 */
export function formatFlowPromptForShot(input: {
  workspace: ProjectWorkspace;
  shot: Shot;
  mode?: "auto" | "performance_sheet" | "plain";
  overrideSheet?: ShotPerformanceSheet | null;
}): FlowPromptResolution {
  const mode = input.mode ?? "auto";
  const state = evaluatePerformanceSheetState(input.workspace, input.shot);
  const sheet = input.overrideSheet ?? input.shot.performanceSheet ?? null;

  if (mode === "plain" || !sheet) {
    return {
      prompt: formatPlainFlowPrompt(input.workspace, input.shot),
      usedPerformanceSheet: false,
      skippedStaleSheet: false,
      reviewStatus: state.status,
    };
  }
  if (mode === "performance_sheet") {
    return {
      prompt: compilePerformanceSheetPrompt(input.workspace, input.shot, sheet),
      usedPerformanceSheet: true,
      skippedStaleSheet: false,
      reviewStatus: state.status,
    };
  }
  if (state.status === "ready") {
    return {
      prompt: compilePerformanceSheetPrompt(input.workspace, input.shot, sheet),
      usedPerformanceSheet: true,
      skippedStaleSheet: false,
      reviewStatus: "ready",
    };
  }
  return {
    prompt: formatPlainFlowPrompt(input.workspace, input.shot),
    usedPerformanceSheet: false,
    skippedStaleSheet: true,
    reviewStatus: "needs_review",
  };
}
