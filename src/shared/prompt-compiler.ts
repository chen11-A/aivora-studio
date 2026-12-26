import { isKnownValue, resolveShotEffectiveZone } from "./continuity-validator";
import { resolveShotContinuityPlan } from "./shot-seam-helpers";
import type { Asset, ProjectWorkspace, Shot } from "./types/domain";
import type { AntiDriftCompileTrack } from "./types/jobs";
import { hasNoVisiblePeople, resolveVisualFocus } from "./shot-focus";
import {
  MOTION_AMPLITUDE_LABELS,
  PERFORMANCE_PROFILE_META,
  type ShotPerformanceSheet,
} from "./types/performance-sheet";

export const SCENE_LIGHTING_PRESETS: ReadonlyArray<{
  id: string;
  label: string;
  value: string;
}> = [
  {
    id: "overcast_window",
    label: "阴天窗边柔光",
    value: "左前上方大面积阴天窗边柔光，中性略冷自然日光，暗部保留细节，焦平面稳定",
  },
  {
    id: "warm_indoor",
    label: "暖调室内钨丝",
    value: "室内暖黄钨丝主光配合柔暗背景，明暗过渡平缓，色温稳定不偏绿，浅景深自然虚化",
  },
  {
    id: "night_rim",
    label: "冷夜逆光轮廓",
    value: "冷青夜色环境光配侧后方轮廓逆光，主体保留低照度层次不过曝，曝光与白平衡全程稳定",
  },
  {
    id: "daylight_natural",
    label: "自然日光浅景深",
    value: "侧前方自然日光，真实肤色与微暖高光不过度磨皮，主光方向固定，焦平面紧跟主体不呼吸抽动",
  },
];

export function isZoneAssetExcluded(
  assetName: string,
  excludedZoneLabels: ReadonlyArray<string>,
): boolean {
  const norm = assetName.trim();
  if (!norm) return false;
  return excludedZoneLabels.some((ex) => {
    const e = ex.trim();
    return e.length > 0 && (norm === e || norm.includes(e) || e.includes(norm));
  });
}

export function zoneMatchesAssetName(assetName: string, zoneLabel: string): boolean {
  const a = assetName.trim();
  const z = zoneLabel.trim();
  if (!a || !z) return false;
  return a === z || a.includes(z) || (a.length >= 2 && z.includes(a));
}

export function isDepartedLocationInText(text: string, assetName: string): boolean {
  const clean = assetName.trim();
  if (!clean) return false;
  const escaped = clean.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const departRe = new RegExp(
    `(?:走出|离开|迈出|跨出|远离|告别|不回|不再回|勿回)(?:了)?(?:那座|这座|那片|这片|那间|这间|老|旧|破|候船|岸边|江边){0,2}${escaped}`,
  );
  return departRe.test(text);
}

