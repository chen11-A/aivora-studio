import { createHash, randomUUID } from "node:crypto";
import { StoryFactInputSchema, type StoryFactEvent, type StoryFactInput, type StoryFactProjection } from "../../shared/types/story-facts";
import type { ProjectWorkspace } from "../../shared/types/domain";
import type { ProjectStore } from "./project-store";
import type { SqliteDriver } from "./sqlite-driver";
import { projectStoryFacts } from "./story-fact-projection";

function sourceDigest(ws: ProjectWorkspace, event: StoryFactInput): string | null {
  const episode = ws.episodes.find((item) => item.id === event.episodeId);
  const shot = ws.shots.find((item) => item.id === event.shotId && item.episodeId === event.episodeId);
  if (!episode || !shot) return null;
  const ids = [event.propId, event.fromCharacterId, event.toCharacterId, event.subjectCharacterId].filter(Boolean);
  const assets = ws.assets.filter((asset) => ids.includes(asset.id)).map(({ id, kind, name, description, updatedAt }) => ({ id, kind, name, description, updatedAt })).sort((a, b) => a.id.localeCompare(b.id));
  return createHash("sha256").update(JSON.stringify({ script: episode.scriptText, shot, assets })).digest("hex");
}

function listInDb(db: SqliteDriver, ws: ProjectWorkspace, branch: string): StoryFactProjection {
  const rows = db.all<{ id: string; event_json: string; source_digest: string; created_at: string; superseded_by: string | null }>(
    "SELECT id, event_json, source_digest, created_at, superseded_by FROM story_fact_events WHERE project_id = ? AND branch = ? ORDER BY story_order, created_at, id", ws.project.id, branch,
  );
  const parse = (row: typeof rows[number]): StoryFactEvent => {
    const event = StoryFactInputSchema.parse({ ...JSON.parse(row.event_json), projectId: ws.project.id });
    const characterIds = [event.fromCharacterId, event.toCharacterId, event.subjectCharacterId].filter((id): id is string => Boolean(id));
    const missingCharacter = characterIds.some((id) => !ws.assets.some((asset) => asset.id === id && asset.kind === "character"));
    const missingProp = Boolean(event.propId && !ws.assets.some((asset) => asset.id === event.propId && asset.kind === "prop"));
    return { ...event, id: row.id, sourceDigest: row.source_digest, stale: missingCharacter || missingProp || sourceDigest(ws, event) !== row.source_digest, createdAt: row.created_at };
  };
  const projection = projectStoryFacts(rows.filter((row) => !row.superseded_by).map(parse));
  projection.history = rows.filter((row) => row.superseded_by).map((row) => ({ ...parse(row), supersededBy: row.superseded_by! }));
  return projection;
}

export function listStoryFacts(projects: ProjectStore, projectId: string, branch: string, workspace?: ProjectWorkspace): StoryFactProjection {
  const cleanBranch = branch.trim();
  if (!cleanBranch || cleanBranch.length > 80) throw new Error("请指定故事分支");
  const ws = workspace ?? projects.openProject(projectId);
  if (ws.project.id !== projectId) throw new Error("作品事实快照归属不匹配");
  return projects.withProjectDb(projectId, (db) => listInDb(db, ws, cleanBranch));
}

