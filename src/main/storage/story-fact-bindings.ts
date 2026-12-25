import { createHash } from "node:crypto";
import { resolveShotContinuityPlan } from "../../shared/shot-seam-helpers";
import type { ProjectWorkspace, Shot } from "../../shared/types/domain";
import type {
  StoryFactBinding,
  StoryFactConflict,
  StoryFactExceptionAck,
  StoryFactProjection,
  StoryFactProvenance,
} from "../../shared/types/story-facts";
import type { ProjectStore } from "./project-store";
import type { SqliteDriver } from "./sqlite-driver";
import { listStoryFacts } from "./story-facts";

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

function entityTokenSet(ws: ProjectWorkspace, raw: string): Set<string> {
  const out = new Set<string>();
  const trimmed = raw.trim();
  if (!trimmed) return out;
  out.add(trimmed);
  for (const asset of ws.assets) {
    if (asset.id === trimmed || asset.name === trimmed) {
      out.add(asset.id);
      out.add(asset.name);
    }
  }
  return out;
}

function entitiesMatch(ws: ProjectWorkspace, a: string, b: string): boolean {
  const setA = entityTokenSet(ws, a);
  const setB = entityTokenSet(ws, b);
  for (const token of setA) {
    if (setB.has(token)) return true;
  }
  return false;
}

function displayEntity(ws: ProjectWorkspace, raw: string): string {
  const match = ws.assets.find((asset) => asset.id === raw);
  return match ? match.name : raw;
}

function formatProvenanceShort(ws: ProjectWorkspace, prov: StoryFactProvenance | null): string {
  if (!prov) return "无具体出处";
  const ep = ws.episodes.find((e) => e.id === prov.sourceEpisodeId)?.title ?? prov.sourceEpisodeId;
  const scene = prov.sourceSceneId
    ? ws.scenes.find((s) => s.id === prov.sourceSceneId)?.title ?? prov.sourceSceneId
    : null;
  const loc = scene ? `${ep} / ${scene}` : ep;
  return `${loc}（序#${prov.storyOrder}，出处：“${prov.evidence.slice(0, 40)}”）`;
}

function collectShotSpeakers(
  ws: ProjectWorkspace,
  shot: Shot,
): Array<{ primaryName: string; tokens: Set<string>; text: string }> {
  const segments: Array<{ primaryName: string; tokens: Set<string>; text: string }> = [];
  const primaryText = [shot.dialogue, shot.subtitle].filter((t) => t.trim()).join(" ");
  if (primaryText && (shot.speaker.trim() || shot.speakerAssetId)) {
    const tokens = new Set<string>();
    if (shot.speaker.trim()) {
      for (const t of entityTokenSet(ws, shot.speaker)) tokens.add(t);
    }
    if (shot.speakerAssetId) {
      for (const t of entityTokenSet(ws, shot.speakerAssetId)) tokens.add(t);
    }
    const primaryName =
      shot.speaker.trim() ||
      (shot.speakerAssetId ? displayEntity(ws, shot.speakerAssetId) : "");
    if (primaryName) {
      segments.push({ primaryName, tokens, text: primaryText });
    }
  }
  for (const turn of shot.dialogueTurns ?? []) {
    if (!turn.text.trim()) continue;
    const tokens = new Set<string>();
    if (turn.speaker.trim()) {
      for (const t of entityTokenSet(ws, turn.speaker)) tokens.add(t);
    }
    if (turn.speakerAssetId) {
      for (const t of entityTokenSet(ws, turn.speakerAssetId)) tokens.add(t);
    }
    const primaryName =
      turn.speaker.trim() ||
      (turn.speakerAssetId ? displayEntity(ws, turn.speakerAssetId) : "");
    if (primaryName) {
      segments.push({ primaryName, tokens, text: turn.text });
    }
  }
  return segments;
}

