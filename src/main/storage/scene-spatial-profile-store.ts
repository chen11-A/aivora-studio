import { isSpatialEvidenceKind, type SpatialEvidenceKind } from "../../shared/spatial-evidence";
import {
  normalizeSceneSpatialProfileInput,
  reviewSceneSpatialContinuity,
  type DoorAxisEntry,
  type IntentionalAxisCrossing,
  type SaveSceneSpatialProfileInput,
  type SceneOccluderEntry,
  type ScenePrimaryAxis,
  type SceneSpatialProfile,
  type SceneSpatialReviewReport,
} from "../../shared/spatial-scene-profile";
import type { ProjectStore } from "./project-store";
import { listShotRelations } from "./shot-relation-store";

type SceneSpatialProfileRow = {
  scene_id: string;
  project_id: string;
  door_axis_json: string;
  occluders_json: string;
  primary_axis_json: string;
  intentional_axis_crossings_json: string;
  evidence_kind: string;
  evidence_note: string;
  version: number;
  updated_at: string;
};

function parseJsonSafe<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function rowToProfile(row: SceneSpatialProfileRow): SceneSpatialProfile {
  const evidenceKind: SpatialEvidenceKind = isSpatialEvidenceKind(row.evidence_kind)
    ? row.evidence_kind
    : "unknown";
  const parsedAxis = parseJsonSafe<Partial<ScenePrimaryAxis>>(row.primary_axis_json, {});
  return {
    sceneId: row.scene_id,
    projectId: row.project_id,
    doors: parseJsonSafe<DoorAxisEntry[]>(row.door_axis_json, []),
    occluders: parseJsonSafe<SceneOccluderEntry[]>(row.occluders_json, []),
    primaryAxis: {
      label: parsedAxis.label ?? "",
      leftAnchor: parsedAxis.leftAnchor ?? "",
      rightAnchor: parsedAxis.rightAnchor ?? "",
      cameraSide: parsedAxis.cameraSide ?? "unknown",
      notes: parsedAxis.notes ?? "",
    },
    intentionalAxisCrossings: parseJsonSafe<IntentionalAxisCrossing[]>(
      row.intentional_axis_crossings_json,
      [],
    ),
    evidenceKind,
    evidenceNote: row.evidence_note ?? "",
    version: Number(row.version) || 1,
    updatedAt: row.updated_at,
  };
}

export function getSceneSpatialProfile(
  projects: ProjectStore,
  projectId: string,
  sceneId: string,
): SceneSpatialProfile | null {
  return projects.withProjectDb(projectId, (db) => {
    const row = db.get<SceneSpatialProfileRow>(
      `SELECT scene_id, project_id, door_axis_json, occluders_json, primary_axis_json,
              intentional_axis_crossings_json, evidence_kind, evidence_note, version, updated_at
       FROM scene_spatial_profiles
       WHERE project_id = ? AND scene_id = ?`,
      projectId,
      sceneId,
    );
    return row ? rowToProfile(row) : null;
  });
}

export function listSceneSpatialProfiles(
  projects: ProjectStore,
  projectId: string,
): SceneSpatialProfile[] {
  return projects.withProjectDb(projectId, (db) => {
    const rows = db.all<SceneSpatialProfileRow>(
      `SELECT scene_id, project_id, door_axis_json, occluders_json, primary_axis_json,
              intentional_axis_crossings_json, evidence_kind, evidence_note, version, updated_at
       FROM scene_spatial_profiles
       WHERE project_id = ?
       ORDER BY updated_at DESC`,
      projectId,
    );
    return rows.map(rowToProfile);
  });
}

export function saveSceneSpatialProfile(
  projects: ProjectStore,
  rawInput: SaveSceneSpatialProfileInput,
): SceneSpatialProfile {
  const input = normalizeSceneSpatialProfileInput(rawInput);
  const now = new Date().toISOString();
  return projects.withProjectDb(input.projectId, (db) =>
    db.transaction(() => {
      const existing = db.get<{ version: number }>(
        `SELECT version FROM scene_spatial_profiles WHERE project_id = ? AND scene_id = ?`,
        input.projectId,
        input.sceneId,
      );
      const nextVersion = existing ? Number(existing.version) + 1 : 1;
      db.run(
        `INSERT OR REPLACE INTO scene_spatial_profiles (
          scene_id, project_id, door_axis_json, occluders_json, primary_axis_json,
          intentional_axis_crossings_json, evidence_kind, evidence_note, version, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        input.sceneId,
        input.projectId,
        JSON.stringify(input.doors),
        JSON.stringify(input.occluders),
        JSON.stringify(input.primaryAxis),
        JSON.stringify(input.intentionalAxisCrossings),
        input.evidenceKind,
        input.evidenceNote,
        nextVersion,
        now,
      );
      const saved = db.get<SceneSpatialProfileRow>(
        `SELECT scene_id, project_id, door_axis_json, occluders_json, primary_axis_json,
                intentional_axis_crossings_json, evidence_kind, evidence_note, version, updated_at
         FROM scene_spatial_profiles
         WHERE project_id = ? AND scene_id = ?`,
        input.projectId,
        input.sceneId,
      );
      if (!saved) throw new Error("保存场景空间档案失败。");
      return rowToProfile(saved);
    }),
  );
}

export function reviewSceneSpatialProfile(
  projects: ProjectStore,
  input: { projectId: string; sceneId: string },
): SceneSpatialReviewReport {
  const ws = projects.openProject(input.projectId);
  const scene = ws.scenes.find((s) => s.id === input.sceneId);
  const profile = getSceneSpatialProfile(projects, input.projectId, input.sceneId);
  const relations = listShotRelations(projects, { projectId: input.projectId });
  return reviewSceneSpatialContinuity({
    profile,
    sceneId: input.sceneId,
    sceneTitle: scene?.title,
    shots: ws.shots,
    relations,
  });
}
