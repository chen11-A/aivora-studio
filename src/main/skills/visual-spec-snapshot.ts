import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import type { ProjectWorkspace } from "../../shared/types/domain";
import type {
  EffectiveVisualSpec,
  VisualSpecContent,
  VisualSpecFieldSources,
  VisualSpecScope,
  VisualSpecVersion,
} from "../../shared/types/visual-spec";
import { resolveConfinedMediaPath } from "../media/media-protocol";
import { sha256FileSyncChunked } from "../storage/cas-file";
import type { ProjectStore } from "../storage/project-store";
import { openSqlite, type SqliteDriver } from "../storage/sqlite-driver";
import { loadLatestVisualSpecs } from "../storage/visual-spec-store";

export type ResolveVisualSpecOptions = {
  db?: SqliteDriver;
  projects?: ProjectStore;
  specs?: ReadonlyArray<VisualSpecVersion>;
};

const SCOPE_ORDER: Record<VisualSpecScope, number> = {
  project: 0,
  scene: 1,
  shot: 2,
};

function readProjectLatestSpecs(
  ws: ProjectWorkspace,
  options?: ResolveVisualSpecOptions,
): ReadonlyArray<VisualSpecVersion> {
  if (options?.specs) return options.specs;
  if (options?.db) return loadLatestVisualSpecs(options.db, ws.project.id);
  if (options?.projects) {
    return options.projects.withProjectDb(ws.project.id, (db) =>
      loadLatestVisualSpecs(db, ws.project.id),
    );
  }
  const dbPath = path.join(ws.dirPath, "project.db");
  if (!ws.dirPath || !existsSync(dbPath)) return [];
  const db = openSqlite(dbPath, { readOnly: true });
  try {
    return loadLatestVisualSpecs(db, ws.project.id);
  } finally {
    db.close();
  }
}

/**
 * Resolves the effective visual spec for a shot by merging project → scene → shot layers
 * (shot > scene > project for non-empty fields; exceptions accumulate; references union).
 */
export function resolveEffectiveVisualSpec(
  ws: ProjectWorkspace,
  shotId: string,
  options?: ResolveVisualSpecOptions,
): EffectiveVisualSpec {
  const shot = ws.shots.find((item) => item.id === shotId);
  if (!shot) {
    throw new Error(`镜头不存在：${shotId}`);
  }
  const latest = readProjectLatestSpecs(ws, options);
  const applicable = latest
    .filter(
      (item) =>
        item.projectId === ws.project.id &&
        ((item.scope === "project" && item.scopeId === ws.project.id) ||
          (item.scope === "scene" && item.scopeId === shot.sceneId) ||
          (item.scope === "shot" && item.scopeId === shot.id)),
    )
    .sort((a, b) => SCOPE_ORDER[a.scope] - SCOPE_ORDER[b.scope]);

  const effective: VisualSpecContent = {
    palette: "",
    materials: "",
    lighting: "",
    composition: "",
    exceptions: "",
    referenceAssetIds: [],
  };
  const fieldSources: VisualSpecFieldSources = {
    palette: null,
    materials: null,
    lighting: null,
    composition: null,
  };

  for (const layer of applicable) {
    for (const key of ["palette", "materials", "lighting", "composition"] as const) {
      if (layer.content[key].trim()) {
        effective[key] = layer.content[key];
        fieldSources[key] = layer.scope;
      }
    }
    if (layer.content.exceptions.trim()) {
      effective.exceptions += `${effective.exceptions ? "\n" : ""}${layer.scope}: ${layer.content.exceptions}`;
    }
    for (const refId of layer.content.referenceAssetIds) {
      if (!effective.referenceAssetIds.includes(refId)) {
        effective.referenceAssetIds.push(refId);
      }
    }
  }

  const references = effective.referenceAssetIds.map((assetId) => {
    const asset = ws.assets.find((item) => item.id === assetId);
    const mediaPath = asset?.mediaPath ?? null;
    const absPath = mediaPath ? resolveConfinedMediaPath(ws.dirPath, mediaPath) : null;
    let fileSha256: string | null = null;
    try {
      if (absPath && existsSync(absPath)) {
        fileSha256 = sha256FileSyncChunked(absPath);
      }
    } catch {
      fileSha256 = null;
    }
    return {
      assetId,
      name: asset?.name ?? "",
      mediaPath,
      mediaSha256: asset?.mediaSha256 ?? null,
      fileSha256,
    };
  });

  const layers = applicable.map((layer) => ({
    scope: layer.scope,
    scopeId: layer.scopeId,
    revision: layer.revision,
    contentSha256: layer.contentSha256,
    frozen: layer.frozen,
  }));

  const digest = createHash("sha256")
    .update(
      JSON.stringify({
        layers,
        effective,
        references: references.map(({ assetId, mediaPath, mediaSha256, fileSha256 }) => ({
          assetId,
          mediaPath,
          mediaSha256,
          fileSha256,
        })),
      }),
    )
    .digest("hex");

  return {
    projectId: ws.project.id,
    shotId: shot.id,
    sceneId: shot.sceneId,
    layers,
    effective,
    fieldSources,
    references,
    digest,
    hasFrozenLayer: layers.some((layer) => layer.frozen),
  };
}

/**
 * Shared digest accessor for generation plans and visual review consumers so both reference
 * the exact same effective visual spec digest for a given workspace & shot.
 */
export function getEffectiveVisualSpecDigest(
  ws: ProjectWorkspace,
  shotId: string,
  options?: ResolveVisualSpecOptions,
): string {
  return resolveEffectiveVisualSpec(ws, shotId, options).digest;
}

export function formatVisualSpecPromptBlock(spec: EffectiveVisualSpec): string {
  if (!spec.layers.length) return "";
  const labels: Record<VisualSpecScope, string> = {
    project: "作品",
    scene: "场次",
    shot: "镜头",
  };
  const versionSummary = spec.layers
    .map((layer) => `${labels[layer.scope]}v${layer.revision}${layer.frozen ? "(冻结)" : ""}`)
    .join(" > ");
  const fields: Array<[string, string]> = [
    ["色彩", spec.effective.palette],
    ["材质与线条", spec.effective.materials],
    ["光线与色温", spec.effective.lighting],
    ["构图与机位", spec.effective.composition],
    ["例外说明", spec.effective.exceptions],
  ];
  const refs = spec.references
    .map((ref) => `${ref.name || ref.assetId} (${ref.assetId})`)
    .join("、");
  return [
    `[视觉规范 ${spec.digest.slice(0, 12)}]`,
    `生效层级：${versionSummary}`,
    ...(refs ? [`参考样张：${refs}`] : []),
    ...fields.filter(([, val]) => val.trim()).map(([label, val]) => `${label}：${val}`),
  ].join("\n");
}

export function formatVisualSpecNotice(spec: EffectiveVisualSpec): string | null {
  if (!spec.layers.length) return null;
  const labels: Record<VisualSpecScope, string> = {
    project: "作品",
    scene: "场次",
    shot: "镜头",
  };
  const versionSummary = spec.layers
    .map((layer) => `${labels[layer.scope]}v${layer.revision}${layer.frozen ? "·已冻结" : ""}`)
    .join("/");
  return `生效视觉规范（${versionSummary}，摘要 ${spec.digest.slice(0, 12)}）已纳入计划签名；规范更新不会自动作废已有素材。`;
}
