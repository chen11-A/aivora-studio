import type { ProjectContent } from "../core/types";
import type { ShotTake } from "../production/types";
import { assertWindowSourceAllowed, ticksPerFrame, type TimelineDocument } from "../timeline";
import { currentAssetCandidates, currentDirectorProposal, plannedReferencesCurrent } from "./validation";
import type { DirectorShot } from "./types";

type Content = ProjectContent<TimelineDocument>;
export interface RoomCutChoice {
  shotId: string;
  takeId: string;
  sha256: string;
  /** Omit to retain the complete registered interval. When supplied, the length must
   * equal the director plan. Offset is relative to this take, in project frames. */
  offsetFrames?: number;
}
export interface RoomCutCommand {
  type: "applyRoomCut";
  projectId: string;
  episodeId: string;
  proposalId: string;
  choices: RoomCutChoice[];
}
interface Option {
  take: ShotTake;
  name: string;
  sha256: string;
  frames: number;
}
export interface RoomRow {
  shot: DirectorShot;
  frames: number;
  options: Option[];
  excluded: string[];
  status: string;
}

function sourceIssue(content: Content, take: ShotTake, frameTick: number) {
  if (take.staleReason) return "回片过期";
  if (take.stageGuide) return "控制回片须按原绑定窗口单独复核";
  const asset = content.assets.find(a => a.id === take.assetId);
  if (!asset?.durationTick || asset.kind !== "video" || !asset.sha256 ||
      take.group && take.group.sourceSha256 !== asset.sha256) return "视频或来源摘要不符";
  if (take.sourceInTick < 0 || take.sourceOutTick > asset.durationTick ||
      take.sourceInTick >= take.sourceOutTick ||
      !Number.isSafeInteger(take.sourceInTick / frameTick) ||
      !Number.isSafeInteger(take.sourceOutTick / frameTick)) return "候选源区间未对齐项目帧格或超出原片";
  try {
    assertWindowSourceAllowed(content.film.revisionCards, take, content.assets, content.production.takes);
  } catch (error) {
    return error instanceof Error ? error.message : "候选判定失效";
  }
  return "";
}

export function roomCutInventory(content: Content) {
  const proposal = currentDirectorProposal(content.film);
  const episodeId = content.production.activeEpisodeId;
  if (!proposal || !episodeId) return;
  const shots = proposal.shots.filter(s => content.scenes.some(c => c.id === s.sceneId && c.episodeId === episodeId));
  if (!shots.length) return;
  const frameTick = ticksPerFrame(content.timeline.frameRate);
  const clips = content.timeline.tracks.find(t => t.kind === "video")?.clips ?? [];
  const existing = clips.map(c => shots.findIndex(s => s.id === (c.shotId ?? c.id)));
  const last = existing.at(-1);
  const refs = currentAssetCandidates(content.film);
  const rows: RoomRow[] = shots.map((shot, index) => {
    const selection = content.production.takeSelections.find(s => s.shotId === shot.id);
    const frames = shot.durationTick / frameTick;
    const options: Option[] = [];
    const excluded: string[] = [];
    let status = existing.includes(index) ? "保留原剪辑" : selection?.locked ? "已锁定" :
      selection?.takeId ? "已选版，未放入时间线" :
      !Number.isSafeInteger(frames) || frames < 1 ? "导演时长未对齐帧格" :
      !plannedReferencesCurrent(content.film, proposal, shot.id) ? "导演参考已更换" :
      content.production.subtitleDocuments.some(d => d.episodeId === episodeId &&
        d.document.lines.some(l => l.shotId === shot.id)) ? "已有字幕定位，请单独复核" : "";
    if (!status) {
      for (const take of content.production.takes) {
        if (take.shotId !== shot.id) continue;
        const issue = take.proposalId !== proposal.id || take.outlineId !== proposal.outlineId ||
          take.scriptRevision !== proposal.scriptRevision ? "旧稿" :
          take.referenceCandidateIds.some(id => !refs.some(c => c.id === id && shot.referenceEntityIds.includes(c.entityId)))
            ? "参考已更换" : sourceIssue(content, take, frameTick);
        if (issue) { excluded.push(take.id.slice(-8) + " · " + issue); continue; }
        const asset = content.assets.find(a => a.id === take.assetId)!;
        options.push({ take, sha256: asset.sha256, name: asset.name, frames: (take.sourceOutTick - take.sourceInTick) / frameTick });
      }
      // Prefer no time deficit, then the fewest unused frames. No content ranking is inferred.
      options.sort((a, b) => Number(a.frames < frames) - Number(b.frames < frames) ||
        Math.abs(a.frames - frames) - Math.abs(b.frames - frames));
      if (!options.length) status = excluded.length ? "无合格候选" : "缺视频候选";
    }
    return { shot, frames, options, excluded, status };
  });
  const blocked = existing.some((v, i) => v < 0 || (i && v !== existing[i - 1] && v !== existing[i - 1]! + 1))
    ? "已有剪辑含计划外片段、跨镜缺口或手动调序，保留当前时间线。"
    : content.production.episodeOverlays?.some(o => o.episodeId === episodeId && o.document.clips.length)
      ? "已绑定叠加层，需先核对画面依据，不能自动延长。" : "";
  const spans: { first: number; last: number }[] = [];
  if (!blocked) {
    for (let i = last === undefined ? 0 : last + 1; i < rows.length; i++) {
      if (!rows[i]!.options.length) { if (last !== undefined) break; continue; }
      const first = i;
      while (rows[i + 1]?.options.length) i++;
      spans.push({ first, last: i });
      if (last !== undefined) break;
    }
  }
  return { proposalId: proposal.id, episodeId, rows, frameTick, spans, blocked, last };
}

