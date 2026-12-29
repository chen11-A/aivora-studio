import { guardEpisodeEdit, guardShotEdit } from "../storage/frozen-edit";
import { createHash, randomUUID } from "node:crypto";
import type { SQLInputValue } from "node:sqlite";
import type { UpdateShotInput } from "../../shared/types/domain";
import type { ProjectStore } from "../storage/project-store";
import { updateShotInDb } from "../storage/shot-mutations";
import type { SqliteDriver } from "../storage/sqlite-driver";

type Row = Record<string, string | number | null>;
type State = { projects: Row[]; shots: Row[]; episodes: Row[]; takes: Row[]; assets: Row[] };
export type McpReviewedChange = {
  id: string;
  kind: string;
  objectId: string;
  status: string;
  preview: unknown;
  createdAt: string;
};
type Stored = {
  id: string;
  kind: string;
  object_id: string;
  input_json: string;
  preview_json: string;
  basis_sha256: string;
  status: string;
  before_json: string | null;
  after_json: string | null;
  created_at: string;
};

const digest = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");

function state(db: SqliteDriver): State {
  return {
    projects: db.all<Row>("SELECT * FROM projects ORDER BY id"),
    shots: db.all<Row>("SELECT * FROM shots ORDER BY id"),
    episodes: db.all<Row>("SELECT * FROM episodes ORDER BY id"),
    takes: db.all<Row>("SELECT * FROM takes ORDER BY id"),
    assets: db.all<Row>("SELECT * FROM assets ORDER BY id"),
  };
}

function mutate(db: SqliteDriver, kind: string, input: Record<string, unknown>): void {
  if (kind === "shot") {
    updateShotInDb(db, input as UpdateShotInput);
    return;
  }
  if (kind === "soundscape") {
    guardEpisodeEdit(db, String(input.projectId), String(input.episodeId));
    const now = new Date().toISOString();
    const result = db.run(
      "UPDATE episodes SET ambience_preset = ?, ambience_volume_db = ?, updated_at = ? WHERE id = ? AND project_id = ?",
      String(input.ambiencePreset),
      Number(input.ambienceVolumeDb),
      now,
      String(input.episodeId),
      String(input.projectId),
    );
    if (Number(result.changes) !== 1) {
      throw new Error("分集不存在或不属于当前作品");
    }
    db.run("UPDATE projects SET updated_at = ? WHERE id = ?", now, String(input.projectId));
    return;
  }
  throw new Error("不支持的变更类型");
}

function differences(before: State, after: State) {
  return (["shots", "episodes"] as const).flatMap((table) =>
    before[table].flatMap((old) => {
      const next = after[table].find((row) => row.id === old.id);
      if (!next) throw new Error("预览包含不支持的删除");
      const fields = Object.keys(old)
        .filter((key) => key !== "updated_at" && JSON.stringify(old[key]) !== JSON.stringify(next[key]))
        .map((key) => ({ field: key, before: old[key], after: next[key] }));
      return fields.length ? [{ table, id: old.id, fields }] : [];
    }),
  );
}

function comparablePreview(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(comparablePreview);
  if (!value || typeof value !== "object") return value;
  const row = value as Record<string, unknown>;
  if ((row.field === "performance_sheet_json" || row.field === "seam_state_json") && typeof row.after === "string") {
    const stripClock = (item: unknown): unknown =>
      Array.isArray(item)
        ? item.map(stripClock)
        : item && typeof item === "object"
          ? Object.fromEntries(
              Object.entries(item)
                .filter(([key]) => key !== "updatedAt")
                .map(([key, v]) => [key, stripClock(v)]),
            )
          : item;
    try {
      return { ...row, after: stripClock(JSON.parse(row.after)) };
    } catch {
      return row;
    }
  }
  return Object.fromEntries(
    Object.entries(row).map(([key, item]) => [key, comparablePreview(item)]),
  );
}

function audit(
  db: SqliteDriver,
  projectId: string,
  id: string,
  action: string,
  detail: unknown,
): void {
  db.run(
    "INSERT INTO mcp_change_audit (id, origin_project_id, change_id, action, details_json, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    randomUUID(),
    projectId,
    id,
    action,
    JSON.stringify(detail),
    new Date().toISOString(),
  );
}

