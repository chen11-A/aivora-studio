import { AccountCatalogSchema, type AccountCatalog } from "../../shared/types/provider";
import { randomUUID } from "node:crypto";
import type { SqliteDriver } from "./sqlite-driver";

// Local random identifiers only. No key material, token fingerprints or account labels.
export class ConnectionIdentity {
  constructor(private readonly db: SqliteDriver) {
    db.exec(`CREATE TABLE IF NOT EXISTS connection_identity (
      scope TEXT PRIMARY KEY, generation TEXT NOT NULL
    )`);
  }

  private read(scope: string): string {
    const sql = "SELECT generation FROM connection_identity WHERE scope = ?";
    const saved = this.db.get<{ generation: string }>(sql, scope);
    if (saved) return saved.generation;
    this.db.run("INSERT OR IGNORE INTO connection_identity VALUES (?, ?)", scope, randomUUID());
    return this.db.get<{ generation: string }>(sql, scope)!.generation;
  }

  hostId(): string { return `urn:uuid:${this.read("host")}`; }

  generation(source: "provider" | "oauth", id: string): string {
    return this.read(`${source}:${id}`);
  }

  peekGeneration(source: "provider" | "oauth", id: string): string | null {
    return this.db.get<{ generation: string }>("SELECT generation FROM connection_identity WHERE scope = ?", `${source}:${id}`)?.generation ?? null;
  }

  rotate(source: "provider" | "oauth", id: string): void {
    this.db.run("INSERT OR REPLACE INTO connection_identity VALUES (?, ?)", `${source}:${id}`, randomUUID());
  }
}

export function readCatalog(serialized: string | null): AccountCatalog | undefined {
  if (!serialized) return undefined;
  try {
    const result = AccountCatalogSchema.safeParse(JSON.parse(serialized));
    return result.success ? result.data : undefined;
  } catch {
    return undefined;
  }
}

export function makeKeyHint(key: string): string {
  const trimmed = key.trim();
  if (trimmed.length <= 4) return "****";
  return `••••${trimmed.slice(-4)}`;
}
