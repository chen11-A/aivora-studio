import type { SqliteDriver } from "./sqlite-driver";
import { pinVisualParents } from "./visual-spec-pins";
import { loadLatestVisualSpecs } from "./visual-spec-store";

export function createVisualPins(db: SqliteDriver) {
  db.exec(`CREATE TABLE IF NOT EXISTS visual_spec_pins (
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    scope_type TEXT NOT NULL CHECK(scope_type IN ('scene','shot')),
    scope_id TEXT NOT NULL,
    revision INTEGER NOT NULL CHECK(revision >= 1),
    layers_json TEXT NOT NULL, layers_hash TEXT NOT NULL,
    basis TEXT NOT NULL CHECK(basis IN ('freeze','upgrade')),
    PRIMARY KEY(project_id,scope_type,scope_id,revision)
  );
  CREATE TRIGGER IF NOT EXISTS visual_spec_pins_immutable
    BEFORE UPDATE OF scope_type,scope_id,revision,layers_json,layers_hash,basis ON visual_spec_pins
    BEGIN SELECT RAISE(ABORT, 'visual spec pin is immutable'); END;
  `);
  // Pre-039 freezes only locked their own content. The original parents cannot be inferred from
  // creation dates. Preserve what is visible at upgrade, with a distinct evidence label.
  for (const { project_id } of db.all<{ project_id: string }>(
    "SELECT DISTINCT project_id FROM visual_spec_versions WHERE frozen=1 AND scope_type!='project'",
  )) {
    const latest = loadLatestVisualSpecs(db, project_id);
    for (const scope of ["scene", "shot"] as const) {
      for (const target of latest) {
        if (target.scope === scope && target.frozen && !target.frozenParents) {
          pinVisualParents(db, target, latest, true);
        }
      }
    }
  }
}
