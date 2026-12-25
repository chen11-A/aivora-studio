import { CameraMoveSchema, ShotScaleSchema } from "../../shared/types/domain";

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
