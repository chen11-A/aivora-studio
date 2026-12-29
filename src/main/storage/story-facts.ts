import { createHash, randomUUID } from "node:crypto";
import { storyVisualSource } from "../../shared/story-fact-evidence";
import { resolveConfinedMediaPath } from "../media/media-protocol";
import { sha256FileSyncChunked } from "./cas-file";
import type { ProjectWorkspace } from "../../shared/types/domain";
import {
  StoryFactEventPayloadSchema,
  StoryFactInputSchema,
  type StoryFactEvent,
  type StoryFactEventPayload,
  type StoryFactProjection,
  type StoryFactRawInput,
} from "../../shared/types/story-facts";
import type { ProjectStore } from "./project-store";
import type { SqliteDriver } from "./sqlite-driver";
import { projectStoryFacts } from "./story-fact-projection";

type StoryFactRow = {
  id: string;
  project_id: string;
  branch: string;
  story_order: number;
  event_json: string;
  source_digest: string;
  created_at: string;
  superseded_by: string | null;
};

function hasTable(db: SqliteDriver, name: string): boolean {
  return Boolean(
    db.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?", name),
  );
}

/**
 * Computes a narrative-only provenance digest from the referenced episode, scene, shot text,
 * and entity names/descriptions. Only observations explicitly based on a selected
 * visual take also bind its ID, file bytes and trim window.
 */
export function computeStoryFactSourceDigest(
  ws: ProjectWorkspace,
  payload: StoryFactEventPayload,
  fileHashes = new Map<string, string>(),
): string | null {
  const episode = ws.episodes.find((item) => item.id === payload.sourceEpisodeId);
  if (!episode) return null;
  const scene = payload.sourceSceneId
    ? ws.scenes.find(
        (item) => item.id === payload.sourceSceneId && item.episodeId === episode.id,
      )
    : null;
  if (payload.sourceSceneId && !scene) return null;
  const shot = payload.sourceShotId
    ? ws.shots.find(
        (item) => item.id === payload.sourceShotId && item.episodeId === episode.id,
      )
    : null;
  if (payload.sourceShotId && (!shot || (scene && shot.sceneId !== scene.id))) return null;

  if (payload.basis === "adopted") {
    const source = storyVisualSource(ws, payload.sourceShotId);
    if (!source || source.proof.sourceTakeId !== payload.sourceTakeId ||
        source.proof.sourceTakeSha256 !== payload.sourceTakeSha256 ||
        source.proof.sourceWindow !== payload.sourceWindow) return null;
    try {
      const file = resolveConfinedMediaPath(ws.dirPath, source.take.mediaPath);
      if (!file) return null;
      const observed = fileHashes.get(file) ?? sha256FileSyncChunked(file);
      fileHashes.set(file, observed);
      if (observed !== source.proof.sourceTakeSha256.toLowerCase()) return null;
    } catch {
      return null;
    }
  } else if (payload.sourceTakeId || payload.sourceTakeSha256 || payload.sourceWindow !== undefined) {
    return null;
  }

  const entityTokens = [
    payload.object,
    payload.holder,
    payload.fromHolder,
    ...payload.knowers,
  ].filter(Boolean);
  const referencedAssets = ws.assets
    .filter((asset) => entityTokens.includes(asset.id) || entityTokens.includes(asset.name))
    .map(({ id, kind, name, description }) => ({ id, kind, name, description }))
    .sort((a, b) => a.id.localeCompare(b.id));

  return createHash("sha256")
    .update(
      JSON.stringify({
        sourceEpisodeId: episode.id,
        episodeTitle: episode.title,
        scriptText: episode.scriptText,
        sourceSceneId: scene?.id ?? null,
        sceneTitle: scene?.title ?? "",
        sceneSummary: scene?.summary ?? "",
        sourceShotId: shot?.id ?? null,
        shotVisualPrompt: shot?.visualPrompt ?? "",
        shotDialogue: shot?.dialogue ?? "",
        shotSubtitle: shot?.subtitle ?? "",
        shotSpeaker: shot?.speaker ?? "",
        evidence: payload.evidence,
        referencedAssets,
        ...(payload.basis && {
          basis: payload.basis, sourceTakeId: payload.sourceTakeId, sourceTakeSha256: payload.sourceTakeSha256,
          sourceWindow: payload.sourceWindow, speakerAssetId: shot?.speakerAssetId,
          turns: shot?.dialogueTurns?.map(t => [t.speakerAssetId, t.speaker, t.text]),
        }),
      }),
    )
    .digest("hex");
}

