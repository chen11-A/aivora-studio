import type { DirectorNormalizationItem } from "../../shared/director-v33-types";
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

export function annotateDirectorNormalizations(value: unknown): unknown {
  if (!value || typeof value !== "object" || !("scenes" in value) || !Array.isArray(value.scenes)) {
    return value;
  }
  return {
    ...value,
    scenes: value.scenes.map((scene: unknown) => {
      if (!scene || typeof scene !== "object" || !("shots" in scene) || !Array.isArray(scene.shots)) {
        return scene;
      }
      return {
        ...scene,
        shots: scene.shots.map((shot: unknown) => {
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
          return { ...fields, normalizationWarnings: warnings, creativeRationale: undefined };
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