export function resolveShotSceneAsset(workspace: ProjectWorkspace, shot: Shot, edge: "in" | "out" = "in"): Asset | null {
  const scene = workspace.scenes.find((s) => s.id === shot.sceneId);
  const zone = resolveShotEffectiveZone(workspace, shot, edge);
  const sceneAssets = workspace.assets.filter((a) => a.kind === "scene");
  const nameCounts = new Map<string, number>();
  for (const a of sceneAssets) {
    const key = a.name.trim();
    if (key) nameCounts.set(key, (nameCounts.get(key) ?? 0) + 1);
  }
  const shotOwnVisualText = [
    shot.title,
    shot.visualPrompt,
    shot.performanceSheet?.intent ?? "",
    edge === "out" ? (shot.performanceSheet?.endingState ?? "") : (shot.performanceSheet?.openingState ?? ""),
  ]
    .filter(Boolean)
    .join(" ");

  // 1. Explicit shot continuityIn/Out.sceneAssetId (highest precedence, exact ID)
  if (zone.sceneAssetId) {
    const explicit = sceneAssets.find((a) => a.id === zone.sceneAssetId);
    if (explicit && !isZoneAssetExcluded(explicit.name, zone.excludedZoneLabels)) {
      return explicit;
    }
  }

  // 2. Scene's explicit sceneReferenceAssetIds matching explicit zoneLabel (bidirectional match)
  const explicitZoneLabel =
    (edge === "out" ? resolveShotContinuityPlan(shot)?.continuityOut?.locationZoneLabel : resolveShotContinuityPlan(shot)?.continuityIn?.locationZoneLabel)?.trim() ||
    scene?.locationZoneLabel?.trim() ||
    "";
  const hasExplicitZoneLabel =
    explicitZoneLabel.length > 0 &&
    explicitZoneLabel.toLowerCase() !== "unknown" &&
    explicitZoneLabel !== "未知";

  const sceneRefIds = scene?.sceneReferenceAssetIds ?? [];
  if (sceneRefIds.length > 0 && hasExplicitZoneLabel) {
    const candidates = sceneRefIds
      .map((id) => sceneAssets.find((a) => a.id === id))
      .filter((a): a is Asset => a !== undefined && !isZoneAssetExcluded(a.name, zone.excludedZoneLabels));
    const zoneMatched = candidates.find((a) => zoneMatchesAssetName(a.name, explicitZoneLabel));
    if (zoneMatched) return zoneMatched;
  }

  // Helper: finds unique non-excluded scene asset explicitly named in the shot's own visual text
  const findShotOwnVisualSceneMatches = () =>
    sceneAssets
      .filter((a) => {
        const clean = a.name.trim();
        if (clean.length < 2 || (nameCounts.get(clean) ?? 0) > 1) return false;
        if (isZoneAssetExcluded(clean, zone.excludedZoneLabels)) return false;
        if (!shotOwnVisualText.includes(clean)) return false;
        if (isDepartedLocationInText(shotOwnVisualText, clean)) return false;
        return true;
      })
      .sort((a, b) => {
        const lockDiff = Number(Boolean(b.lockedRef)) - Number(Boolean(a.lockedRef));
        if (lockDiff !== 0) return lockDiff;
        return b.name.trim().length - a.name.trim().length;
      });

  // 3. Confirmed scene.locationAssetId (exact ID, preventing same-name asset collisions!)
  //    ONLY when not excluded, not departed in shot visual text (e.g. "离开雨棚来到露天码头"),
  //    and not overridden by a different unique locked scene asset named in this shot's visual text.
  if (scene?.locationAssetId) {
    const bound = sceneAssets.find((a) => a.id === scene.locationAssetId);
    if (bound && !isZoneAssetExcluded(bound.name, zone.excludedZoneLabels)) {
      const conflictsWithExplicitZone = Boolean(
        hasExplicitZoneLabel && !zoneMatchesAssetName(bound.name, explicitZoneLabel),
      );
      const departedBound = isDepartedLocationInText(shotOwnVisualText, bound.name);
      const boundMentionedAsActive = !departedBound && shotOwnVisualText.includes(bound.name.trim());
      const otherShotVisualMatches = !hasExplicitZoneLabel && !boundMentionedAsActive
        ? findShotOwnVisualSceneMatches().filter((a) => a.id !== bound.id)
        : [];
      if (!conflictsWithExplicitZone && !departedBound && otherShotVisualMatches.length === 0) {
        return bound;
      }
    }
  }

  // 4. Non-excluded fallback in sceneReferenceAssetIds
  if (sceneRefIds.length > 0) {
    const candidates = sceneRefIds
      .map((id) => sceneAssets.find((a) => a.id === id))
      .filter((a): a is Asset => a !== undefined && !isZoneAssetExcluded(a.name, zone.excludedZoneLabels));
    if (!hasExplicitZoneLabel && candidates[0] && !isDepartedLocationInText(shotOwnVisualText, candidates[0].name)) {
      return candidates[0];
    }
  }

  // 5. Explicit zone label match against scene assets (bidirectional: e.g. asset "码头" <-> zone "露天码头")
  if (hasExplicitZoneLabel) {
    const candidates = sceneAssets.filter((a) => !isZoneAssetExcluded(a.name, zone.excludedZoneLabels));
    const exact = candidates.filter((a) => a.name.trim() === explicitZoneLabel);
    if (exact.length === 1) return exact[0]!;
    if (exact.length > 1) return null;
    const matched = candidates
      .filter((a) => zoneMatchesAssetName(a.name, explicitZoneLabel))
      .sort((a, b) => b.name.trim().length - a.name.trim().length);
    if (matched.length === 1) return matched[0]!;
    if (matched.length > 1 && matched[0]!.name.trim().length > matched[1]!.name.trim().length) {
      return matched[0]!;
    }
  }

  // 6. Grounded visual-location fallback (STRICTLY visual fields only — NEVER dialogue/subtitle, preserving F03!):
  const shotVisualParts = [shotOwnVisualText];
  if (!hasExplicitZoneLabel && scene?.title && !isZoneAssetExcluded(scene.title, zone.excludedZoneLabels)) {
    shotVisualParts.push(scene.title);
  }
  const visualLocationText = shotVisualParts.filter(Boolean).join(" ");
  if (visualLocationText.trim()) {
    const visualMatches = sceneAssets
      .filter((a) => {
        const clean = a.name.trim();
        if (clean.length < 2 || (nameCounts.get(clean) ?? 0) > 1) return false;
        if (isZoneAssetExcluded(clean, zone.excludedZoneLabels)) return false;
        if (!visualLocationText.includes(clean)) return false;
        if (isDepartedLocationInText(visualLocationText, clean)) return false;
        return true;
      })
      .sort((a, b) => {
        const lockDiff = Number(Boolean(b.lockedRef)) - Number(Boolean(a.lockedRef));
        if (lockDiff !== 0) return lockDiff;
        return b.name.trim().length - a.name.trim().length;
      });
    if (visualMatches.length === 1) return visualMatches[0]!;
    if (
      visualMatches.length > 1 &&
      (Boolean(visualMatches[0]!.lockedRef) !== Boolean(visualMatches[1]!.lockedRef) ||
        visualMatches[0]!.name.trim().includes(visualMatches[1]!.name.trim()))
    ) {
      return visualMatches[0]!;
    }
  }

  return null;
}

