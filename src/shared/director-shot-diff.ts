import type { Asset, Shot } from "./types/domain";
import type { DirectorProposedShot } from "./types/jobs";

/** Scalar fields on Shot directly written by proposal adoption. */
export const DIRECTOR_SHOT_SCALAR_FIELDS = [
  "title",
  "scale",
  "cameraMove",
  "durationSec",
  "visualPrompt",
  "dialogue",
  "speaker",
  "subtitle",
  "keyBeat",
  "keyBeatReason",
  "videoPlanMode",
] as const;

export type DirectorShotScalarField = (typeof DIRECTOR_SHOT_SCALAR_FIELDS)[number];

/** All fields written by proposal adoption that can overwrite an author's shot edits (including characters). */
export const DIRECTOR_SHOT_FIELDS = [
  ...DIRECTOR_SHOT_SCALAR_FIELDS,
  "characters",
] as const;

export type DirectorShotField = (typeof DIRECTOR_SHOT_FIELDS)[number];

export const DIRECTOR_SHOT_FIELD_LABELS: Record<DirectorShotField, string> = {
  title: "标题",
  scale: "景别",
  cameraMove: "运镜",
  durationSec: "时长",
  visualPrompt: "画面",
  dialogue: "对白",
  speaker: "说话人",
  subtitle: "字幕",
  characters: "角色",
  keyBeat: "关键节拍",
  keyBeatReason: "关键节拍理由",
  videoPlanMode: "视频模式",
};

export type DirectorShotDifference = {
  field: DirectorShotField;
  baseline: unknown;
  current: unknown;
  proposed: unknown;
  conflict: boolean;
};

export type DirectorShotDiffOptions = {
  baselineAssets?: ReadonlyArray<Pick<Asset, "id" | "kind" | "name">>;
  currentAssets?: ReadonlyArray<Pick<Asset, "id" | "kind" | "name">>;
};

export function normalizeCharacterNames(names: ReadonlyArray<string>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of names) {
    const clean = raw.trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

export function resolveShotCharacterNames(
  characterAssetIds: ReadonlyArray<string> | undefined,
  assets?: ReadonlyArray<Pick<Asset, "id" | "kind" | "name">>,
): string[] {
  if (!Array.isArray(characterAssetIds) || characterAssetIds.length === 0) return [];
  const byId = new Map<string, string>();
  if (assets) {
    for (const asset of assets) {
      if (asset.kind === "character" && asset.name.trim()) {
        byId.set(asset.id, asset.name.trim());
      }
    }
  }
  const names = characterAssetIds.map((id) => byId.get(id) ?? id.trim()).filter(Boolean);
  return normalizeCharacterNames(names);
}

function canonicalCharacterKey(value: unknown): string {
  if (!Array.isArray(value)) return "[]";
  const cleaned = normalizeCharacterNames(value.map((item) => String(item ?? "")));
  return JSON.stringify([...cleaned].sort((a, b) => a.localeCompare(b)));
}

export function sameDirectorFieldValue(field: DirectorShotField, a: unknown, b: unknown): boolean {
  if (field === "characters") {
    return canonicalCharacterKey(a) === canonicalCharacterKey(b);
  }
  return Object.is(a, b);
}

export function formatDirectorShotFieldValue(field: DirectorShotField, value: unknown): string {
  if (field === "characters") {
    const arr = Array.isArray(value) ? value.map((item) => String(item ?? "").trim()).filter(Boolean) : [];
    return arr.length > 0 ? arr.join("、") : "（无角色）";
  }
  if (field === "durationSec") {
    return typeof value === "number" ? `${value} 秒` : "（未设置）";
  }
  if (field === "keyBeat") {
    return value ? "是" : "否";
  }
  if (field === "videoPlanMode") {
    return value === "still_motion" ? "静帧推拉" : "付费动态";
  }
  const text = value === null || value === undefined ? "" : String(value).trim();
  return text || "（空）";
}

export function directorShotDifferences(
  baseline: Shot,
  current: Shot,
  proposed: DirectorProposedShot,
  options?: DirectorShotDiffOptions,
): DirectorShotDifference[] {
  const diffs: DirectorShotDifference[] = [];

  for (const field of DIRECTOR_SHOT_SCALAR_FIELDS) {
    const base = baseline[field];
    const now = current[field];
    const next =
      proposed[field] ??
      (field === "keyBeat"
        ? false
        : field === "keyBeatReason"
          ? ""
          : field === "videoPlanMode"
            ? "paid_video"
            : undefined);
    if (next === undefined || (Object.is(base, now) && Object.is(now, next))) continue;
    diffs.push({
      field,
      baseline: base,
      current: now,
      proposed: next,
      conflict: !Object.is(base, now) && !Object.is(base, next) && !Object.is(now, next),
    });
  }

  if (Array.isArray(proposed.characters)) {
    const baseChars = resolveShotCharacterNames(
      baseline.characterAssetIds,
      options?.baselineAssets ?? options?.currentAssets,
    );
    const nowChars = resolveShotCharacterNames(
      current.characterAssetIds,
      options?.currentAssets ?? options?.baselineAssets,
    );
    const nextChars = normalizeCharacterNames(proposed.characters);
    const sameBaseNow = sameDirectorFieldValue("characters", baseChars, nowChars);
    const sameBaseNext = sameDirectorFieldValue("characters", baseChars, nextChars);
    const sameNowNext = sameDirectorFieldValue("characters", nowChars, nextChars);
    if (!(sameBaseNow && sameNowNext)) {
      diffs.push({
        field: "characters",
        baseline: baseChars,
        current: nowChars,
        proposed: nextChars,
        conflict: !sameBaseNow && !sameBaseNext && !sameNowNext,
      });
    }
  }

  return diffs;
}
