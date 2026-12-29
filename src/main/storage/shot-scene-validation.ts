import type { SqliteDriver } from "./sqlite-driver";

export function ensureShotScene(db: SqliteDriver, input: { projectId: string; episodeId: string }, sceneId: string, create: boolean): void {
  if (create) {
    const episode = db.get<{ id: string }>("SELECT id FROM episodes WHERE id = ? AND project_id = ?", input.episodeId, input.projectId);
    const existing = db.get<{ id: string }>("SELECT id FROM scenes WHERE episode_id = ? LIMIT 1", input.episodeId);
    if (!episode || existing) throw new Error("当前分集不存在或已有场次，请刷新后重试");
    db.run("INSERT INTO scenes (id, episode_id, order_index, title, summary) VALUES (?, ?, 0, '第一场', '')", sceneId, input.episodeId);
  }
  const scene = db.get<{ episode_id: string; project_id: string }>(
    `SELECT scenes.episode_id, episodes.project_id FROM scenes JOIN episodes ON episodes.id = scenes.episode_id WHERE scenes.id = ?`, sceneId,
  );
  if (!scene || scene.episode_id !== input.episodeId || scene.project_id !== input.projectId) {
    throw new Error("场次不属于当前分集，无法创建镜头");
  }
}