export function resolveSceneLightingNotes(workspace: ProjectWorkspace, shot: Shot, edge: "in" | "out" = "in"): string {
  const loc = resolveShotSceneAsset(workspace, shot, edge);
  return loc?.lightingNotes?.trim() ?? "";
}

/**
 * Determines whether visible on-screen characters in this shot should stay closed-mouth.
 */
export function isShotSilentOnScreen(workspace: ProjectWorkspace, shot: Shot): boolean {
  const dialogue = shot.dialogue.trim();
  const speaker = shot.speaker.trim();
  const promptText = `${shot.visualPrompt} ${shot.title}`;
  if (!dialogue) return true;
  // Silence or a pause in the visual text may describe the listener or only one beat.
  if (/^(?:旁白|画外音|内心独白|独白|OS|VO|Narrator)$/i.test(speaker)) return true;
  if (/(?:画外音|门外|窗外|传音|内心独白|旁白)/.test(promptText) && speaker) {
    if (promptText.includes(speaker) || !shot.characterAssetIds.length) return true;
  }
  if (shot.speakerAssetId && shot.characterAssetIds.length > 0 && !shot.characterAssetIds.includes(shot.speakerAssetId)) {
    return true;
  }
  if (speaker && shot.characterAssetIds.length > 0) {
    const onScreenNames = shot.characterAssetIds
      .map((id) => workspace.assets.find((a) => a.id === id)?.name?.trim() ?? "")
      .filter(Boolean);
    if (onScreenNames.length > 0 && !onScreenNames.includes(speaker)) {
      return true;
    }
  }
  return false;
}

