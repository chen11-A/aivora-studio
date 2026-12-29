import type { SqliteDriver } from "./sqlite-driver";

export function createCreativeJournal(db: SqliteDriver): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS creative_decisions (
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      topic TEXT NOT NULL, scope_id TEXT NOT NULL, revision INTEGER NOT NULL,
      basis TEXT NOT NULL, summary TEXT NOT NULL, saved_at TEXT NOT NULL, sample_shot_id TEXT,
      accepted INTEGER NOT NULL CHECK(accepted IN (0,1)),
      PRIMARY KEY (project_id,topic,scope_id,revision)
    );

    CREATE TRIGGER IF NOT EXISTS protect_locked_character_voice
    BEFORE UPDATE OF voice_id, voice_profile_json ON assets
    WHEN (NEW.voice_id IS NOT OLD.voice_id OR NEW.voice_profile_json IS NOT OLD.voice_profile_json)
      AND (SELECT accepted FROM creative_decisions
        WHERE project_id=OLD.project_id AND topic='voice' AND scope_id=OLD.id
        ORDER BY revision DESC LIMIT 1) = 1
    BEGIN
      SELECT RAISE(ABORT, '角色声线已锁定，请先在角色页解除声线锁定');
    END;
  `);
}

// Existing decisions, including voice locks, retain their original accepted flag.
export function createCreativeDetails(db: SqliteDriver): void {
  if (!db.all<{ name: string }>("PRAGMA table_info(creative_decisions)").some(column => column.name === "detail_json")) {
    db.exec("ALTER TABLE creative_decisions ADD COLUMN detail_json TEXT");
  }
}