function validateEventSemantics(payload: StoryFactEventPayload): void {
  switch (payload.kind) {
    case "truth":
      if (!payload.subject || payload.knowers.length || payload.holder || payload.fromHolder ||
          payload.object || payload.hand !== "unknown") {
        throw new Error("故事真相须填写主题。请另记角色知情或道具交接，不能由真相推定。");
      }
      return;
    case "possession":
      if (!payload.object.trim() || !payload.holder.trim()) {
        throw new Error("持有事件须指定道具（object）与持有人（holder）。");
      }
      return;
    case "handover":
      if (!payload.object.trim() || !payload.fromHolder.trim() || !payload.holder.trim()) {
        throw new Error("转手事件须指定道具（object）、交出人（fromHolder）与接收人（holder）。");
      }
      return;
    case "return":
      if (!payload.object.trim() || !payload.fromHolder.trim() || !payload.holder.trim()) {
        throw new Error("归还事件须指定道具（object）、归还人（fromHolder）与接收人（holder）。");
      }
      return;
    case "knowledge":
      if (!payload.subject.trim() || payload.knowers.length === 0) {
        throw new Error("知情事件须指定事实主题（subject）与至少一位知情角色（knowers）。");
      }
      return;
    case "lie":
      if (!payload.subject.trim() || payload.knowers.length === 0) {
        throw new Error("谎言事件须指定谎言主题（subject）与至少一位受众角色（knowers）。");
      }
      return;
    case "flashback":
      if (!payload.subject.trim() && !payload.object.trim()) {
        throw new Error("闪回事件须指定事实主题（subject）或道具（object）。");
      }
      return;
  }
}

function characterId(ws: ProjectWorkspace, token: string): string | null {
  const characters = ws.assets.filter(a => a.kind === "character");
  if (characters.some(a => a.id === token)) return token;
  const matches = characters.filter(a => a.name === token);
  return matches.length > 1 ? null : matches[0]?.id ?? token;
}

function ambiguousCharacter(ws: ProjectWorkspace, payload: StoryFactEventPayload) {
  return [payload.holder, payload.fromHolder, ...payload.knowers]
    .find(token => token && characterId(ws, token) === null);
}

function propId(ws: ProjectWorkspace, token: string) {
  const props = ws.assets.filter(a => a.kind === "prop");
  if (props.some(a => a.id === token)) return token;
  const matches = props.filter(a => a.name === token);
  return matches.length > 1 ? null : matches[0]?.id ?? token;
}

function ambiguousProp(ws: ProjectWorkspace, payload: StoryFactEventPayload) {
  return ["possession", "handover", "return"].includes(payload.kind) && propId(ws, payload.object) === null;
}

function parseRow(ws: ProjectWorkspace, row: StoryFactRow, hashes: Map<string, string>): StoryFactEvent {
  const payload = StoryFactEventPayloadSchema.parse(JSON.parse(row.event_json));
  const currentDigest = computeStoryFactSourceDigest(ws, payload, hashes);
  return {
    id: row.id,
    projectId: row.project_id,
    branch: row.branch,
    storyOrder: row.story_order,
    event: payload,
    sourceDigest: row.source_digest,
    stale: currentDigest === null || currentDigest !== row.source_digest || Boolean(ambiguousCharacter(ws, payload)) || ambiguousProp(ws, payload),
    createdAt: row.created_at,
    supersededBy: row.superseded_by,
  };
}

function listInDb(
  db: SqliteDriver,
  ws: ProjectWorkspace,
  branch: string,
  beforeOrder?: number | null,
): StoryFactProjection {
  if (!hasTable(db, "story_fact_events")) {
    return projectStoryFacts({
      projectId: ws.project.id,
      branch,
      allActiveEvents: [],
      history: [],
      beforeOrder,
    });
  }
  const rows = db.all<StoryFactRow>(
    `SELECT id, project_id, branch, story_order, event_json, source_digest, created_at, superseded_by
     FROM story_fact_events
     WHERE project_id = ? AND branch = ?
     ORDER BY story_order ASC, created_at ASC, id ASC`,
    ws.project.id,
    branch,
  );
  const hashes = new Map<string, string>();
  const parsed = rows.map((row) => parseRow(ws, row, hashes));
  const active = parsed.filter((item) => !item.supersededBy);
  const history = parsed.filter((item) => Boolean(item.supersededBy));
  return projectStoryFacts({
    projectId: ws.project.id,
    branch,
    allActiveEvents: active,
    history,
    beforeOrder,
    resolveCharacter: token => characterId(ws, token) ?? token,
    resolveProp: token => propId(ws, token) ?? token,
  });
}

export function listStoryFactBranches(projects: ProjectStore, projectId: string): string[] {
  return projects.withProjectDb(projectId, (db) => {
    if (!hasTable(db, "story_fact_events")) return ["主线"];
    const rows = db.all<{ branch: string }>(
      "SELECT DISTINCT branch FROM story_fact_events WHERE project_id = ? ORDER BY branch ASC",
      projectId,
    );
    const branches = rows.map((row) => row.branch);
    return branches.length > 0 ? branches : ["主线"];
  });
}

export function listStoryFacts(
  projects: ProjectStore,
  projectId: string,
  branch: string,
  options?: { beforeOrder?: number | null; workspace?: ProjectWorkspace },
): StoryFactProjection {
  const cleanBranch = branch.trim();
  if (!cleanBranch || cleanBranch.length > 80) {
    throw new Error("请指定有效的故事分支名称。");
  }
  if (
    options?.beforeOrder !== undefined &&
    options.beforeOrder !== null &&
    (!Number.isInteger(options.beforeOrder) || options.beforeOrder < 0)
  ) {
    throw new Error("时间点 beforeOrder 须为非负整数。");
  }
  const ws = options?.workspace ?? projects.openProject(projectId);
  if (ws.project.id !== projectId) {
    throw new Error("作品事实快照归属不匹配。");
  }
  return projects.withProjectDb(projectId, (db) =>
    listInDb(db, ws, cleanBranch, options?.beforeOrder ?? null),
  );
}