/**
 * Dual-track model routing:
 * - `negative_channel`: models with a dedicated `negative_prompt` API field (Kling / ComfyUI)
 * - `positive_only`: diffusion/DiT models where long "do not..." lists in positive text trigger reverse activation
 */
export function resolveAntiDriftTrack(protocol?: string | null): AntiDriftCompileTrack {
  if (protocol === "kling-video" || protocol === "comfy-worker") {
    return "negative_channel";
  }
  return "positive_only";
}

export type ShotAntiDriftRules = {
  tags: string[];
  negativeTokens: string[];
  positiveLocks: string[];
};

export function resolveShotAntiDriftRules(
  workspace: ProjectWorkspace,
  shot: Shot,
): ShotAntiDriftRules {
  const tags: string[] = [];
  const negativeTokens: string[] = [];
  const positiveLocks: string[] = [];

  if (shot.cameraMove === "固定") {
    tags.push("固定机位防漂移");
    negativeTokens.push("镜头意外推拉", "背景随主体平移");
    positiveLocks.push("机位与景别保持固定，背景相对位置稳定不平移");
  }
  if (shot.scale === "特写" || shot.scale === "近景") {
    const focus = resolveVisualFocus(shot.visualPrompt);
    if (focus === "face") {
      tags.push("面部特写防换脸磨皮");
      negativeTokens.push("换脸变形", "斗鸡眼", "蜡像过度磨皮", "睫毛穿插");
      positiveLocks.push("五官骨相与皮肤自然肌理连贯，对焦锁定眼睛不抽动");
    } else if (focus === "hand") {
      tags.push("手部动作对焦");
      positiveLocks.push("对焦保持指尖及其接触的纸页或信角，接触与遮挡关系连贯");
    } else if (focus === "object") {
      tags.push("物体对焦");
      positiveLocks.push("对焦沿用画面描述指定的物体位置，保持焦平面稳定");
    } else {
      tags.push("对焦主体待明确");
      positiveLocks.push("对焦主体未明确，遵循画面描述与实际参考构图");
    }
  }
  if (isShotSilentOnScreen(workspace, shot) && resolveVisualFocus(shot.visualPrompt) !== "hand" && !hasNoVisiblePeople(shot.visualPrompt)) {
    tags.push("无台词全程闭口");
    negativeTokens.push("无故张嘴", "假口型循环", "多余露齿");
    positiveLocks.push("在场人物全程闭口不张嘴，无多余口型变化");
  }
  tags.push("无水印色温稳定");
  negativeTokens.push("烤死字幕水印", "曝光色温闪烁");
  positiveLocks.push("画面干净无字幕水印，光源方向与色温全程连续稳定");
  if (shot.visibleTextConstraint?.trim()) {
    tags.push("画面文字护栏");
    negativeTokens.push("错别字乱码", "文字闪烁变形");
    positiveLocks.push(`画面文字护栏：${shot.visibleTextConstraint.trim()}（字形与排版全程时间稳定，严禁乱码或跳字）`);
  }

  return { tags, negativeTokens, positiveLocks };
}

