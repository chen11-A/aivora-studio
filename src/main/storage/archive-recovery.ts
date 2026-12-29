import type { ShotSplitRestoreSnapshot } from "../../shared/types/v24-ipc";
import type { ArchiveMediaIssue } from "./archive-media-validation";
import { saveOutboundPolicy } from "./outbound-rights";
import { splitStateDigest } from "./split-undo-guard";
import type { SqliteDriver } from "./sqlite-driver";

export type RecoveryPreview = {
  sourceId: string;
  restoredId: string;
  name: string;
  duplicate: boolean;
  rescue: boolean;
  issues: ArchiveMediaIssue[];
  skills: string[];
  repair: boolean;
  holds: number;
  splits: number;
  directorUndo: number;
};

export type RecoveryOptions = {
  allowDamaged?: boolean;
  expectedDamage?: string;
  confirm?: (preview: RecoveryPreview) => Promise<boolean>;
};

export class RestoreCancelled extends Error {}

// Rebind a split only if the pre-copy state still proves its original digest.
// Never refresh a stale receipt. Older entries remain inert after the ID change.
export function captureSplitRebindings(db: SqliteDriver, sourceId: string) {
  type Row = { seq: number; first_id: string; second_id: string; digest: string; snapshot_json: string };
  const valid: Array<{ row: Row; snapshot: ShotSplitRestoreSnapshot }> = [];
  for (const row of db.all<Row>("SELECT * FROM manual_split_undo WHERE project_id=? ORDER BY seq DESC LIMIT 50", sourceId)) {
    try {
      const snapshot = JSON.parse(row.snapshot_json) as ShotSplitRestoreSnapshot;
      if (row.digest === snapshot.postSplitDigest && row.digest === splitStateDigest(db, sourceId, row.first_id, row.second_id, snapshot))
        valid.push({ row, snapshot });
    } catch { /* stale, deleted or corrupt entries must not gain authority */ }
  }
  return {
    count: valid.length,
    rebind(restoredId: string) {
      for (const { row, snapshot } of valid) {
        const digest = splitStateDigest(db, restoredId, row.first_id, row.second_id, snapshot);
        snapshot.postSplitDigest = digest;
        db.run("UPDATE manual_split_undo SET digest=?,snapshot_json=? WHERE seq=? AND project_id=?",
          digest, JSON.stringify(snapshot), row.seq, restoredId);
      }
    },
  };
}

export function restrictRecoveredProject(db: SqliteDriver, projectId: string) {
  // Keep asset origin, denials and earlier revisions available for review.
  const latest = db.get<{ revision: number }>(
    "SELECT MAX(revision) AS revision FROM outbound_permissions WHERE project_id=?", projectId,
  );
  saveOutboundPolicy(db, { projectId, expectedRevision: latest?.revision ?? 0, change: { kinds: [] } });
}
