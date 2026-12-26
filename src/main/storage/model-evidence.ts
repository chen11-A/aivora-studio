import { createHash, randomUUID } from "node:crypto";
import { CapabilityKeySchema, RouteBindingSchema, type ModelCenterSnapshot, type ModelRouting } from "../../shared/types/provider";
import { bindingProblem } from "../../shared/task-availability";
import type { SqliteDriver } from "./sqlite-driver";

export class ModelEvidence {
  constructor(private db: SqliteDriver) {
    db.run("CREATE TABLE IF NOT EXISTS provider_catalog_evidence (id TEXT PRIMARY KEY, models TEXT NOT NULL, revision TEXT NOT NULL)");
    db.run("CREATE TABLE IF NOT EXISTS speech_catalog_evidence (id TEXT PRIMARY KEY, voice_ids TEXT NOT NULL)");
    db.run("CREATE TABLE IF NOT EXISTS catalog_checks (id TEXT PRIMARY KEY, checked_at TEXT NOT NULL, problem TEXT)");
    db.run("CREATE TABLE IF NOT EXISTS routing_decisions (cap TEXT PRIMARY KEY, disabled INTEGER NOT NULL, revision TEXT NOT NULL)");
  }
  catalog(id: string) {
    const row = this.db.get<{models:string;checked_at:string;problem:string|null}>(
      "SELECT models,checked_at,problem FROM provider_catalog_evidence JOIN catalog_checks USING(id) WHERE id=?", id);
    const voices = row && !row.problem ? this.db.get<{voice_ids:string}>("SELECT voice_ids FROM speech_catalog_evidence WHERE id=?",id) : null;
    return { ...(voices ? { voiceIds: JSON.parse(voices.voice_ids) as string[] } : {}), catalogModels: row && !row.problem ? JSON.parse(row.models) as string[] : [],
      catalogCheckedAt: row?.checked_at, catalogError: row?.problem ?? undefined };
  }
  record(id: string, models?: string[], voiceIds?: string[]) {
    this.db.run("DELETE FROM speech_catalog_evidence WHERE id=?", id);
    if (models?.length && voiceIds?.length)
      this.db.run("INSERT INTO speech_catalog_evidence VALUES (?,?)",id, JSON.stringify(voiceIds));
    this.db.run("INSERT OR REPLACE INTO provider_catalog_evidence VALUES (?,?,?)", id, JSON.stringify(models ?? []), randomUUID());
    if (!models) this.db.run("DELETE FROM catalog_checks WHERE id=?", id);
    else this.db.run("INSERT OR REPLACE INTO catalog_checks VALUES (?,?,?)", id, new Date().toISOString(),
      models.length ? null : "未取得有效服务目录，保留原分配，暂停派发。");
  }
  describe(snapshot: ModelCenterSnapshot) {
    const decisions = this.db.all<{cap:keyof ModelRouting;disabled:number;revision:string}>("SELECT * FROM routing_decisions ORDER BY cap");
    const saved = this.db.all<{capability:keyof ModelRouting}>("SELECT * FROM model_routing ORDER BY capability");
    const evidence = this.db.all("SELECT id,revision FROM provider_catalog_evidence ORDER BY id");
    const identities = this.db.all("SELECT scope,generation FROM connection_identity ORDER BY scope");
    snapshot.unavailableSlots = [...new Set([...decisions.filter(d => d.disabled).map(d => d.cap), ...saved.map(r => r.capability)])];
    snapshot.routingRevision = createHash("sha256").update(JSON.stringify({snapshot,decisions,saved,evidence,identities})).digest("hex");
    return snapshot;
  }
  apply(snapshot: ModelCenterSnapshot, changes: Partial<ModelRouting>, expected?: string, suggestions = false) {
    if (expected !== undefined && snapshot.routingRevision !== expected) throw new Error("连接或分配已变化，请刷新后重新选择。");
    for (const cap of CapabilityKeySchema.options) {
      if (!Object.hasOwn(changes, cap) || changes[cap] === undefined) continue;
      const next = RouteBindingSchema.nullable().parse(changes[cap]);
      if (suggestions && (!next || snapshot.unavailableSlots?.includes(cap))) throw new Error("建议已失效，请重新选择。");
      if (next) {
        const problem = bindingProblem(snapshot, cap, next);
        if (problem) throw new Error(problem);
        this.db.run("INSERT OR REPLACE INTO model_routing(capability,source,source_id,model_id,updated_at) VALUES(?,?,?,?,?)",
          cap,next.source,next.sourceId,next.modelId,new Date().toISOString());
      } else this.db.run("DELETE FROM model_routing WHERE capability=?",cap);
      this.db.run("INSERT OR REPLACE INTO routing_decisions VALUES (?,?,?)",cap,next ? 0 : 1,randomUUID());
    }
  }
}