export function appendStoryFact(
  projects: ProjectStore,
  raw: StoryFactRawInput,
): StoryFactProjection {
  const input = StoryFactInputSchema.parse(raw);
  validateEventSemantics(input.event);

  const ws = projects.openProject(input.projectId);
  const e = input.event;
  if (ambiguousProp(ws, e)) throw new Error("道具有重名，请指定对应的道具资产 ID。");
  const ambiguous = ambiguousCharacter(ws, e);
  if (ambiguous) throw new Error(`角色「${ambiguous}」有重名，请指定对应的角色资产 ID。`);
  if (e.kind === "character_emotion" || e.kind === "character_relation") {
    if (e.knowers.length || e.hand !== "unknown") throw new Error("情绪和关系事件不能混入手别或知情人。");
    const relation = e.kind === "character_relation";
    if (!relation && e.fromHolder) throw new Error("角色情绪只允许一个主体。");
    if (!e.subject || !e.object) throw new Error("须指定情绪或关系维度与当前状态。");
    for (const id of relation ? [e.holder, e.fromHolder] : [e.holder]) {
      if (!ws.assets.some(a => a.kind === "character" && a.id === id)) throw new Error("请选择当前作品内的角色。");
    }
    if (relation && e.fromHolder === e.holder) throw new Error("人物关系须指定两个不同角色。");
  }
  const episode = ws.episodes.find((item) => item.id === input.event.sourceEpisodeId);
  if (!episode) {
    throw new Error("来源分集不存在于当前作品。");
  }
  let resolvedSceneId = input.event.sourceSceneId ?? null;
  if (input.event.sourceShotId) {
    const shot = ws.shots.find(
      (item) => item.id === input.event.sourceShotId && item.episodeId === episode.id,
    );
    if (!shot) {
      throw new Error("来源镜头不属于所选分集。");
    }
    if (resolvedSceneId && resolvedSceneId !== shot.sceneId) {
      throw new Error("来源场次与来源镜头不一致。");
    }
    resolvedSceneId = shot.sceneId;
  } else if (resolvedSceneId) {
    const scene = ws.scenes.find(
      (item) => item.id === resolvedSceneId && item.episodeId === episode.id,
    );
    if (!scene) {
      throw new Error("来源场次不属于所选分集。");
    }
  }

  const normalizedPayload: StoryFactEventPayload = {
    ...input.event,
    sourceSceneId: resolvedSceneId,
  };
  const digest = computeStoryFactSourceDigest(ws, normalizedPayload);
  if (!digest) {
    throw new Error(e.basis === "adopted"
      ? "请重新核对来源镜头的已采用画面、文件与裁点。候选或已弃用版本不能作为依据。"
      : "无法核对来源出处，只有已采用画面可以绑定素材版本。");
  }

  return projects.withProjectDb(input.projectId, (db) =>
    db.transaction(() => {
      const id = `fact_${randomUUID()}`;
      const createdAt = new Date().toISOString();
      if (input.supersedesId) {
        const previous = db.get<{ story_order: number; event_json: string }>(
          `SELECT story_order, event_json FROM story_fact_events
           WHERE id = ? AND project_id = ? AND branch = ? AND superseded_by IS NULL`,
          input.supersedesId,
          input.projectId,
          input.branch,
        );
        if (!previous || previous.story_order !== input.storyOrder) {
          throw new Error("原事件不存在或已被修订；修订须保持同一分支与故事顺序。");
        }
        if (e.basis === "inference" &&
            StoryFactEventPayloadSchema.parse(JSON.parse(previous.event_json)).basis !== "inference") {
          throw new Error("推断请另记一条，不可替换已确认的事实。");
        }
        db.run(
          "UPDATE story_fact_events SET superseded_by = ? WHERE id = ?",
          id,
          input.supersedesId,
        );
      } else {
        const existing = db.get<{ id: string }>(
          `SELECT id FROM story_fact_events
           WHERE project_id = ? AND branch = ? AND story_order = ? AND superseded_by IS NULL`,
          input.projectId,
          input.branch,
          input.storyOrder,
        );
        if (existing) {
          throw new Error(`分支「${input.branch}」的故事顺序 ${input.storyOrder} 已有活跃事件，请改用修订或使用新顺序。`);
        }
      }
      db.run(
        `INSERT INTO story_fact_events (
           id, project_id, branch, story_order, event_json, source_digest, created_at, superseded_by
         ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL)`,
        id,
        input.projectId,
        input.branch,
        input.storyOrder,
        JSON.stringify(normalizedPayload),
        digest,
        createdAt,
      );
      return listInDb(db, ws, input.branch, null);
    }),
  );
}
