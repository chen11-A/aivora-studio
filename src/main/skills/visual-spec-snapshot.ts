import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import type { ProjectWorkspace } from "../../shared/types/domain";
import type {
  EffectiveVisualSpec,
  VisualSpecScope,
  VisualSpecVersion,
} from "../../shared/types/visual-spec";
import { resolveConfinedMediaPath } from "../media/media-protocol";
import { sha256FileSyncChunked } from "../storage/cas-file";
import type { ProjectStore } from "../storage/project-store";
import { openSqlite, type SqliteDriver } from "../storage/sqlite-driver";
import { indexVisualLayers, mergeVisualLayers } from "../storage/visual-spec-inheritance";
import { loadLatestVisualSpecs } from "../storage/visual-spec-store";

export type ResolveVisualSpecOptions = {
  db?: SqliteDriver;
  projects?: ProjectStore;
  specs?: ReadonlyArray<VisualSpecVersion>;
};

function readProjectLatestSpecs(
  ws: ProjectWorkspace,
  target: { sceneId: string; shotId: string },
  options?: ResolveVisualSpecOptions,
): ReadonlyArray<VisualSpecVersion> {
  if (options?.specs) return options.specs;
  if (options?.db) return loadLatestVisualSpecs(options.db, ws.project.id, target);
  if (options?.projects) {
    return options.projects.withProjectDb(ws.project.id, (db) =>
      loadLatestVisualSpecs(db, ws.project.id, target),
    );
  }
  const dbPath = path.join(ws.dirPath, "project.db");
  if (!ws.dirPath || !existsSync(dbPath)) return [];
  const db = openSqlite(dbPath, { readOnly: true });
  try {
    return loadLatestVisualSpecs(db, ws.project.id, target);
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
  const latest = readProjectLatestSpecs(ws, { sceneId: shot.sceneId, shotId }, options);
  const { layers: applicable, pinBasis } = indexVisualLayers(latest, ws.project.id).chain(shot.sceneId, shot.id);
  const { effective, fieldSources, origins } = mergeVisualLayers(applicable);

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
        origins,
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
    fieldSources, origins, pinBasis,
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
  // Reference files and asset names stay local. The upload slots are determined by
  // the separate, permission-checked media plan.
  const fields = {
    palette: "色彩", materials: "材质与线条", lighting: "光线与色温",
    composition: "构图与机位", exceptions: "例外说明", referenceAssetIds: "本地参考",
  };
  const content = Object.entries(fields).flatMap(([key, label]) => {
    if (key === "referenceAssetIds") return [];
    const value = spec.effective[key as keyof Omit<typeof spec.effective, "referenceAssetIds">];
    if (!value.trim()) return [];
    const sources = (spec.origins ?? []).filter(item => item.field === key)
      .map(item => labels[item.scope] + "v" + item.revision).join("、");
    return [label + (sources ? "（" + sources + "）" : "") + "：" + value];
  });
  return ["[视觉规范 " + spec.digest.slice(0, 12) + "]", ...content].join("\n");
}

export function visualReviewSpec(ws: ProjectWorkspace, shotId: string, projects: ProjectStore) {
  const spec = resolveEffectiveVisualSpec(ws, shotId, typeof projects.withProjectDb === "function" ? { projects } : {});
  if (!spec.origins?.length) return { promptSuffix: "", digestSuffix: "", label: "" };
  return {
    promptSuffix: "\n" + formatVisualSpecPromptBlock(spec),
    digestSuffix: ":" + spec.digest, label: "视觉规范 " + spec.digest.slice(0, 12),
  };
}

export function formatVisualSpecNotice(spec: EffectiveVisualSpec): string | null {
  if (!spec.layers.length) return null;
  const labels: Record<VisualSpecScope, string> = {
    project: "作品",
    scene: "场次",
    shot: "镜头",
  };
  const versionSummary = [...new Set((spec.origins ?? []).map(origin =>
    labels[origin.scope] + "v" + origin.revision))].join("/") + (spec.hasFrozenLayer ? "·含冻结层" : "");
  return `生效视觉规范（${versionSummary}，摘要 ${spec.digest.slice(0, 12)}）已纳入计划签名。规范样张仅供本地核对，实际传图以输入槽为准。${spec.pinBasis && spec.pinBasis !== "freeze" ? "旧冻结记录缺少原始上级依据，须人工复核。" : ""}`;
}
