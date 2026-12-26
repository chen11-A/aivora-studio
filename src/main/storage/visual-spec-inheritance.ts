import type {
  EffectiveVisualSpec, VisualSpecContent, VisualSpecFieldSources, VisualSpecLayer,
  VisualSpecScope, VisualSpecVersion,
} from "../../shared/types/visual-spec";

export const visualKeys = [
  "palette", "materials", "lighting", "composition", "exceptions", "referenceAssetIds",
] as const;

/** Attribute a continuing value to its first version, even when another field changes. */
export function latestWithFieldRevisions(rows: readonly VisualSpecVersion[]) {
  const latest = new Map<string, VisualSpecVersion>();
  for (const row of rows) {
    const key = JSON.stringify([row.scope, row.scopeId]);
    const previous = latest.get(key);
    const fieldRevisions = Object.fromEntries(visualKeys.map(field => [
      field,
      previous && previous.revision + 1 === row.revision &&
        JSON.stringify(row.content[field]) === JSON.stringify(previous.content[field])
        ? previous.fieldRevisions?.[field] ?? previous.revision
        : row.revision,
    ]));
    latest.set(key, { ...row, fieldRevisions });
  }
  return [...latest.values()];
}

export function indexVisualLayers(latest: readonly VisualSpecVersion[], projectId: string) {
  const byScope = new Map(latest.filter(v => v.projectId === projectId).map(v => [v.scope + "/" + v.scopeId, v]));
  const get = (scope: VisualSpecScope, id: string) => byScope.get(scope + "/" + id);
  function chain(sceneId?: string, shotId?: string) {
    let layers: VisualSpecLayer[] = [];
    let pinBasis: VisualSpecVersion["pinBasis"];
    const add = (layer?: VisualSpecVersion) => {
      if (!layer) return;
      if (layer.frozen && layer.scope !== "project") {
        pinBasis = layer.pinBasis ?? "unknown";
        if (layer.frozenParents) layers = [...layer.frozenParents];
      }
      layers.push(layer);
    };
    add(get("project", projectId));
    if (sceneId) add(get("scene", sceneId));
    if (shotId) add(get("shot", shotId));
    return { layers, pinBasis };
  }
  return { get, chain };
}

export function mergeVisualLayers(layers: readonly VisualSpecLayer[]) {
  const effective: VisualSpecContent = {
    palette: "", materials: "", lighting: "", composition: "", exceptions: "", referenceAssetIds: [],
  };
  const fieldSources: VisualSpecFieldSources = { palette: null, materials: null, lighting: null, composition: null };
  const origins: NonNullable<EffectiveVisualSpec["origins"]> = [];
  for (const layer of layers) {
    for (const field of visualKeys) {
      if (field === "referenceAssetIds") {
        const additions = [...new Set(layer.content[field])].filter(id => !effective.referenceAssetIds.includes(id));
        if (!additions.length) continue;
        effective.referenceAssetIds.push(...additions);
      } else if (field === "exceptions") {
        if (!layer.content.exceptions.trim()) continue;
        effective.exceptions += (effective.exceptions ? "\n" : "") + layer.scope + ": " + layer.content.exceptions;
      } else {
        if (!layer.content[field].trim()) continue;
        effective[field] = layer.content[field];
        fieldSources[field] = layer.scope;
        const previous = origins.findIndex(origin => origin.field === field);
        if (previous >= 0) origins.splice(previous, 1);
      }
      origins.push({
        field, scope: layer.scope, scopeId: layer.scopeId,
        revision: layer.fieldRevisions?.[field] ?? layer.revision,
      });
    }
  }
  return { effective, fieldSources, origins };
}