function splitNegativeTokens(raw: string): string[] {
  return raw
    .split(/[,，、;；\n]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Builds the model-appropriate `negativePrompt` string:
 * - On `negative_channel` protocols (`kling-video`, `comfy-worker`), merges user negativePrompt with
 *   auto high-hit anti-drift tokens (deduplicated).
 * - On `positive_only` protocols, preserves only explicit user input without polluting unused fields.
 */
export function compileEffectiveNegativePrompt(
  workspace: ProjectWorkspace,
  shot: Shot,
  protocol?: string | null,
): string {
  const userTokens = splitNegativeTokens(shot.negativePrompt);
  if (resolveAntiDriftTrack(protocol) !== "negative_channel") {
    return shot.negativePrompt.trim();
  }
  const autoTokens = resolveShotAntiDriftRules(workspace, shot).negativeTokens;
  const merged: string[] = [];
  const seen = new Set<string>();
  for (const token of [...userTokens, ...autoTokens]) {
    if (!seen.has(token)) {
      seen.add(token);
      merged.push(token);
    }
  }
  return merged.join("，");
}

/**
 * Builds a concise positive anti-drift lock sentence for models without a dedicated negative channel
 * (Veo / Flow / Seedance / Grok) — avoids dumping long "don't X" laundry lists that cause reverse activation.
 */
export function buildPositiveAntiDriftLine(
  workspace: ProjectWorkspace,
  shot: Shot,
  existingConstraints: ReadonlyArray<string> = [],
): string {
  const existing = existingConstraints.join(" ");
  const rules = resolveShotAntiDriftRules(workspace, shot);
  const filtered = rules.positiveLocks.filter((lock) => {
    if (lock.includes("闭口") && existing.includes("闭口")) return false;
    if (lock.includes("机位") && existing.includes("机位")) return false;
    return true;
  });
  return filtered.length > 0 ? filtered.join("；") : "";
}

/**
 * Builds an explicit, consistent audio & mouth contract for both API video dispatch and Flow prompts.
 */
export function buildAudioMouthContract(
  workspace: ProjectWorkspace,
  shot: Shot,
  nativeAudioEnabled: boolean,
  suppressLipSync = false,
): string {
  const silent = suppressLipSync || isShotSilentOnScreen(workspace, shot);
  const dialogue = shot.dialogue.trim();
  const speaker = shot.speaker.trim();
  const offscreenDirection = silent && dialogue ? "画外对白交给后期配音，不为画外对白新增入画人物。" : "";
  if (silent && (resolveVisualFocus(shot.visualPrompt) === "hand" || hasNoVisiblePeople(shot.visualPrompt))) {
    return nativeAudioEnabled
      ? `音画：仅保留与画面动作同步的自然环境底噪与细微物理声效，不配背景音乐与额外人声。${offscreenDirection}`
      : `音画：本镜无需生成原声。${offscreenDirection}`;
  }
  if (nativeAudioEnabled) {
    if (!silent && dialogue) {
      return `音画与口型：${speaker ? `${speaker}` : "说话人"}自然开口说原台词「${dialogue}」（不得改动），非说话人保持闭口，伴随同步自然环境音，不额外叠加背景音乐。`;
    }
    return `音画与口型：在场人物全程闭口不说话，仅保留与画面动作同步的自然环境底噪与细微物理声效，不配背景音乐与额外人声。${offscreenDirection}`;
  }
  if (!silent && dialogue) {
    return `口型与声音：${speaker ? `${speaker}` : "说话人"}按台词「${dialogue}」节奏自然开口，非说话人全程闭口（人声由后期配音轨合成）。`;
  }
  return `口型与声音：${offscreenDirection || "本镜无对白且无需生成原声，"}在场人物全程闭口不张嘴、不做口型循环。`;
}

/**
 * Formats a persisted, fresh ShotPerformanceSheet into a compact, budget-disciplined directive block
 * for direct API video models (Kling / Seedance / Veo / ComfyUI / Grok).
 */
export function buildCompactPerformanceBlock(sheet: ShotPerformanceSheet): string {
  const profileKey = sheet.profile ?? "standard";
  const profileMeta = PERFORMANCE_PROFILE_META[profileKey] ?? PERFORMANCE_PROFILE_META.standard;
  const ampKey = sheet.amplitude ?? profileMeta.defaultAmplitude;
  const ampLabel = MOTION_AMPLITUDE_LABELS[ampKey] ?? "自然适中";

  const lines: string[] = [
    `[单镜表演单 · ${profileMeta.label} · 动作幅度：${ampLabel}]`,
  ];
  if (sheet.intent.trim()) lines.push(`表演意图：${sheet.intent.trim()}`);
  if (sheet.openingState.trim()) lines.push(`开场起势：${sheet.openingState.trim()}`);
  const beats = sheet.beats
    .slice(0, 5)
    .map((b, idx) => `${b.timeRange?.trim() ? `${b.timeRange.trim()}｜` : `${idx + 1}. `}${b.action.trim()}`)
    .filter(Boolean);
  if (beats.length > 0) {
    lines.push(`动作节拍：\n${beats.join("\n")}`);
  }
  const keeps = sheet.keepConstraints.map((k) => k.trim()).filter(Boolean).slice(0, 5);
  if (keeps.length > 0) {
    lines.push(`守恒约束：${keeps.join("；")}`);
  }
  if (sheet.endingState.trim()) {
    lines.push(`收镜落点：${sheet.endingState.trim()}`);
  }
  return lines.join("\n");
}

/**
 * Builds an image-generation prompt for the shot's target END FRAME (`first_last` bridging),
 * anchoring identity, wardrobe, scene architecture, and lighting to the confirmed first frame
 * while advancing ONLY pose/gaze/prop placement to `endingState`.
 */
export function buildShotEndFramePrompt(
  workspace: ProjectWorkspace,
  shot: Shot,
  overrideEndingState?: string,
): string {
  const ending =
    overrideEndingState?.trim() ||
    shot.performanceSheet?.endingState?.trim() ||
    shot.visualPrompt.trim() ||
    shot.title;
  const locAsset = resolveShotSceneAsset(workspace, shot, "out");
  const lighting = resolveSceneLightingNotes(workspace, shot, "out");
  const openingZone = resolveShotEffectiveZone(workspace, shot, "in").zoneLabel;
  const endingZone = resolveShotEffectiveZone(workspace, shot, "out").zoneLabel;
  const changesZone = isKnownValue(openingZone) && isKnownValue(endingZone) && openingZone !== endingZone;
  const changesLight = (shot.performanceSheet?.allowedChanges ?? []).some((c) => c.kind === "light_change");
  const visibleChars = shot.characterAssetIds
    .map((id) => workspace.assets.find((a) => a.id === id))
    .filter((a): a is Asset => Boolean(a))
    .map((a) => (a.description.trim() ? `${a.name}（${a.description.trim()}）` : a.name));

  const orientation = workspace.project.aspectRatio === "9:16" ? "竖屏 9:16 构图。" : "横屏 16:9 构图。";
  const style = workspace.project.stylePreset ? `统一画风：${workspace.project.stylePreset}。` : "";
  const silent = isShotSilentOnScreen(workspace, shot);

  return [
    orientation,
    style,
    `目标尾帧静态画面（首尾帧桥接终点 · 景别：${shot.scale} · 运镜：${shot.cameraMove}）。`,
    changesZone
      ? "保持首帧可见主体状态连续；按剧情进入收镜目标空间，不复制首帧背景，不回退旧空间。"
      : resolveVisualFocus(shot.visualPrompt) === "face"
        ? "严格沿用首帧参考图中的同一张脸部骨相、同一发型服装、同一室内外背景空间与同一机位透视，绝不换脸、绝不改变场景陈设。"
        : "保持首帧可见主体、背景空间与机位透视的连续，按照收镜目标推进动作。",
    visibleChars.length > 0 ? `在场角色：${visibleChars.join("、")}。` : "",
    locAsset
      ? `场景空间：${locAsset.name}${locAsset.description.trim() ? `（${locAsset.description.trim()}）` : ""}。`
      : "",
    lighting ? `场次光影与光学基调（${changesZone || changesLight ? "以收镜状态为准" : "与首帧保持一致"}）：${lighting}。` : "",
    `本镜收镜目标姿态与落点：${ending}。`,
    silent && resolveVisualFocus(shot.visualPrompt) === "face" ? "人物保持自然闭口状态，无多余文字水印。" : "画面干净无多余文字水印。",
  ]
    .filter(Boolean)
    .join("\n");
}