export function evaluateStoryFactConflicts(
  ws: ProjectWorkspace,
  shot: Shot,
  projection: StoryFactProjection,
  acknowledgedExceptions: ReadonlyArray<StoryFactExceptionAck>,
): StoryFactConflict[] {
  const ackByKey = new Map(acknowledgedExceptions.map((ack) => [ack.conflictKey, ack]));
  const conflicts: StoryFactConflict[] = [];
  const seenKeys = new Set<string>();

  const pushConflict = (
    conflict: Omit<StoryFactConflict, "acknowledged" | "acknowledgedReason">,
  ) => {
    if (seenKeys.has(conflict.key)) return;
    seenKeys.add(conflict.key);
    const ack = ackByKey.get(conflict.key);
    conflicts.push({
      ...conflict,
      acknowledged: Boolean(ack),
      ...(ack ? { acknowledgedReason: ack.reason } : {}),
    });
  };

  // 1. Prop possession checks against continuityIn.propHolders and bound props
  const continuityIn = resolveShotContinuityPlan(shot)?.continuityIn;
  for (const obs of continuityIn?.propHolders ?? []) {
    const matchedProp = projection.props.find((prop) => entitiesMatch(ws, prop.object, obs.propName));
    if (!matchedProp) continue;
    const propLabel = displayEntity(ws, matchedProp.object);
    if (matchedProp.status === "conflict") {
      pushConflict({
        key: `prop:${matchedProp.object}:projection_conflict`,
        kind: "projection_conflict",
        summary: `道具「${propLabel}」在分支「${projection.branch}」投影中存在持有冲突：${matchedProp.conflictNote ?? "请核对交接记录"}（${formatProvenanceShort(ws, matchedProp.provenance)}）。`,
        expected: "无冲突持有链",
        actual: obs.holder,
        provenance: matchedProp.provenance,
      });
      continue;
    }
    if (matchedProp.status === "known" && matchedProp.holder) {
      const expectedHolder = displayEntity(ws, matchedProp.holder);
      if (!entitiesMatch(ws, matchedProp.holder, obs.holder)) {
        pushConflict({
          key: `prop:${matchedProp.object}:holder`,
          kind: "prop_holder",
          summary: `道具「${propLabel}」持有人冲突：按投影应由「${expectedHolder}」持有（${formatProvenanceShort(ws, matchedProp.provenance)}），当前镜头入态写为「${obs.holder}」。`,
          expected: expectedHolder,
          actual: obs.holder,
          provenance: matchedProp.provenance,
        });
      } else if (
        matchedProp.hand !== "unknown" &&
        obs.hand &&
        obs.hand !== "unknown" &&
        obs.hand !== matchedProp.hand
      ) {
        pushConflict({
          key: `prop:${matchedProp.object}:hand`,
          kind: "prop_holder",
          summary: `道具「${propLabel}」持握手别冲突：按投影应为 ${matchedProp.hand}（${formatProvenanceShort(ws, matchedProp.provenance)}），当前镜头入态写为 ${obs.hand}。`,
          expected: matchedProp.hand,
          actual: obs.hand,
          provenance: matchedProp.provenance,
        });
      }
    }
  }

  for (const propId of shot.propAssetIds ?? []) {
    const matchedProp = projection.props.find((prop) => entitiesMatch(ws, prop.object, propId));
    if (!matchedProp) continue;
    const propLabel = displayEntity(ws, matchedProp.object);
    if (matchedProp.status === "conflict") {
      pushConflict({
        key: `prop:${matchedProp.object}:projection_conflict`,
        kind: "projection_conflict",
        summary: `本镜绑定道具「${propLabel}」在分支「${projection.branch}」投影中存在持有冲突（${formatProvenanceShort(ws, matchedProp.provenance)}）。`,
        expected: "有效持有链",
        actual: "投影冲突",
        provenance: matchedProp.provenance,
      });
    } else if (matchedProp.status === "known" && matchedProp.holder && shot.visualPrompt.trim()) {
      const expectedHolder = displayEntity(ws, matchedProp.holder);
      // Detect explicit prompt wording attributing prop possession to a different character
      for (const asset of ws.assets) {
        if (asset.kind !== "character") continue;
        if (entitiesMatch(ws, matchedProp.holder, asset.id)) continue;
        const holdPattern = new RegExp(
          `${asset.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[^。！？\\n]{0,8}(?:拿着|手持|握着|举着|掏出|拿出|递出)[^。！？\\n]{0,8}${propLabel.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`,
        );
        if (holdPattern.test(shot.visualPrompt)) {
          pushConflict({
            key: `prop:${matchedProp.object}:holder`,
            kind: "prop_holder",
            summary: `镜头画面描述「${asset.name}」持有「${propLabel}」，但按分支「${projection.branch}」投影当前持有人应为「${expectedHolder}」（${formatProvenanceShort(ws, matchedProp.provenance)}）。`,
            expected: expectedHolder,
            actual: asset.name,
            provenance: matchedProp.provenance,
          });
          break;
        }
      }
    }
  }

  // 2. Character dialogue knowledge checks (detects speaking about facts the speaker does not truthfully know, including lies)
  const subjectsMap = new Map<string, typeof projection.knowledge>();
  for (const entry of projection.knowledge) {
    if (entry.subject.trim().length < 2) continue;
    const list = subjectsMap.get(entry.subject) ?? [];
    list.push(entry);
    subjectsMap.set(entry.subject, list);
  }

  const speakers = collectShotSpeakers(ws, shot);
  for (const segment of speakers) {
    for (const [subject, entries] of subjectsMap.entries()) {
      if (!segment.text.includes(subject)) continue;
      const speakerEntries = entries.filter((entry) =>
        [...segment.tokens].some((tok) => entitiesMatch(ws, entry.character, tok)),
      );
      if (speakerEntries.some((entry) => entry.knowsTruth)) {
        continue;
      }
      const deceivedEntry = speakerEntries.find((entry) => entry.status === "deceived");
      if (deceivedEntry) {
        pushConflict({
          key: `knowledge:${segment.primaryName}:${subject}`,
          kind: "character_knowledge",
          summary: `角色「${segment.primaryName}」在台词中提及「${subject}」，但按分支「${projection.branch}」时间点投影该角色仅听过谎言、知情未成立（${formatProvenanceShort(ws, deceivedEntry.provenance)}）。`,
          expected: "未获知真相（曾被欺骗）",
          actual: `台词提及「${subject}」`,
          provenance: deceivedEntry.provenance,
        });
      } else {
        const refEntry = entries.find((entry) => entry.knowsTruth) ?? entries[0]!;
        pushConflict({
          key: `knowledge:${segment.primaryName}:${subject}`,
          kind: "character_knowledge",
          summary: `角色「${segment.primaryName}」在台词中提及「${subject}」，但按分支「${projection.branch}」时间点投影该角色尚未获知该事实（参考出处：${formatProvenanceShort(ws, refEntry.provenance)}）。`,
          expected: "角色未知情",
          actual: `台词提及「${subject}」`,
          provenance: refEntry.provenance,
        });
      }
    }
  }

  return conflicts;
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
