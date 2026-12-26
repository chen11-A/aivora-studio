import { createHash, randomUUID } from "node:crypto";
import { CapabilityKeySchema, RouteBindingSchema, type ModelCenterSnapshot, type ModelRouting } from "../../shared/types/provider";
import { bindingProblem } from "../../shared/task-availability";
import type { SqliteDriver } from "./sqlite-driver";

export class ModelEvidence {
  constructor(private db: SqliteDriver) {
    db.run("CREATE TABLE IF NOT EXISTS provider_catalog_evidence (id TEXT PRIMARY KEY, models TEXT NOT NULL, revision TEXT NOT NULL)");
    db.run("CREATE TABLE IF NOT EXISTS routing_decisions (cap TEXT PRIMARY KEY, disabled INTEGER NOT NULL, revision TEXT NOT NULL)");
  }
  catalog(id: string): string[] {
    const row = this.db.get<{models:string}>("SELECT models FROM provider_catalog_evidence WHERE id=?", id);
    return row ? JSON.parse(row.models) : [];
  }
  record(id: string, models: string[]) {
    this.db.run("INSERT OR REPLACE INTO provider_catalog_evidence VALUES (?,?,?)", id, JSON.stringify(models), randomUUID());
  }
  describe(snapshot: ModelCenterSnapshot) {
    const decisions = this.db.all<{cap:keyof ModelRouting;disabled:number;revision:string}>("SELECT * FROM routing_decisions ORDER BY cap");
    const saved = this.db.all<{capability:keyof ModelRouting}>("SELECT * FROM model_routing ORDER BY capability");
    const evidence = this.db.all("SELECT id,revision FROM provider_catalog_evidence ORDER BY id");
    snapshot.unavailableSlots = [...new Set([...decisions.filter(d => d.disabled).map(d => d.cap), ...saved.map(r => r.capability)])];
    snapshot.routingRevision = createHash("sha256").update(JSON.stringify({snapshot,decisions,saved,evidence})).digest("hex");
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
