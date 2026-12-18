import { existsSync, readdirSync, statSync, unlinkSync } from "node:fs";
import path from "node:path";
import type { Scene, Shot, Take } from "../../shared/types/domain";
import type { SqliteDriver } from "./sqlite-driver";

export type PersistedDirectorUndoSnapshot = {
  projectId: string;
  episodeId: string;
  createdAssetIds: string[];
  scenes: Scene[];
  shots: (Shot & { shotSpecJson?: string | null; approvalStatus?: string })[];
  takes: Take[];
};

export function saveDirectorUndoSnapshot(
  db: SqliteDriver,
  undoToken: string,
  snapshot: PersistedDirectorUndoSnapshot,
): void {
  const now = new Date().toISOString();
  // The workspace Shot intentionally omits these two production-only columns.
  const production = new Map(db.all<{ id: string; shotSpecJson: string | null; approvalStatus: string }>(
    `SELECT id, shot_spec_json AS shotSpecJson, approval_status AS approvalStatus
     FROM shots WHERE episode_id = ?`,
    snapshot.episodeId,
  ).map((row) => [row.id, row]));
  const shots = snapshot.shots.map((shot) => ({ ...shot, ...production.get(shot.id) }));
  db.run(
    `INSERT INTO director_undo_snapshots (episode_id, project_id, undo_token, snapshot_json, created_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(episode_id) DO UPDATE SET
       undo_token = excluded.undo_token,
       snapshot_json = excluded.snapshot_json,
       created_at = excluded.created_at`,
    snapshot.episodeId,
    snapshot.projectId,
    undoToken,
    JSON.stringify({ ...snapshot, shots }),
    now,
  );
}

export function getLatestDirectorUndoToken(db: SqliteDriver, episodeId: string): string | null {
  const row = db.get<{ undo_token: string }>(
    `SELECT undo_token FROM director_undo_snapshots WHERE episode_id = ?`,
    episodeId,
  );
  return row ? String(row.undo_token) : null;
}

export function loadDirectorUndoSnapshot(
  db: SqliteDriver,
  undoToken: string,
): PersistedDirectorUndoSnapshot | null {
  const row = db.get<{ snapshot_json: string }>(
    `SELECT snapshot_json FROM director_undo_snapshots WHERE undo_token = ?`,
    undoToken,
  );
  if (!row) return null;
  try {
    return JSON.parse(String(row.snapshot_json)) as PersistedDirectorUndoSnapshot;
  } catch {
    return null;
  }
}

export function deleteDirectorUndoSnapshot(db: SqliteDriver, undoToken: string): void {
  db.run(`DELETE FROM director_undo_snapshots WHERE undo_token = ?`, undoToken);
}

function normalizeRelAssetPath(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim().replaceAll("\\", "/").replace(/^\/+/, "");
  return trimmed.startsWith("assets/") ? trimmed : null;
}

// The old shot may no longer be in the live timeline. Its standalone media must
// survive both manual cleanup and a rollback of another operation until undo expires.
export function directorUndoMediaPaths(snapshot: PersistedDirectorUndoSnapshot): string[] {
  const paths = (snapshot.takes ?? []).map((take) => take.mediaPath);
  for (const shot of snapshot.shots ?? []) {
    if (shot.endFrameMediaPath) paths.push(shot.endFrameMediaPath);
    if (shot.referenceVideoPath) paths.push(shot.referenceVideoPath);
    if (shot.preservedNativeAudio?.mediaPath) paths.push(shot.preservedNativeAudio.mediaPath);
    if (shot.spatialBlocking?.bakedRefVideoPath) paths.push(shot.spatialBlocking.bakedRefVideoPath);
    if (shot.spatialBlocking?.bakedFirstFramePath) paths.push(shot.spatialBlocking.bakedFirstFramePath);
    if (shot.spatialBlocking?.bakedLastFramePath) paths.push(shot.spatialBlocking.bakedLastFramePath);
  }
  return paths;
}

/**
 * Safely deletes ONLY files under `<projectDir>/assets/` that are not referenced by:
 * - project cover
 * - any asset's active media_path or candidate_paths_json or spatial_world_json
 * - ANY historical take in `takes`
 * - any persisted director undo snapshot
 */