export function appendStoryFact(projects: ProjectStore, raw: StoryFactInput): StoryFactProjection {
  const input = StoryFactInputSchema.parse(raw);
  const ws = projects.openProject(input.projectId);
  const episode = ws.episodes.find((item) => item.id === input.episodeId);
  const shot = ws.shots.find((item) => item.id === input.shotId && item.episodeId === input.episodeId);
  if (!episode || !shot) throw new Error("来源镜头不属于所选分集");
  if (![episode.scriptText, shot.visualPrompt, shot.dialogue, shot.subtitle].some((text) => text.includes(input.evidence))) throw new Error("出处须逐字存在于来源剧本或镜头文本中");
  const isProp = ["observe_prop", "transfer_prop", "unknown_prop"].includes(input.kind);
  const isEmotion = input.kind === "character_emotion";
  const isRelation = input.kind === "character_relation";
  const isCharacter = (id: string | null) => id === null || ws.assets.some((asset) => asset.id === id && asset.kind === "character");
  if (!isCharacter(input.fromCharacterId) || !isCharacter(input.toCharacterId) || !isCharacter(input.subjectCharacterId)) throw new Error("角色 ID 不属于当前作品角色素材");
  if (isProp && !ws.assets.some((asset) => asset.id === input.propId && asset.kind === "prop")) throw new Error("请选择当前作品的道具素材");
  if (input.kind === "observe_prop" && (!input.toCharacterId || !input.toHand || input.toHand === "unknown")) throw new Error("已知持有须指定角色与手别；未知请选未知事件");
  if (input.kind === "transfer_prop" && (!input.fromCharacterId || !input.toCharacterId || !input.fromHand || !input.toHand || input.fromHand === "unknown" || input.toHand === "unknown")) throw new Error("交接须指定双方及手别");
  if (input.kind === "unknown_prop" && (input.fromCharacterId || input.toCharacterId || input.fromHand || input.toHand)) throw new Error("未知持有不能同时声明持有人或手别");
  if (isProp && (input.subjectCharacterId || input.factKey || input.factValue)) throw new Error("道具事件不能混入角色知情字段");
  if (isEmotion) {
    if (input.propId || input.fromCharacterId || input.toCharacterId || input.fromHand || input.toHand) throw new Error("角色情绪事件不能混入道具字段");
    if (!input.subjectCharacterId || !(input.stateLabel?.trim() || input.factKey.trim())) throw new Error("角色情绪事件须指定角色与情绪状态");
  } else if (isRelation) {
    if (input.propId || input.fromHand || input.toHand || input.subjectCharacterId) throw new Error("人物关系事件不能混入道具或手别字段");
    if (!input.fromCharacterId || !input.toCharacterId || input.fromCharacterId === input.toCharacterId) throw new Error("人物关系事件须指定两个不同角色");
    if (!input.factKey.trim() || !input.stateLabel?.trim()) throw new Error("人物关系事件须指定关系维度与当前状态");
  } else if (!isProp) {
    if (input.propId || input.fromCharacterId || input.toCharacterId || input.fromHand || input.toHand) throw new Error("知识事件不能混入道具交接字段");
    if (input.kind === "world_fact" && input.subjectCharacterId) throw new Error("世界事实不能指定角色视角");
    if (!input.factKey || !input.factValue || (input.kind === "character_belief" && !input.subjectCharacterId)) throw new Error("事实须指定命题、取值及角色视角");
  }
  const digest = sourceDigest(ws, input)!;
  return projects.withProjectDb(input.projectId, (db) => db.transaction(() => {
    const beforeConflicts = new Set(listInDb(db, ws, input.branch).props.filter((prop) => prop.status === "conflict").map((prop) => prop.propId));
    const id = `fact_${randomUUID()}`;
    const createdAt = new Date().toISOString();
    if (input.supersedesId) {
      const previous = db.get<{ story_order: number }>("SELECT story_order FROM story_fact_events WHERE id = ? AND project_id = ? AND branch = ? AND superseded_by IS NULL", input.supersedesId, input.projectId, input.branch);
      if (!previous || previous.story_order !== input.storyOrder) throw new Error("原事件已变化，请重新读取；修订须保留分支和故事顺序");
      db.run("UPDATE story_fact_events SET superseded_by = ? WHERE id = ?", id, input.supersedesId);
    } else if (db.get("SELECT id FROM story_fact_events WHERE project_id = ? AND branch = ? AND story_order = ? AND superseded_by IS NULL", input.projectId, input.branch, input.storyOrder)) throw new Error("此故事分支的事件顺序已占用");
    db.run("INSERT INTO story_fact_events (id, project_id, branch, story_order, event_json, source_digest, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)", id, input.projectId, input.branch, input.storyOrder, JSON.stringify(input), digest, createdAt);
    const projection = listInDb(db, ws, input.branch);
    if (projection.props.some((prop) => prop.status === "conflict" && (prop.sourceId === id || prop.propId === input.propId || !beforeConflicts.has(prop.propId)))) throw new Error("事件与已有持有人或手别冲突，请先核对交接及故事顺序");
    return projection;
  }));
}
