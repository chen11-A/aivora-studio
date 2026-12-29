import type { Job, ProjectWorkspace, Shot, StageId } from "@shared/types/domain";

export type TaskAddress = {
  projectId: string;
  episodeId: string | null;
  stage: StageId;
  shotId: string | null;
  assetId?: string;
  tab?: "subtitle" | "audio" | "video" | "export";
  offsetSec?: number;
  /** When a dissolve or pinned inspector gives two distinct targets, preserve both. */
  cursorShotId?: string;
  turnId?: string;
  takeId?: string;
  episodeCue?: { id: string; startSec: number; endSec: number; text: string };
};

export function issueTargetLabel(shotId: string, index: number): string {
  if (shotId === "__script_stale__") return "剧本";
  if (shotId === "__episode_srt_stale__") return "整集字幕";
  return index > 0 ? "第 " + index + " 镜" : "原镜头";
}

export function issueAddress(projectId: string, episodeId: string, shotId: string): TaskAddress {
  const episode = { projectId, episodeId, shotId: null };
  if (shotId === "__script_stale__") return { ...episode, stage: "script" };
  if (shotId === "__episode_srt_stale__") return { ...episode, stage: "editor", tab: "subtitle" };
  return { ...episode, stage: "storyboard", shotId };
}

export function addressProblem(ws: ProjectWorkspace, dest: TaskAddress): string | null {
  if (dest.projectId !== ws.project.id) return "任务所属作品已切换。";
  if (dest.episodeId !== null && !ws.episodes.some(ep => ep.id === dest.episodeId && ep.projectId === dest.projectId))
    return "原分集已删除或不属于当前作品。";
  if (!dest.episodeId && !dest.assetId && (dest.shotId || dest.tab)) return "无法核对原分集。";
  if (dest.episodeCue) {
    const target = dest.episodeCue;
    const cues = ws.episodes.find(ep => ep.id === dest.episodeId)?.subtitleCues?.filter(item => item.id === target.id);
    if (cues?.length !== 1 || !cues[0] || cues[0].startSec !== target.startSec || cues[0].endSec !== target.endSec || cues[0].text !== target.text)
      return "原字幕已删除或修改，请重新选择。";
  }
  if (dest.stage === "delivery" && ws.episodes.length < 2) return "分集数量已变化，请从剪辑页打开单集导出。";
  if (dest.assetId && !ws.assets.some(a => a.id === dest.assetId && a.projectId === dest.projectId && a.kind !== "music"))
    return "原角色或场景已移除。";
  for (const id of [dest.shotId, dest.cursorShotId]) {
    if (id != null && !ws.shots.some(s => s.id === id && s.episodeId === dest.episodeId))
      return "原镜头已删除或不属于任务所在分集。";
  }
  return null;
}

type Route = { label: string; address: TaskAddress };
type TargetResult = { routes: Route[]; reason?: string };
const blocked = (reason: string): TargetResult => ({ routes: [], reason });