export type RoomInventory = NonNullable<ReturnType<typeof roomCutInventory>>;

/** Validate again against the writer's snapshot. Never accept renderer-supplied cuts or paths. */
export function roomCutWindows(content: Content, command: RoomCutCommand) {
  const plan = roomCutInventory(content);
  if (!plan || command.type !== "applyRoomCut" || command.projectId !== content.project.id ||
      command.proposalId !== plan.proposalId || command.episodeId !== plan.episodeId)
    throw Error("试剪工程、导演计划或分集已变化。");
  if (plan.blocked) throw Error(plan.blocked);
  if (!Array.isArray(command.choices) || !command.choices.length || command.choices.length > plan.rows.length)
    throw Error("请指定有回片的连续镜头。");
  const first = plan.rows.findIndex(r => r.shot.id === command.choices[0]?.shotId);
  const last = first + command.choices.length - 1;
  if (!plan.spans.some(s => first >= s.first && last <= s.last) ||
      (plan.last !== undefined && first !== plan.last + 1)) throw Error("不能越过缺镜、锁镜或已采用剪辑。");
  const claimed = content.timeline.tracks.filter(t => t.kind === "video").flatMap(t => t.clips.flatMap(c => {
    const sha256 = content.assets.find(a => a.id === c.assetId)?.sha256;
    if (!sha256) throw Error("原有剪辑缺少素材。");
    const start = c.sourceInTick - (c.transitionIn?.frames ?? 0) * plan.frameTick;
    return [{ sha256, start, end: c.sourceOutTick }];
  }));
  return command.choices.map((choice, i) => {
    const row = plan.rows[first + i]!;
    const option = row.options.find(o => o.take.id === choice?.takeId);
    if (!option || choice.shotId !== row.shot.id || choice.sha256 !== option.sha256)
      throw Error("候选错镜、失效或原片摘要有变化。");
    const take = option.take;
    const offset = choice.offsetFrames;
    const length = offset === undefined ? option.frames : row.frames;
    if (offset !== undefined && (!Number.isSafeInteger(offset) || offset < 0 || length + offset > option.frames))
      throw Error("计划窗超出候选范围，不能变速、定格或借帧。");
    const start = take.sourceInTick + (offset ?? 0) * plan.frameTick;
    const end = start + length * plan.frameTick;
    if (claimed.some(a => a.sha256 === choice.sha256 && start < a.end))
      throw Error("同源片段重叠或回跳，请换用候选或单独剪辑。");
    claimed.push({ sha256: option.sha256, start, end });
    return { take, sourceInTick: start, sourceOutTick: end };
  });
}
