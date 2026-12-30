/** SQLite tables for the v4 project-owned transaction domain. */
export const observationSchema = `
  CREATE TABLE IF NOT EXISTS observations (
    record_id TEXT PRIMARY KEY NOT NULL,
    manifest TEXT NOT NULL CHECK(json_valid(manifest)),
    record TEXT NOT NULL CHECK(json_valid(record))
  ) STRICT;
`;
export const speechEvidenceSchema = `
  CREATE TABLE IF NOT EXISTS speech_evidence (
    request_id TEXT PRIMARY KEY NOT NULL,
    stored TEXT NOT NULL CHECK(json_valid(stored))
  ) STRICT;
`;
export const generatedVoiceSchema = `
  CREATE TABLE IF NOT EXISTS generated_voice_candidates (
    request_id TEXT PRIMARY KEY NOT NULL,
    record TEXT NOT NULL CHECK(json_valid(record))
  ) STRICT;
`;
export const directorDraftSchema = `
  CREATE TABLE IF NOT EXISTS director_drafts (
    id TEXT PRIMARY KEY NOT NULL,
    basis_revision INTEGER UNIQUE NOT NULL CHECK(basis_revision >= 0),
    manifest TEXT NOT NULL CHECK(json_valid(manifest)),
    ledger_id TEXT NOT NULL,
    scope_digest TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS director_draft_units (
    draft_id TEXT NOT NULL REFERENCES director_drafts(id),
    ordinal INTEGER NOT NULL CHECK(ordinal >= 0),
    intent TEXT NOT NULL CHECK(json_valid(intent)),
    payload TEXT CHECK(payload IS NULL OR json_valid(payload)),
    PRIMARY KEY(draft_id,ordinal)
  ) STRICT;
`;
export const continuityReceiptSchema = `
  CREATE TABLE IF NOT EXISTS continuity_receipts (
    reference_id TEXT PRIMARY KEY NOT NULL,
    digest TEXT NOT NULL CHECK(length(digest)=64)
  ) STRICT;
`;
export const schema = `
  CREATE TABLE state (
    singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
    revision INTEGER NOT NULL CHECK(revision >= 0),
    cursor INTEGER NOT NULL CHECK(cursor >= 0),
    content TEXT NOT NULL CHECK(json_valid(content))
  ) STRICT;
  CREATE TABLE history (
    position INTEGER PRIMARY KEY CHECK(position > 0),
    forward_json TEXT NOT NULL CHECK(json_valid(forward_json)),
    inverse_json TEXT NOT NULL CHECK(json_valid(inverse_json))
  ) STRICT;
  ${observationSchema}
  ${speechEvidenceSchema}
  ${generatedVoiceSchema}
  ${directorDraftSchema}
  ${continuityReceiptSchema}
  CREATE TABLE receipts (
    operation_id TEXT PRIMARY KEY NOT NULL,
    fingerprint TEXT NOT NULL,
    accepted_revision INTEGER NOT NULL
  ) STRICT;
`;