// Match by original job, selected take, stable turn ID and current words. A list position,
// speaker name or duplicate phrase alone cannot identify a line.
function speechRoutes(ws: ProjectWorkspace, job: Job, shot: Shot, base: TaskAddress): Route[] {
  if (job.kind !== "speech" || !shot.selectedSpeechTakeId || shot.audioMode === "native_dialogue") return [];
  const take = ws.takes.find(t => t.kind === "speech" && t.id === shot.selectedSpeechTakeId && t.shotId === shot.id && t.jobId === job.id);
  if (!take?.promptSnapshot.startsWith("[speech-v3]")) return [];
  try {
    const items = JSON.parse(take.promptSnapshot.slice("[speech-v3]".length)) as Array<{
      id: string; text: string; speaker: string; speakerAssetId: string;
      timing?: { turnId: string; startSec: number; endSec: number };
    }>;
    if (!Array.isArray(items) || !items.length || items.length !== shot.dialogueTurns?.length ||
      new Set(items.map(row => row.id)).size !== items.length) return [];
    const matches = items.every((row, index) => {
      const turn = shot.dialogueTurns?.[index];
      return row.id && turn?.id === row.id && turn.text.trim() === row.text && turn.speaker.trim() === row.speaker &&
        (!turn.speakerAssetId || turn.speakerAssetId === row.speakerAssetId);
    });
    if (!matches) return [];
    const trimStart = shot.speechOffsetSec ?? 0;
    return items.flatMap((row, i) => {
      const cue = row.timing;
      if (!cue || cue.turnId !== row.id || !Number.isFinite(cue.startSec) || !Number.isFinite(cue.endSec) || cue.startSec < 0) return [];
      const start = Math.max(trimStart, cue.startSec);
      if (Math.min(cue.endSec, shot.speechTrimEndSec ?? Infinity) - start < 0.05) return [];
      const offsetSec = start - trimStart;
      return [{ label: "第 " + (i + 1) + " 句 · 镜内 " + offsetSec.toFixed(2) + " 秒",
        address: { ...base, stage: "editor" as const, tab: "subtitle" as const, turnId: row.id, takeId: take.id, offsetSec } }];
    });
  } catch { return []; }
}

export function jobTargets(ws: ProjectWorkspace, job: Job): TargetResult {
  if (job.projectId !== ws.project.id) return blocked("任务所属作品已切换。");
  let origin: { projectId: string; episodeId: string | null; shotId: string | null; kind: string; assetId: string | null } | undefined;
  try { origin = JSON.parse(job.providerSnapshot || "{}").taskOrigin; }
  catch { return blocked("原任务来源损坏，无法定位。"); }
  if (origin !== undefined && (!origin || origin.projectId !== job.projectId || origin.kind !== job.kind || origin.shotId !== job.shotId))
    return blocked("原任务来源与当前记录不符。");
  const base = { projectId: job.projectId, shotId: job.shotId };
  if (origin?.assetId != null) {
    if (!origin.assetId || job.shotId || job.kind !== "image" || origin.episodeId !== null) return blocked("素材定位信息有冲突。");
    const address: TaskAddress = { ...base, episodeId: null, stage: "cast", assetId: origin.assetId };
    const problem = addressProblem(ws, address);
    return problem ? blocked(problem) : { routes: [{ address, label: "定位素材" }] };
  }
  // Imported jobs without a shot may carry a verified episode. Never infer it from the open tab.
  if (!job.shotId) {
    if (!origin?.episodeId || (job.kind !== "export" && job.kind !== "director_split"))
      return blocked("缺少任务原始定位信息。");
    const address: TaskAddress = { ...base, episodeId: origin.episodeId, ...(job.kind === "director_split"
      ? { stage: "script" } : ws.episodes.length > 1 ? { stage: "delivery" } : { stage: "editor", tab: "export" }) };
    const problem = addressProblem(ws, address);
    return problem ? blocked(problem) : { routes: [{ address, label: job.kind === "export" ? "定位交付" : "定位剧本" }] };
  }
  const shots = ws.shots.filter(s => s.id === job.shotId);
  const shot = shots[0];
  if (!shot || shots.length !== 1) return blocked("原镜头已删除或归属不明确。");
  if (origin && (!origin.episodeId || origin.episodeId !== shot.episodeId)) return blocked("镜头已不在原分集，无法定位。");
  const address: TaskAddress = { ...base, episodeId: shot.episodeId, stage: "storyboard" };
  const problem = addressProblem(ws, address);
  if (problem) return blocked(problem);
  return {
    routes: [
      { label: origin ? "定位镜头" : "按现有镜头定位", address },
      { label: "查看字幕", address: { ...address, stage: "editor", tab: "subtitle" } },
      ...speechRoutes(ws, job, shot, address),
    ],
    reason: !origin ? "旧记录未保存原分集，仅按当前唯一镜头 ID 定位。" : undefined,
  };
}
