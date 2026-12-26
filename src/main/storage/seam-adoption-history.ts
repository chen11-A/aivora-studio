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

const digest = (value: unknown) =>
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
  input: { projectId: string; episodeId: string; candidateId: string; before: string; insertedShotId?: string },
): void {
  projects.withProjectDb(input.projectId, (db) => {
    const current = snapshot(db, input.episodeId);
    const payload = JSON.stringify({ ...JSON.parse(input.before), insertedShotId: input.insertedShotId });
    db.run(
      `INSERT INTO seam_adoption_undo (candidate_id, project_id, episode_id, before_json, after_digest, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      input.candidateId,
      input.projectId,
      input.episodeId,
      payload,
      "v2:" + digest([input.candidateId, payload, current]),
      new Date().toISOString(),
    );
  });
}

function ensureNoBridgeDependents(db: SqliteDriver, shotId: string, takeId: string) {
  const tables = db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'");
  const identifier = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
  for (const { name } of tables) {
    if (name === "shots" || name === "takes" || !identifier.test(name)) continue;
    for (const { name: col } of db.all<{ name: string }>(`PRAGMA table_info("${name}")`)) {
      if (!identifier.test(col) || !/(^|_)(shot|take|scope|target)_id$/.test(col)) continue;
      if (db.get(`SELECT 1 FROM "${name}" WHERE "${col}" IN (?, ?) LIMIT 1`, shotId, takeId)) {
        throw new Error("过渡镜已有任务或关联数据，无法安全撤销。");
      }
    }
  }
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
      const legacy = !entry.after_digest.startsWith("v2:");
      const checksum = legacy ? digest(current) : "v2:" + digest([input.candidateId, entry.before_json, current]);
      if (checksum !== entry.after_digest) {
        throw new Error("采用后分集或素材已修改，撤销会覆盖新工作；请先人工核对。");
      }
      const before = JSON.parse(entry.before_json) as Snapshot & { insertedShotId?: string };
      if (current.episode.project_id !== input.projectId || before.episode.id !== input.episodeId ||
          before.episode.project_id !== input.projectId || before.shots.some((s) => s.episode_id !== input.episodeId)) {
        throw new Error("撤销记录与工程或分集不匹配。");
      }
      const columns = new Set(
        db.all<{ name: string }>("PRAGMA table_info(shots)").map((row) => row.name),
      );
      const expectedIds = new Set(before.shots.map((row) => String(row.id)));
      const bridge = before.insertedShotId;
      const extra = current.shots.filter((row) => !expectedIds.has(String(row.id)));
      if (expectedIds.size !== before.shots.length || current.shots.length !== expectedIds.size + extra.length ||
          (bridge ? legacy || extra.length !== 1 || extra[0]?.id !== bridge : extra.length !== 0)) {
        throw new Error("接缝镜头与记录不匹配，未更改工程。");
      }
      if (bridge) {
        const inserted = current.takes.filter((row) => row.shot_id === bridge);
        if (inserted.length !== 1 || inserted[0]?.id !== extra[0]?.selected_video_take_id) {
          throw new Error("插入镜头的版本已改变，无法撤销。");
        }
        ensureNoBridgeDependents(db, bridge, String(inserted[0]!.id));
        db.run("DELETE FROM takes WHERE shot_id = ?", bridge);
        db.run("DELETE FROM shots WHERE id = ? AND episode_id = ?", bridge, input.episodeId);
        db.run(
          "UPDATE episodes SET subtitle_cues_json = ?, bgm_cues_json = ?, updated_at = ? WHERE id = ?",
          before.episode.subtitle_cues_json!, before.episode.bgm_cues_json!, before.episode.updated_at!, input.episodeId,
        );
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
          "UPDATE takes SET is_selected = ?, duration_sec = ? WHERE id = ? AND shot_id = ?",
          row.is_selected!, row.duration_sec!,
          row.id!,
          row.shot_id!,
        );
      }
      const restored = snapshot(db, input.episodeId);
      if (digest(restored) !== digest({ episode: before.episode, shots: before.shots, takes: before.takes })) {
        throw new Error("未能完整恢复接缝采用前的分集，已回滚。");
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
