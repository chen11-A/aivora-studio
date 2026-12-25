import { createHash } from "node:crypto";
import { z } from "zod";
import { DirectorProposedAssetSchema, DirectorProposedSceneSchema } from "../../shared/types/jobs";
import type { ProjectStore } from "./project-store";

const CachedSceneSchema = z.object({ scenes: z.array(DirectorProposedSceneSchema).min(1), assets: z.array(DirectorProposedAssetSchema), providerSummary: z.string() });
export type CachedDirectorScene = z.infer<typeof CachedSceneSchema>;
const hash = (value: string) => createHash("sha256").update(value).digest("hex");

export class DirectorSceneCache {
  constructor(private readonly projects: ProjectStore, private readonly projectId: string, private readonly episodeId: string) {}
  get(input: string): CachedDirectorScene | undefined {
    return this.projects.withProjectDb(this.projectId, (db) => {
      const row = db.get<{ content_json: string; content_digest: string }>("SELECT content_json, content_digest FROM director_scene_cache WHERE project_id = ? AND episode_id = ? AND input_digest = ?", this.projectId, this.episodeId, hash(input));
      if (!row) return undefined;
      if (hash(row.content_json) !== row.content_digest) throw new Error("已保存的分场结果损坏，已阻止自动重发，请先检查工程备份。");
      try { return CachedSceneSchema.parse(JSON.parse(row.content_json)); }
      catch { throw new Error("已保存的分场结果格式无效，已阻止自动重发，请先检查工程备份。"); }
    });
  }
  put(input: string, result: CachedDirectorScene): void {
    const content = JSON.stringify(CachedSceneSchema.parse(result));
    this.projects.withProjectDb(this.projectId, (db) => db.transaction(() => { db.run(`INSERT INTO director_scene_cache (project_id, episode_id, input_digest, content_json, content_digest, created_at)
      VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(project_id, episode_id, input_digest) DO UPDATE SET content_json = excluded.content_json, content_digest = excluded.content_digest, created_at = excluded.created_at`,
    this.projectId, this.episodeId, hash(input), content, hash(content), new Date().toISOString()); this.finishInDb(db, input); }));
  }
  begin(input: string, sceneLabel = "", modelLabel = ""): void {
    this.projects.withProjectDb(this.projectId, (db) => {
      if (db.get("SELECT input_digest FROM director_scene_attempts WHERE project_id = ? AND episode_id = ? LIMIT 1", this.projectId, this.episodeId)) throw new Error("本集有一次分场请求中断，派发和计费状态未知；请先核对账本，不能自动重发。");
      db.run("INSERT INTO director_scene_attempts (project_id, episode_id, input_digest, created_at, scene_label, model_label) VALUES (?, ?, ?, ?, ?, ?)", this.projectId, this.episodeId, hash(input), new Date().toISOString(), sceneLabel, modelLabel);
    });
  }
  attachLedger(input: string, ledgerId: string): void {
    this.projects.withProjectDb(this.projectId, (db) => db.run("UPDATE director_scene_attempts SET ledger_id = ? WHERE project_id = ? AND episode_id = ? AND input_digest = ?", ledgerId, this.projectId, this.episodeId, hash(input)));
  }
  private finishInDb(db: import("./sqlite-driver").SqliteDriver, input: string): void { db.run("DELETE FROM director_scene_attempts WHERE project_id = ? AND episode_id = ? AND input_digest = ?", this.projectId, this.episodeId, hash(input)); }
  finishIfUndispatched(input: string): void {
    this.projects.withProjectDb(this.projectId, (db) => db.transaction(() => {
      const row = db.get<{ status: string; dispatched_to_network: number }>(`SELECT l.status, l.dispatched_to_network FROM director_scene_attempts a
        JOIN budget_ledger l ON l.id = a.ledger_id AND l.project_id = a.project_id
        WHERE a.project_id = ? AND a.episode_id = ? AND a.input_digest = ?`, this.projectId, this.episodeId, hash(input));
      if (row?.status === "released" && row.dispatched_to_network === 0) this.finishInDb(db, input);
    }));
  }
  clear(): void { this.projects.withProjectDb(this.projectId, (db) => db.run("DELETE FROM director_scene_cache WHERE project_id = ? AND episode_id = ?", this.projectId, this.episodeId)); }
}
