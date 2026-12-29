import { shotRelationBasis } from "../../shared/shot-relations";
import { createHash } from "node:crypto";
import { alignmentBasis, PageAlignmentSchema, readPageAlignments, sameCalibrationSlot } from "../../shared/spatial-calibration";
import { observedCalibrationIssue } from "../../shared/contact-observation";
import { resolveShotTrimWindow } from "../../shared/media-selection";
import { resolveConfinedMediaPath } from "../media/media-protocol";
import { sha256FileSyncChunked } from "./cas-file";
import { readShotByIdFromDb } from "./project-reader";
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
  const parsedAxis = parseJsonSafe<Partial<ScenePrimaryAxis> & { pageAlignments?: unknown }>(row.primary_axis_json, {});
  return {
    sceneId: row.scene_id,
    pageAlignments: readPageAlignments(parsedAxis.pageAlignments),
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
  const alignment = rawInput.pageAlignment === undefined ? null : PageAlignmentSchema.parse(rawInput.pageAlignment);
  const source = alignment ? projects.openProject(input.projectId) : null;
  return projects.withProjectDb(input.projectId, (db) =>
    db.transaction(() => {
      if (!db.get(`SELECT s.id FROM scenes s JOIN episodes e ON s.episode_id=e.id WHERE s.id=? AND e.project_id=?`,
        input.sceneId, input.projectId)) throw new Error("场景已变化，请重新打开。");
      const existing = db.get<SceneSpatialProfileRow>(
        `SELECT * FROM scene_spatial_profiles WHERE project_id = ? AND scene_id = ?`,
        input.projectId,
        input.sceneId,
      );
      const nextVersion = existing ? Number(existing.version) + 1 : 1;
      if (rawInput.expectedVersion !== undefined && rawInput.expectedVersion !== nextVersion - 1) {
        throw new Error("空间档案版本已变化，请重新打开后核对。");
      }
      const previous = existing ? rowToProfile(existing) : null;
      if (!alignment && input.intentionalAxisCrossings.length) {
        const sceneIds = db.all<{ id: string }>("SELECT id FROM shots WHERE scene_id=? ORDER BY order_index", input.sceneId);
        for (const mark of input.intentionalAxisCrossings) {
          const index = sceneIds.findIndex(s => s.id === mark.shotId);
          if (index < 0) throw new Error("有意越轴引用的镜头已离开本场，请重新指定。");
          const prev = index > 0 ? readShotByIdFromDb(db, sceneIds[index - 1]!.id) : null;
          const basis = shotRelationBasis([prev, readShotByIdFromDb(db, mark.shotId)]);
          const old = previous?.intentionalAxisCrossings.find(c => c.shotId === mark.shotId);
          if (old && mark.reviewBasis && mark.reviewBasis !== basis) {
            throw new Error("有意越轴所依据的镜头已变化，请撤除或重新勾选并核对理由。");
          }
          mark.reviewBasis = basis;
        }
      }
      const pageAlignments = previous?.pageAlignments ?? [];
      if (alignment) {
        const take = db.get<{ media_path: string; media_sha256: string }>(
          "SELECT media_path,media_sha256 FROM takes WHERE id=? AND shot_id=? AND kind='video' AND rejected=0",
          alignment.takeId, alignment.shotId,
        );
        const shot = readShotByIdFromDb(db, alignment.shotId);
        if (!source || !shot || shot.sceneId !== input.sceneId || !take || take.media_sha256 !== alignment.mediaSha256 ||
          createHash("sha256").update(alignmentBasis(shot, source)).digest("hex") !== alignment.basis) {
          throw new Error("镜头、机位或对照片已变，请重新标记。");
        }
        const trim = resolveShotTrimWindow(shot);
        const file = resolveConfinedMediaPath(source.dirPath, take.media_path);
        if (alignment.previewSec > shot.durationSec || alignment.sourceSec < trim.trimInSec ||
          alignment.sourceSec >= trim.trimOutSec || !file || sha256FileSyncChunked(file) !== take.media_sha256) {
          throw new Error("超出裁窗或底片内容已变，不能保存标定。");
        }
        const issue = observedCalibrationIssue(source,shot,alignment);
        if (issue) throw Error(issue);
        const oldIndex = pageAlignments.findIndex(item => sameCalibrationSlot(item,alignment));
        if (oldIndex >= 0) pageAlignments.splice(oldIndex, 1);
        pageAlignments.push(alignment);
      }
      const fields = alignment ? (previous ?? normalizeSceneSpatialProfileInput({
        projectId: input.projectId, sceneId: input.sceneId,
      })) : input;
      db.run(
        `INSERT OR REPLACE INTO scene_spatial_profiles (
          scene_id, project_id, door_axis_json, occluders_json, primary_axis_json,
          intentional_axis_crossings_json, evidence_kind, evidence_note, version, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        input.sceneId,
        input.projectId,
        JSON.stringify(fields.doors),
        JSON.stringify(fields.occluders),
        JSON.stringify({ ...fields.primaryAxis, pageAlignments }),
        JSON.stringify(fields.intentionalAxisCrossings),
        fields.evidenceKind,
        fields.evidenceNote,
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
