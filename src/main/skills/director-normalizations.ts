import type { DirectorNormalizationItem } from "../../shared/director-v33-types";
import { AllowedContinuityChangeKindSchema } from "../../shared/types/continuity";
import { safeDiagnostic } from "../storage/private-diagnostics";
import { CameraMoveSchema, ShotScaleSchema } from "../../shared/types/domain";
import { paceScreenplayCuts } from "../../shared/screenplay-writing";
import type { DirectorProposal, DirectorProposedShot } from "../../shared/types/jobs";

function original(value: unknown) {
  if (value === undefined) return "未提供";
  if (typeof value === "number") return String(value);
  if (typeof value === "string" && value && !Number.isFinite(Number(value)) &&
      value.trim() === value && !/[\n\r→]/.test(value)) return value;
  return JSON.stringify(value)?.replaceAll("→", "\\u2192") ?? "无法识别";
}

// Readable, strict checks at the adoption boundary. Zod defaults are only for the preview.
export function containsUncompiledDirection(proposal: DirectorProposal) {
  return proposal.scenes.some((scene) => scene.shots.some((shot) =>
    !ShotScaleSchema.safeParse(shot.scale).success || !CameraMoveSchema.safeParse(shot.cameraMove).success ||
    !Number.isInteger(shot.durationSec) || shot.durationSec < 1 || shot.durationSec > 30,
  ));
}

export function allowAutomaticMerge(shot: DirectorProposedShot) {
  return !shot.continuityIn && !shot.continuityOut && !shot.allowedChanges?.length &&
    !shot.normalizationWarnings?.length && !shot.existingShotId;
}

export function recordMergedDirection(a: DirectorProposedShot, b: DirectorProposedShot, output: DirectorProposedShot) {
  const frame = (shot: DirectorProposedShot) => [shot.scale, shot.cameraMove, shot.durationSec + " 秒"].join(" · ");
  output.normalizationWarnings = [...(output.normalizationWarnings ?? []),
    "合镜：" + frame(a) + " ＋ " + frame(b) + " → " + frame(output) + "（场次镜头软目标）"];
}

export function paceDirectorProposal(proposal: DirectorProposal, target: number | null): DirectorProposal {
  if (!target) return proposal;
  const paced = paceScreenplayCuts(proposal.scenes.flatMap((scene) => scene.shots), target);
  let index = 0;
  return { ...proposal, scenes: proposal.scenes.map((scene) => ({
    ...scene, shots: scene.shots.map((originalShot) => {
      const next = paced[index++]!;
      if (next.durationSec === originalShot.durationSec || proposal.sourceMode !== "ai") return next;
      return { ...next, normalizationWarnings: [
        ...(next.normalizationWarnings ?? []),
        "时长：" + originalShot.durationSec + " 秒 → " + next.durationSec + " 秒（目标片长与对白节奏）",
      ] };
    }),
  })) };
}

export class DirectorChangeKindError extends Error {}

// Only normalize a model's proposed change, never persisted plans or an approval payload.
function annotateChange(change: unknown, scene: number, shot: number, index: number, warnings: string[]) {
  const kind = change && typeof change === "object" && "kind" in change ? change.kind : undefined;
  if (kind === "character_movement" && change && typeof change === "object") {
    warnings.push("连戏变化第 " + (index + 1) + " 项：character_movement → position_change（人物走位，请核对原文）");
    return { ...change, kind: "position_change" };
  }
  if (!AllowedContinuityChangeKindSchema.safeParse(kind).success) {
    const label = typeof kind === "string" && /^[a-z][a-z0-9_]{0,47}$/.test(kind) && safeDiagnostic(kind) === kind ? "「" + kind + "」" : "";
    throw new DirectorChangeKindError(
      "回复第 " + (scene + 1) + " 场第 " + (shot + 1) + " 镜的 allowedChanges[" + index + "].kind" + label +
      " 无效。请核对原文，人物走位用 position_change，道具交接用 prop_transfer。可用值为 " +
      AllowedContinuityChangeKindSchema.options.join("、") + "。未写入分镜，未自动重发。再次请求前请核对用量。",
    );
  }
  return change;
}

export function annotateDirectorNormalizations(value: unknown): unknown {
  if (!value || typeof value !== "object" || !("scenes" in value) || !Array.isArray(value.scenes)) {
    return value;
  }
  return {
    ...value,
    scenes: value.scenes.map((scene: unknown, sceneIndex: number) => {
      if (!scene || typeof scene !== "object" || !("shots" in scene) || !Array.isArray(scene.shots)) {
        return scene;
      }
      return {
        ...scene,
        shots: scene.shots.map((shot: unknown, shotIndex: number) => {
          if (!shot || typeof shot !== "object") return shot;
          const fields = shot as Record<string, unknown>;
          const warnings: string[] = [];
          if (!ShotScaleSchema.safeParse(fields.scale).success) {
            warnings.push(`景别：${original(fields.scale)} → 中景（不支持原值）`);
          }
          if (!CameraMoveSchema.safeParse(fields.cameraMove).success) {
            warnings.push(`运镜：${original(fields.cameraMove)} → 固定（不支持原值）`);
          }
          if (
            typeof fields.durationSec !== "number" ||
            !Number.isInteger(fields.durationSec) ||
            fields.durationSec < 1 ||
            fields.durationSec > 30
          ) {
            warnings.push(`时长：${original(fields.durationSec)} → 4 秒（超出支持范围）`);
          } else if (fields.durationSec > 15) {
            warnings.push("时长：" + fields.durationSec + " 秒 → " + fields.durationSec + " 秒（超过导演要求的 15 秒，请确认是否保留）");
          }
          const normalized = { ...fields };
          if (Array.isArray(fields.allowedChanges))
            normalized.allowedChanges = fields.allowedChanges.map((change, i) =>
              annotateChange(change, sceneIndex, shotIndex, i, warnings));
          return { ...normalized, normalizationWarnings: warnings, creativeRationale: undefined };
        }),
      };
    }),
  };
}

export function parseDirectorNormalizationWarning(raw: string): {
  fieldLabel: string;
  originalValue: string;
  replacementValue: string;
  reason: string;
} {
  const match = raw.match(/^([^：:]+)[：:]\s*(.+?)\s*→\s*(.+?)(?:（([^）]+)）)?$/);
  if (match) {
    return {
      fieldLabel: match[1]!.trim(),
      originalValue: match[2]!.trim(),
      replacementValue: match[3]!.trim(),
      reason: (match[4] ?? "参数已规范化").trim(),
    };
  }
  return {
    fieldLabel: "镜头参数",
    originalValue: "原始建议",
    replacementValue: "系统默认值",
    reason: raw.trim() || "不支持原值",
  };
}

export function collectDirectorNormalizations(
  proposal: DirectorProposal,
): DirectorNormalizationItem[] {
  const items: DirectorNormalizationItem[] = [];
  let flatShotIndex = 0;
  for (const scene of proposal.scenes) {
    for (const shot of scene.shots) {
      for (const raw of shot.normalizationWarnings ?? []) {
        const parsed = parseDirectorNormalizationWarning(raw);
        items.push({
          flatShotIndex,
          sceneTitle: scene.title,
          shotTitle: shot.title,
          fieldLabel: parsed.fieldLabel,
          originalValue: parsed.originalValue,
          replacementValue: parsed.replacementValue,
          reason: parsed.reason,
          raw,
        });
      }
      flatShotIndex += 1;
    }
  }
  return items;
}