export function cleanUnreferencedAssetsInProject(
  projectDir: string,
  db: SqliteDriver,
): { removedFiles: number; freedBytes: number } {
  const assetsDir = path.join(projectDir, "assets");
  if (!existsSync(assetsDir)) {
    return { removedFiles: 0, freedBytes: 0 };
  }

  const referenced = new Set<string>();
  const addRef = (rel: string | null | undefined) => {
    const norm = normalizeRelAssetPath(rel);
    if (norm) referenced.add(norm);
  };

  for (const row of db.all<{ cover_asset_path: string | null }>(
    `SELECT cover_asset_path FROM projects`,
  )) {
    addRef(row.cover_asset_path);
  }

  const assetCols = new Set(
    db.all<{ name: string }>(`PRAGMA table_info(assets)`).map((c) => c.name),
  );
  const selWorld = assetCols.has("spatial_world_json")
    ? "spatial_world_json"
    : "NULL AS spatial_world_json";
  for (const row of db.all<{
    media_path: string | null;
    candidate_paths_json: string | null;
    spatial_world_json: string | null;
  }>(`SELECT media_path, candidate_paths_json, ${selWorld} FROM assets`)) {
    addRef(row.media_path);
    try {
      const candidates = JSON.parse(String(row.candidate_paths_json ?? "[]")) as unknown[];
      for (const c of candidates) {
        if (typeof c === "string") addRef(c);
      }
    } catch {
      // Ignore malformed JSON
    }
    if (row.spatial_world_json) {
      try {
        const parsed = JSON.parse(String(row.spatial_world_json)) as { worldAssetPath?: unknown };
        if (typeof parsed.worldAssetPath === "string") addRef(parsed.worldAssetPath);
      } catch {
        // Ignore malformed spatial_world_json
      }
    }
  }

  for (const row of db.all<{ media_path: string }>(`SELECT media_path FROM takes`)) {
    addRef(row.media_path);
  }

  const shotCols = new Set(
    db.all<{ name: string }>(`PRAGMA table_info(shots)`).map((c) => c.name),
  );
  if (
    shotCols.has("end_frame_media_path") ||
    shotCols.has("reference_video_path") ||
    shotCols.has("preserved_native_audio_json") ||
    shotCols.has("spatial_blocking_json")
  ) {
    const selEnd = shotCols.has("end_frame_media_path") ? "end_frame_media_path" : "NULL AS end_frame_media_path";
    const selRef = shotCols.has("reference_video_path") ? "reference_video_path" : "NULL AS reference_video_path";
    const selPna = shotCols.has("preserved_native_audio_json")
      ? "preserved_native_audio_json"
      : "NULL AS preserved_native_audio_json";
    const selSb = shotCols.has("spatial_blocking_json")
      ? "spatial_blocking_json"
      : "NULL AS spatial_blocking_json";
    for (const row of db.all<{
      end_frame_media_path: string | null;
      reference_video_path: string | null;
      preserved_native_audio_json: string | null;
      spatial_blocking_json: string | null;
    }>(`SELECT ${selEnd}, ${selRef}, ${selPna}, ${selSb} FROM shots`)) {
      addRef(row.end_frame_media_path);
      addRef(row.reference_video_path);
      if (row.preserved_native_audio_json) {
        try {
          const parsed = JSON.parse(String(row.preserved_native_audio_json)) as { mediaPath?: unknown };
          if (typeof parsed.mediaPath === "string") addRef(parsed.mediaPath);
        } catch {
          // Ignore malformed preserved_native_audio_json
        }
      }
      if (row.spatial_blocking_json) {
        try {
          const parsed = JSON.parse(String(row.spatial_blocking_json)) as {
            bakedRefVideoPath?: unknown;
            bakedFirstFramePath?: unknown;
            bakedLastFramePath?: unknown;
          };
          if (typeof parsed.bakedRefVideoPath === "string") addRef(parsed.bakedRefVideoPath);
          if (typeof parsed.bakedFirstFramePath === "string") addRef(parsed.bakedFirstFramePath);
          if (typeof parsed.bakedLastFramePath === "string") addRef(parsed.bakedLastFramePath);
        } catch {
          // Ignore malformed spatial_blocking_json
        }
      }
    }
  }

  for (const row of db.all<{ snapshot_json: string }>(
    `SELECT snapshot_json FROM director_undo_snapshots`,
  )) {
    try {
      const snap = JSON.parse(String(row.snapshot_json)) as PersistedDirectorUndoSnapshot;
      for (const mediaPath of directorUndoMediaPaths(snap)) addRef(mediaPath);
    } catch {
      // Ignore malformed snapshot
    }
  }

  const hasArchived = db.get<{ name: string }>(
    `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'archived_takes'`,
  );
  if (hasArchived) {
    for (const row of db.all<{ media_path: string }>(`SELECT media_path FROM archived_takes`)) {
      addRef(row.media_path);
    }
  }

  let removedFiles = 0;
  let freedBytes = 0;

  for (const entry of readdirSync(assetsDir)) {
    const abs = path.join(assetsDir, entry);
    let st;
    try {
      st = statSync(abs);
    } catch {
      continue;
    }
    if (!st.isFile()) continue;
    const rel = `assets/${entry}`;
    if (referenced.has(rel)) continue;
    try {
      unlinkSync(abs);
      removedFiles += 1;
      freedBytes += st.size;
    } catch {
      // Ignore locked files
    }
  }

  // Also reclaim rebuildable render/preview caches (safe to regenerate on demand)
  const cacheSubdirs = [
    path.join(projectDir, ".cache", "segments"),
    path.join(projectDir, ".cache", "seam-previews"),
    path.join(projectDir, ".cache", "waveforms"),
    path.join(projectDir, "exports", ".seam-previews"),
  ];
  for (const cacheDir of cacheSubdirs) {
    if (!existsSync(cacheDir)) continue;
    for (const entry of readdirSync(cacheDir)) {
      if (entry.startsWith(".")) continue;
      const abs = path.join(cacheDir, entry);
      let st;
      try {
        st = statSync(abs);
      } catch {
        continue;
      }
      if (!st.isFile()) continue;
      try {
        unlinkSync(abs);
        removedFiles += 1;
        freedBytes += st.size;
      } catch {
        // Ignore locked files
      }
    }
  }

  return { removedFiles, freedBytes };
}
