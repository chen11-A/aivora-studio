import { createHash } from "node:crypto";
import type { ProjectStore } from "./project-store";
import type { SqlParam, SqliteDriver } from "./sqlite-driver";

type Row = Record<string, SqlParam>;
type Snapshot = { episode: Row; shots: Row[]; takes: Row[] };

function snapshot(db: SqliteDriver, episodeId: string): Snapshot {
  const episode = db.get<Row>("SELECT * FROM episodes WHERE id = ?", episodeId);
  if (!episode) {
    throw new Error("找不到分集，无法记录接缝撤销。");
  }
  return {
    episode,
    shots: db.all<Row>("SELECT * FROM shots WHERE episode_id = ? ORDER BY id", episodeId),
    takes: db.all<Row>(
      "SELECT t.* FROM takes t JOIN shots s ON s.id = t.shot_id WHERE s.episode_id = ? ORDER BY t.id",
      episodeId,
    ),
  };
}

const digest = (value: Snapshot) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");

export function snapshotSeamEpisode(
  projects: ProjectStore,
  projectId: string,
  episodeId: string,
): string {
  return projects.withProjectDb(projectId, (db) => JSON.stringify(snapshot(db, episodeId)));
}

export function recordSeamAdoption(
  projects: ProjectStore,
  input: { projectId: string; episodeId: string; candidateId: string; before: string },
): void {
  projects.withProjectDb(input.projectId, (db) => {
    const current = snapshot(db, input.episodeId);
    db.run(
      `INSERT OR REPLACE INTO seam_adoption_undo (candidate_id, project_id, episode_id, before_json, after_digest, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      input.candidateId,
      input.projectId,
      input.episodeId,
      input.before,
      digest(current),
      new Date().toISOString(),
    );
  });
}

export function undoSeamAdoption(
  projects: ProjectStore,
  input: { projectId: string; episodeId: string; candidateId: string },
) {
  projects.withProjectDb(input.projectId, (db) =>
    db.transaction(() => {
      const entry = db.get<{ before_json: string; after_digest: string }>(
        `SELECT before_json, after_digest FROM seam_adoption_undo
         WHERE candidate_id = ? AND project_id = ? AND episode_id = ?`,
        input.candidateId,
        input.projectId,
        input.episodeId,
      );
      if (!entry) {
        throw new Error("没有可安全恢复的接缝采用记录。");
      }
      const current = snapshot(db, input.episodeId);
      if (digest(current) !== entry.after_digest) {
        throw new Error("采用后分集或素材已修改，撤销会覆盖新工作；请先人工核对。");
      }
      const before = JSON.parse(entry.before_json) as Snapshot;
      const columns = new Set(
        db.all<{ name: string }>("PRAGMA table_info(shots)").map((row) => row.name),
      );
      const expectedIds = new Set(before.shots.map((row) => String(row.id)));
      if (current.shots.some((row) => !expectedIds.has(String(row.id)))) {
        throw new Error("插入镜头的撤销尚需单独核对，未更改工程。");
      }
      for (const row of before.shots) {
        const keys = Object.keys(row).filter(
          (key) => key !== "id" && columns.has(key) && /^[a-z_][a-z0-9_]*$/.test(key),
        );
        db.run(
          `UPDATE shots SET ${keys.map((key) => `"${key}" = ?`).join(", ")} WHERE id = ? AND episode_id = ?`,
          ...keys.map((key) => row[key]!),
          row.id!,
          input.episodeId,
        );
      }
      db.run(
        "UPDATE takes SET is_selected = 0 WHERE shot_id IN (SELECT id FROM shots WHERE episode_id = ?)",
        input.episodeId,
      );
      for (const row of before.takes) {
        db.run(
          "UPDATE takes SET is_selected = ? WHERE id = ? AND shot_id = ?",
          row.is_selected!,
          row.id!,
          row.shot_id!,
        );
      }
      db.run(
        "DELETE FROM seam_adoption_undo WHERE candidate_id = ? AND project_id = ?",
        input.candidateId,
        input.projectId,
      );
      db.run("UPDATE projects SET updated_at = ? WHERE id = ?", new Date().toISOString(), input.projectId);
    }),
  );
  return {
    ok: true,
    workspace: projects.openProject(input.projectId),
    message: "已撤销本次接缝采用，原画面与声音恢复；候选仍保留。",
  };
}
