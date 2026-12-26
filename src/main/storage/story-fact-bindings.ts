import { createHash } from "node:crypto";
import { resolveShotContinuityPlan } from "../../shared/shot-seam-helpers";
import type { ProjectWorkspace, Shot } from "../../shared/types/domain";
import type { StoryFactBinding, StoryFactConflict, StoryFactExceptionAck, StoryFactProjection } from "../../shared/types/story-facts";
import type { ProjectStore } from "./project-store";
import type { SqliteDriver } from "./sqlite-driver";
import { listStoryFacts } from "./story-facts";
import { evaluateStoryFactConflicts } from "./story-fact-conflicts";
export { evaluateStoryFactConflicts } from "./story-fact-conflicts";

type BindingRow = {
  shot_id: string;
  project_id: string;
  branch: string;
  before_order: number;
  snapshot_digest: string;
  acknowledged_exceptions_json: string;
  updated_at: string;
};

function hasTable(db: SqliteDriver, name: string): boolean {
  return Boolean(
    db.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?", name),
  );
}

function parseAcks(raw: string | null | undefined): StoryFactExceptionAck[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is StoryFactExceptionAck =>
        Boolean(item) &&
        typeof item === "object" &&
        typeof (item as StoryFactExceptionAck).conflictKey === "string" &&
        typeof (item as StoryFactExceptionAck).reason === "string" &&
        typeof (item as StoryFactExceptionAck).acknowledgedAt === "string",
    );
  } catch {
    return [];
  }
}

function buildBindingSnapshotDigest(input: {
  branch: string;
  beforeOrder: number;
  projection: StoryFactProjection;
  shot: Shot;
}): string {
  const continuityIn = resolveShotContinuityPlan(input.shot)?.continuityIn ?? null;
  return createHash("sha256")
    .update(
      JSON.stringify({
        branch: input.branch,
        beforeOrder: input.beforeOrder,
        eventIds: input.projection.events.map((e) => [e.id, e.sourceDigest, e.stale]),
        shotId: input.shot.id,
        propAssetIds: input.shot.propAssetIds ?? [],
        speaker: input.shot.speaker,
        speakerAssetId: input.shot.speakerAssetId,
        dialogue: input.shot.dialogue,
        subtitle: input.shot.subtitle,
        continuityIn,
      }),
    )
    .digest("hex");
}

function readExistingAcks(
  db: SqliteDriver,
  projectId: string,
  shotId: string,
): StoryFactExceptionAck[] {
  if (!hasTable(db, "story_fact_shot_bindings")) return [];
  const row = db.get<{ acknowledged_exceptions_json: string }>(
    "SELECT acknowledged_exceptions_json FROM story_fact_shot_bindings WHERE project_id = ? AND shot_id = ?",
    projectId,
    shotId,
  );
  return parseAcks(row?.acknowledged_exceptions_json);
}

function assembleBinding(params: {
  ws: ProjectWorkspace;
  shot: Shot;
  branch: string;
  beforeOrder: number;
  projection: StoryFactProjection;
  acknowledgedExceptions: StoryFactExceptionAck[];
  updatedAt: string;
}): StoryFactBinding {
  const conflicts = evaluateStoryFactConflicts(
    params.ws,
    params.shot,
    params.projection,
    params.acknowledgedExceptions,
  );
  const unacknowledgedCount = conflicts.filter((c) => !c.acknowledged).length;
  const status: StoryFactBinding["status"] =
    unacknowledgedCount > 0
      ? "notice"
      : conflicts.length > 0
        ? "acknowledged"
        : "clear";
  const snapshotDigest = buildBindingSnapshotDigest({
    branch: params.branch,
    beforeOrder: params.beforeOrder,
    projection: params.projection,
    shot: params.shot,
  });
  const message =
    status === "notice"
      ? `检测到 ${unacknowledgedCount} 处与故事事实投影不一致（提示项，不阻断生成；如属刻意安排可确认为作者例外）。`
      : status === "acknowledged"
        ? `检测到 ${conflicts.length} 处差异均已确认为作者例外，计划检查不再提示。`
        : "当前镜头道具持有与角色台词知情与所选分支时间点投影一致。";

  return {
    projectId: params.ws.project.id,
    shotId: params.shot.id,
    branch: params.branch,
    beforeOrder: params.beforeOrder,
    snapshotDigest,
    updatedAt: params.updatedAt,
    status,
    conflicts,
    unacknowledgedCount,
    acknowledgedExceptions: params.acknowledgedExceptions,
    summary: params.projection.events.map(
      (ev) =>
        `#${ev.storyOrder} · ${ev.event.kind} · ${ev.event.subject || ev.event.object} · ${ev.event.evidence}${ev.stale ? "（来源已变）" : ""}`,
    ),
    message,
  };
}

export function previewStoryFactBinding(
  projects: ProjectStore,
  input: { projectId: string; shotId: string; branch: string; beforeOrder: number },
  workspace?: ProjectWorkspace,
): StoryFactBinding {
  if (!Number.isInteger(input.beforeOrder) || input.beforeOrder < 0) {
    throw new Error("故事时间点 beforeOrder 必须为非负整数。");
  }
  const ws = workspace ?? projects.openProject(input.projectId);
  if (ws.project.id !== input.projectId) {
    throw new Error("作品事实快照归属不匹配。");
  }
  const shot = ws.shots.find((item) => item.id === input.shotId);
  if (!shot) {
    throw new Error("镜头不属于当前作品。");
  }
  const projection = listStoryFacts(projects, input.projectId, input.branch, {
    beforeOrder: input.beforeOrder,
    workspace: ws,
  });
  const existingAcks = projects.withProjectDb(input.projectId, (db) =>
    readExistingAcks(db, input.projectId, input.shotId),
  );
  return assembleBinding({
    ws,
    shot,
    branch: input.branch.trim(),
    beforeOrder: input.beforeOrder,
    projection,
    acknowledgedExceptions: existingAcks,
    updatedAt: new Date().toISOString(),
  });
}