export function proposeMcpChange(
  projects: ProjectStore,
  projectId: string,
  sessionId: string,
  kind: "shot" | "soundscape",
  input: Record<string, unknown>,
): McpReviewedChange {
  return projects.withProjectDb(projectId, (db) => {
    if (
      (db.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM mcp_change_reviews WHERE origin_project_id = ? AND session_id = ? AND status = 'pending'",
        projectId,
        sessionId,
      )?.n ?? 0) >= 100
    ) {
      throw new Error("待审提案已达上限，请先在桌面逐条处理。");
    }
    const before = state(db);
    let after: State | null = null;
    const marker = new Error("preview rollback");
    try {
      db.transaction(() => {
        mutate(db, kind, input);
        after = state(db);
        throw marker;
      });
    } catch (error) {
      if (error !== marker) throw error;
    }
    if (!after) throw new Error("无法预览变更");
    const preview = differences(before, after);
    if (!preview.length) throw new Error("变更未产生可见差异");
    const id = `mcp_${randomUUID()}`;
    const now = new Date().toISOString();
    const objectId = String(kind === "shot" ? input.shotId : input.episodeId);
    db.transaction(() => {
      db.run(
        `INSERT INTO mcp_change_reviews (id, origin_project_id, session_id, kind, object_id, input_json, preview_json, basis_sha256, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
        id,
        projectId,
        sessionId,
        kind,
        objectId,
        JSON.stringify(input),
        JSON.stringify(preview),
        digest(before),
        now,
        now,
      );
      audit(db, projectId, id, "proposed", preview);
    });
    return { id, kind, objectId, status: "pending", preview, createdAt: now };
  });
}

export function listMcpChanges(
  projects: ProjectStore,
  projectId: string,
  sessionId: string,
): McpReviewedChange[] {
  return projects.withProjectDb(projectId, (db) =>
    db
      .all<Stored>(
        `SELECT * FROM mcp_change_reviews
         WHERE origin_project_id = ?
           AND ((status = 'applied' AND session_id NOT LIKE 'astra:%' AND session_id NOT LIKE 'desktop-shared:%')
             OR (status = 'pending' AND session_id = ?))
         ORDER BY created_at DESC LIMIT 100`,
        projectId,
        sessionId,
      )
      .map((r) => ({
        id: r.id,
        kind: r.kind,
        objectId: r.object_id,
        status: r.status,
        preview: JSON.parse(r.preview_json) as unknown,
        createdAt: r.created_at,
      })),
  );
}

export function simulateMcpChangeWorkspace(
  projects: ProjectStore,
  projectId: string,
  sessionId: string,
  changeId: string,
): ReturnType<ProjectStore["openProject"]> {
  return projects.withProjectDb(projectId, (db) => {
    const row = db.get<Stored>(
      "SELECT * FROM mcp_change_reviews WHERE id = ? AND origin_project_id = ? AND session_id = ? AND status = 'pending'",
      changeId,
      projectId,
      sessionId,
    );
    if (!row || digest(state(db)) !== row.basis_sha256) {
      throw new Error("提案不存在或作品已变化，请重新预览。");
    }
    let result: ReturnType<ProjectStore["openProject"]> | null = null;
    const marker = new Error("simulate rollback");
    try {
      db.transaction(() => {
        mutate(db, row.kind, JSON.parse(row.input_json) as Record<string, unknown>);
        result = projects.openProject(projectId);
        throw marker;
      });
    } catch (error) {
      if (error !== marker) throw error;
    }
    if (!result) throw new Error("无法生成试排快照");
    return result as ReturnType<ProjectStore["openProject"]>;
  });
}

export function rejectMcpChange(
  projects: ProjectStore,
  projectId: string,
  sessionId: string,
  changeId: string,
): void {
  projects.withProjectDb(projectId, (db) =>
    db.transaction(() => {
      const changed = db.run(
        "UPDATE mcp_change_reviews SET status = 'rejected', updated_at = ? WHERE id = ? AND origin_project_id = ? AND session_id = ? AND status = 'pending'",
        new Date().toISOString(),
        changeId,
        projectId,
        sessionId,
      );
      if (Number(changed.changes) !== 1) {
        throw new Error("提案不存在、会话已改变或已处理");
      }
      audit(db, projectId, changeId, "rejected", { reason: "作者拒绝" });
    }),
  );
}

export function applyMcpChange(
  projects: ProjectStore,
  projectId: string,
  sessionId: string,
  changeId: string,
  sourceMediaDigest?: string,
): void {
  projects.withProjectDb(projectId, (db) =>
    db.transaction(() => {
      const row = db.get<Stored>(
        "SELECT * FROM mcp_change_reviews WHERE id = ? AND origin_project_id = ? AND session_id = ? AND status = 'pending'",
        changeId,
        projectId,
        sessionId,
      );
      if (!row) throw new Error("提案不存在、会话已改变或已处理");
      const before = state(db);
      if (digest(before) !== row.basis_sha256) {
        throw new Error("作品已变化，请重新生成并核对提案");
      }
      mutate(db, row.kind, JSON.parse(row.input_json) as Record<string, unknown>);
      const after = state(db);
      const expectedPreview = JSON.parse(row.preview_json) as unknown;
      if (
        JSON.stringify(comparablePreview(differences(before, after))) !==
        JSON.stringify(comparablePreview(expectedPreview))
      ) {
        throw new Error("实际变更与预览不同，已回滚");
      }
      db.run(
        "UPDATE mcp_change_reviews SET status = 'applied', before_json = ?, after_json = ?, updated_at = ? WHERE id = ? AND status = 'pending'",
        JSON.stringify(before),
        JSON.stringify(after),
        new Date().toISOString(),
        changeId,
      );
      audit(db, projectId, changeId, "applied", {
        changes: expectedPreview,
        ...(sourceMediaDigest ? { sourceMediaDigest } : {}),
      });
    }),
  );
}

export function undoMcpChange(
  projects: ProjectStore,
  projectId: string,
  changeId: string,
): void {
  projects.withProjectDb(projectId, (db) =>
    db.transaction(() => {
      const row = db.get<Stored>(
        "SELECT * FROM mcp_change_reviews WHERE id = ? AND origin_project_id = ? AND status = 'applied'",
        changeId,
        projectId,
      );
      if (!row?.before_json || !row.after_json) {
        throw new Error("无可撤销的变更");
      }
      const before = JSON.parse(row.before_json) as State;
      const after = JSON.parse(row.after_json) as State;
      const current = state(db);
      if (digest(current) !== digest(after)) {
        throw new Error("作品在采纳后已变化，不能覆盖后续修改，请人工处理。");
      }
      // Signoff and publication can change without changing the five snapshot tables.
      if (row.kind === "shot") guardShotEdit(db, projectId, row.object_id);
      else if (row.kind === "soundscape") guardEpisodeEdit(db, projectId, row.object_id);
      else throw Error("无法核对变更类型，未撤销。");
      for (const table of ["shots", "episodes"] as const) {
        for (const old of before[table]) {
          const expected = after[table].find((r) => r.id === old.id);
          if (!expected || JSON.stringify(old) === JSON.stringify(expected)) continue;
          const actual = current[table].find((r) => r.id === old.id);
          if (JSON.stringify(actual) !== JSON.stringify(expected)) {
            throw new Error("受影响内容已变化，不能覆盖后续修改，请人工处理");
          }
          const cols = Object.keys(old).filter((k) => k !== "id");
          if (cols.some((k) => !/^[a-z_][a-z0-9_]*$/.test(k))) {
            throw new Error("撤销快照字段异常");
          }
          db.run(
            `UPDATE ${table} SET ${cols.map((k) => `${k} = ?`).join(", ")} WHERE id = ?`,
            ...cols.map((k) => old[k] as SQLInputValue),
            old.id as SQLInputValue,
          );
        }
      }
      const now = new Date().toISOString();
      db.run("UPDATE projects SET updated_at = ? WHERE id = ?", now, projectId);
      db.run(
        "UPDATE mcp_change_reviews SET status = 'undone', updated_at = ? WHERE id = ? AND status = 'applied'",
        now,
        changeId,
      );
      audit(db, projectId, changeId, "undone", { reason: "用户确认撤销" });
    }),
  );
}
