import { z } from "zod";
import { episodeSubtitleCutDigest, isEpisodeSubtitleTrackStale } from "./episode-subtitle-track";
import { estimateEpisodeNominalDurationSec } from "./media-selection";
import { isEpisodeFrozen } from "./rework-impact";
import { deterministicDigestHex } from "./script-sync";
import { ShotSeamTypeSchema, type ProjectWorkspace, type Shot, type ShotSeamType } from "./types/domain";

const id = z.string().min(1).max(200);
const edge = z.object({
  shotId: id, nextId: id, from: ShotSeamTypeSchema, to: ShotSeamTypeSchema,
}).strict();
export const batchTransitionSchema = z.object({
  projectId: id, episodeId: id, basis: id,
  changes: z.array(edge).min(1).max(500),
}).strict();
export type BatchTransition = z.infer<typeof batchTransitionSchema>;

export const transitionLabels: Record<ShotSeamType, string> = {
  cut: "直切", dissolve: "叠化", dip_to_black: "淡黑", tail_match: "尾帧匹配",
};

function episodeShots(ws: ProjectWorkspace, episodeId: string) {
  return ws.shots.filter(s => s.episodeId === episodeId).sort((a, b) => a.orderIndex - b.orderIndex);
}

// Exclude edit timestamps: an undo restoring the exact seam graph also restores its basis.
function basis(ws: ProjectWorkspace, episodeId: string, shots: Shot[]) {
  const episode = ws.episodes.find(e => e.id === episodeId);
  return deterministicDigestHex(JSON.stringify([
    ws.project.id, ws.dirPath, episodeId, episodeSubtitleCutDigest(ws, episodeId),
    episode?.subtitleCutDigest, episode?.subtitleCues, episode?.bgmCues,
    shots.map(s => [s.id, s.orderIndex, s.title, !!s.locked, s.seamTransitionType ?? "cut",
      s.seamTransitionSec ?? 0.4, s.audioJcutSec, s.seamSfxType, s.selectedSpeechTakeId,
      s.durationSec, s.trimInSec, s.trimOutSec, s.playbackRate, s.freezeTailSec]),
  ]));
}

function skip(shot: Shot, next?: Shot) {
  if (!next) return "本集末镜，无后续接缝";
  if (shot.locked || next.locked) return "接缝两侧存在锁定镜头";
  return "";
}

export function previewTransitions(ws: ProjectWorkspace, episodeId: string, selected: Set<string>, to: ShotSeamType) {
  const shots = episodeShots(ws, episodeId);
  const rows = shots.flatMap((shot, i) => {
    if (!selected.has(shot.id)) return [];
    const next = shots[i + 1];
    const from = shot.seamTransitionType ?? "cut";
    const reason = skip(shot, next) || (from === to ? "已是目标转场" : "");
    return [{ id: shot.id, title: shot.title, prevTitle: shots[i - 1]?.title, nextTitle: next?.title, from, to,
      duration: shot.seamTransitionSec ?? 0.4, reason,
      entry: !reason && next ? { shotId: shot.id, nextId: next.id, from, to } : null }];
  });
  const changes = rows.flatMap(r => r.entry ? [r.entry] : []);
  const request: BatchTransition = { projectId: ws.project.id, episodeId, changes, basis: basis(ws, episodeId, shots) };
  const ids = new Set(changes.map(c => c.shotId));
  const revised = (s: Shot) => ids.has(s.id) ? { ...s, seamTransitionType: to } : s;
  const nextWs = { ...ws, shots: ws.shots.map(revised) };
  const episode = ws.episodes.find(e => e.id === episodeId);
  const problem = ws.readOnlyReason || (isEpisodeFrozen(ws, episodeId) ? "本集已签核或交付，整批不可修改。"
    : rows.length !== selected.size || !episode ? "选择范围已改变，请重新选择。"
    : !changes.length ? "没有可修改的接缝。" : changes.length > 500 ? "每批最多修改 500 处接缝。" : "");
  return { rows, request, problem,
    before: estimateEpisodeNominalDurationSec(shots), after: estimateEpisodeNominalDurationSec(shots.map(revised)),
    subtitleCount: episode?.subtitleCues?.length ?? 0, staleSubtitles: isEpisodeSubtitleTrackStale(nextWs, episode),
  };
}

// Called from inside the write transaction, also during undo and redo.
export function validateTransitions(ws: ProjectWorkspace, input: BatchTransition) {
  if (ws.project.id !== input.projectId || !ws.episodes.some(e => e.projectId === input.projectId && e.id === input.episodeId))
    throw new Error("批改范围与当前作品不符。");
  if (ws.readOnlyReason || isEpisodeFrozen(ws, input.episodeId))
    throw new Error("本集已冻结或只读，未改动任何接缝。");
  const shots = episodeShots(ws, input.episodeId);
  if (basis(ws, input.episodeId, shots) !== input.basis)
    throw new Error("镜头、字幕或接缝已变化，请重新核对。");
  const transitions = new Map(input.changes.map(c => [c.shotId, c]));
  if (transitions.size !== input.changes.length) throw new Error("包含重复镜头。");
  for (const c of input.changes) {
    const i = shots.findIndex(s => s.id === c.shotId);
    const shot = shots[i];
    const next = shots[i + 1];
    if (!shot || !next || next.id !== c.nextId || skip(shot, next) ||
        c.from === c.to || (shot.seamTransitionType ?? "cut") !== c.from)
      throw new Error("存在无效、锁定或过期的转场，整批未写入。");
  }
  const revised = (s: Shot) => {
    const c = transitions.get(s.id);
    return c ? { ...s, seamTransitionType: c.to } : s;
  };
  const after = { ...ws, shots: ws.shots.map(revised) };
  return { ...input, basis: basis(after, input.episodeId, shots.map(revised)),
    changes: input.changes.map(c => ({ ...c, from: c.to, to: c.from })) };
}
