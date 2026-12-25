import type { DirectorNormalizationItem } from "../../shared/director-v33-types";
import { CameraMoveSchema, ShotScaleSchema } from "../../shared/types/domain";
import type { DirectorProposal } from "../../shared/types/jobs";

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
            warnings.push(`景别：${String(fields.scale ?? "未提供")} → 中景（不支持原值）`);
          }
          if (!CameraMoveSchema.safeParse(fields.cameraMove).success) {
            warnings.push(`运镜：${String(fields.cameraMove ?? "未提供")} → 固定（不支持原值）`);
          }
          if (
            typeof fields.durationSec !== "number" ||
            !Number.isInteger(fields.durationSec) ||
            fields.durationSec < 1 ||
            fields.durationSec > 30
          ) {
            warnings.push(`时长：${String(fields.durationSec ?? "未提供")} → 4 秒（超出支持范围）`);
          }
          return { ...fields, normalizationWarnings: warnings };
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