export function saveStoryFactBinding(
  projects: ProjectStore,
  input: {
    projectId: string;
    shotId: string;
    branch: string;
    beforeOrder: number;
    expectedDigest: string;
  },
): StoryFactBinding {
  const preview = previewStoryFactBinding(projects, input);
  if (preview.snapshotDigest !== input.expectedDigest) {
    throw new Error("故事事实或镜头内容在预览后已变化，请重新预览后再保存绑定。");
  }
  const now = new Date().toISOString();
  projects.withProjectDb(input.projectId, (db) => {
    const existingAcks = readExistingAcks(db, input.projectId, input.shotId);
    db.run(
      `INSERT INTO story_fact_shot_bindings (
         shot_id, project_id, branch, before_order, snapshot_digest, acknowledged_exceptions_json, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(shot_id) DO UPDATE SET
         project_id = excluded.project_id,
         branch = excluded.branch,
         before_order = excluded.before_order,
         snapshot_digest = excluded.snapshot_digest,
         acknowledged_exceptions_json = excluded.acknowledged_exceptions_json,
         updated_at = excluded.updated_at`,
      input.shotId,
      input.projectId,
      preview.branch,
      preview.beforeOrder,
      preview.snapshotDigest,
      JSON.stringify(existingAcks),
      now,
    );
  });
  return { ...preview, updatedAt: now };
}

export function currentStoryFactBinding(
  projects: ProjectStore,
  projectId: string,
  shotId: string,
  workspace?: ProjectWorkspace,
): StoryFactBinding | null {
  const row = projects.withProjectDb(projectId, (db) => {
    if (!hasTable(db, "story_fact_shot_bindings")) return null;
    return (
      db.get<BindingRow>(
        "SELECT * FROM story_fact_shot_bindings WHERE project_id = ? AND shot_id = ?",
        projectId,
        shotId,
      ) ?? null
    );
  });
  if (!row) return null;
  const ws = workspace ?? projects.openProject(projectId);
  const shot = ws.shots.find((item) => item.id === shotId);
  if (!shot) return null;
  const projection = listStoryFacts(projects, projectId, row.branch, {
    beforeOrder: row.before_order,
    workspace: ws,
  });
  const acks = parseAcks(row.acknowledged_exceptions_json);
  return assembleBinding({
    ws,
    shot,
    branch: row.branch,
    beforeOrder: row.before_order,
    projection,
    acknowledgedExceptions: acks,
    updatedAt: row.updated_at,
  });
}

export function acknowledgeStoryFactException(
  projects: ProjectStore,
  input: {
    projectId: string;
    shotId: string;
    conflictKey: string;
    reason: string;
    clear?: boolean;
  },
): StoryFactBinding {
  const conflictKey = input.conflictKey.trim();
  if (!conflictKey) throw new Error("请指定要确认例外的冲突标识。");
  const reason = input.reason.trim();
  if (!input.clear && !reason) {
    throw new Error("确认作者例外时请填写简短原因。");
  }
  projects.withProjectDb(input.projectId, (db) => {
    const row = db.get<BindingRow>(
      "SELECT * FROM story_fact_shot_bindings WHERE project_id = ? AND shot_id = ?",
      input.projectId,
      input.shotId,
    );
    if (!row) {
      throw new Error("该镜头尚未绑定故事事实分支与时间点，请先保存绑定。");
    }
    const existing = parseAcks(row.acknowledged_exceptions_json).filter(
      (item) => item.conflictKey !== conflictKey,
    );
    const next = input.clear
      ? existing
      : [
          ...existing,
          {
            conflictKey,
            reason,
            acknowledgedAt: new Date().toISOString(),
          },
        ];
    db.run(
      "UPDATE story_fact_shot_bindings SET acknowledged_exceptions_json = ?, updated_at = ? WHERE project_id = ? AND shot_id = ?",
      JSON.stringify(next),
      new Date().toISOString(),
      input.projectId,
      input.shotId,
    );
  });
  const updated = currentStoryFactBinding(projects, input.projectId, input.shotId);
  if (!updated) throw new Error("无法读取更新后的故事事实绑定。");
  return updated;
}

export function evaluateStoryFactPlanCheck(
  projects: ProjectStore,
  ws: ProjectWorkspace,
  shot: Shot,
): {
  binding: StoryFactBinding | null;
  unacknowledgedConflicts: StoryFactConflict[];
  notice: string | null;
} {
  const binding = currentStoryFactBinding(projects, ws.project.id, shot.id, ws);
  if (!binding) {
    return { binding: null, unacknowledgedConflicts: [], notice: null };
  }
  const unacknowledgedConflicts = binding.conflicts.filter((c) => !c.acknowledged);
  if (unacknowledgedConflicts.length === 0) {
    return { binding, unacknowledgedConflicts: [], notice: null };
  }
  const notice = `[故事事实提示] ${unacknowledgedConflicts.map((c) => c.summary).join(" ")}（不自动阻断；若属剧情刻意安排可在故事事实面板中确认为作者例外。）`;
  return { binding, unacknowledgedConflicts, notice };
}
