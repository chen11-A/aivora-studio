import { createHash } from "node:crypto";
import { z } from "zod";
import { VisualSpecLayerSchema, type VisualSpecVersion } from "../../shared/types/visual-spec";
import type { SqliteDriver } from "./sqlite-driver";
import { indexVisualLayers } from "./visual-spec-inheritance";

type Pin = {
  scope_type: "shot" | "scene"; scope_id: string; revision: number;
  layers_json: string; layers_hash: string;
  basis: "freeze" | "upgrade";
};

const parentSchema = z.array(VisualSpecLayerSchema).max(2);
function hash(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

export function attachVisualPins(
  db: SqliteDriver, projectId: string, latest: VisualSpecVersion[],
): VisualSpecVersion[] {
  const targets = latest.filter(row => row.frozen && row.scope !== "project");
  if (!targets.length) return latest;
  const available = db.get("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'visual_spec_pins'");
  const pins = available ? targets.length <= 2
    ? targets.flatMap(row => db.all<Pin>(
      "SELECT * FROM visual_spec_pins WHERE project_id=? AND scope_type=? AND scope_id=? AND revision=?",
      projectId, row.scope, row.scopeId, row.revision))
    : db.all<Pin>("SELECT * FROM visual_spec_pins WHERE project_id = ?", projectId)
    : [];
  const byKey = new Map(pins.map(pin => [pin.scope_type + "/" + pin.scope_id, pin]));
  for (const row of targets) {
    const pin = byKey.get(row.scope + "/" + row.scopeId);
    if (!pin || row.revision !== pin.revision) {
      row.pinBasis = "unknown";
      continue;
    }
    if (pin.layers_hash !== hash(pin.layers_json)) throw new Error("冻结的上级视觉规范摘要校验失败，请从备份恢复。");
    const parents = parentSchema.parse(JSON.parse(pin.layers_json));
    if (parents.some((p, i) => p.scope === "shot" || (p.scope === "scene" && row.scope !== "shot") ||
        (i > 0 && (p.scope !== "scene" || parents[0]?.scope !== "project")))) {
      throw new Error("冻结的视觉规范层级无效，请从备份恢复。");
    }
    // Restored archives receive a new project ID. Never look up a parent in the original project.
    row.frozenParents = parents.map(p => ({
      ...p, projectId, scopeId: p.scope === "project" ? projectId : p.scopeId,
    }));
    row.pinBasis = pin.basis;
  }
  return latest;
}

/** Called inside the same transaction as the freeze, before the scope can be observed frozen. */
export function pinVisualParents(
  db: SqliteDriver, target: VisualSpecVersion, latest: readonly VisualSpecVersion[], atUpgrade = false,
) {
  if (!target.frozen || target.scope === "project") return target;
  const sceneId = target.scope === "shot"
    ? db.get<{ scene_id: string }>(
      "SELECT s.scene_id FROM shots s JOIN episodes e ON e.id=s.episode_id WHERE s.id=? AND e.project_id=?",
      target.scopeId, target.projectId,
    )?.scene_id
    : undefined;
  if (target.scope === "shot" && !sceneId) {
    if (atUpgrade) return target; // Deleted shot. Retain the old row without inventing ancestry.
    throw new Error("镜头所属场次已变化，请重新读取。");
  }
  const { layers, pinBasis } = indexVisualLayers(latest, target.projectId).chain(sceneId);
  const basis = atUpgrade || (pinBasis && pinBasis !== "freeze") ? "upgrade" : "freeze";
  const parents = parentSchema.parse(layers);
  const json = JSON.stringify(parents);
  db.run(
    `INSERT INTO visual_spec_pins(project_id,scope_type,scope_id,revision,layers_json,layers_hash,basis)
     VALUES(?,?,?,?,?,?,?)`,
    target.projectId, target.scope, target.scopeId, target.revision, json, hash(json), basis,
  );
  target.frozenParents = parents;
  target.pinBasis = basis;
  return target;
}
