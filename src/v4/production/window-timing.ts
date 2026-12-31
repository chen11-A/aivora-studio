import { currentDirectorProposal } from "../film";
import type { Input } from "../stage/art";
import { cutState } from "../stage/cut-state";
import { findPlan, findReview } from "../stage/studio";
import { contactReport, type Observation } from "../stage/contact";
import { isRetimed, ticksPerFrame, TICKS_PER_SECOND, type SoundAnchor, type SourceAttempt, type WindowEvidence } from "../timeline";

export interface PullClock {
  startSec: number;
  stopSec: number;
  /** First project frame at or after the authored instant. */
  pull: number;
  held: number;
}
export interface MarkedRun {
  takeId: string;
  /** Project frames relative to the first visible frame of this shot. */
  pull: number;
  held: number;
  attempt: SourceAttempt;
  note: string;
}
export interface WindowTiming {
  plan?: PullClock;
  marked: MarkedRun[];
  warning?: string;
}

export function pullClock(startSec: number, stopSec: number, step: number): PullClock {
  const frame = (s: number) => Math.ceil(Math.round(s * TICKS_PER_SECOND) / step);
  return { startSec, stopSec, pull: frame(startSec), held: frame(stopSec) };
}

/** Observation frames are output frames. Never borrow a phase from the other
 * side of a splice, a different attempt, a dissolve or an older cut. Sparse
 * observations name the first marked phase, not the onset between samples. */
export function windowTiming(content: Input, shotId: string): WindowTiming {
  const result: WindowTiming = { marked: [] };
  const shot = currentDirectorProposal(content.film)?.shots.find(s => s.id === shotId);
  if (!shot || !content.stage?.studio) return result;
  const entry = findPlan(content,shot), review = findReview(content,shot);
  if (!entry && !review) return result;
  const cut = cutState(content,shot);
  const step = ticksPerFrame(content.timeline.frameRate);
  if (entry?.plan.action === "pull") {
    if (!cut.acceptsBasis(entry.basis) || entry.durationTick !== shot.durationTick)
      result.warning = "原平抽排练已过期，不能沿用旧卡点。请重核排练后再按计划选窗。";
    else result.plan = pullClock(entry.plan.startSec, entry.plan.stopSec, step);
  }
  if (!review || !cut.acceptsBasis(review.basis) || cut.firstFrame === undefined) return result;
  const origin = cut.firstFrame;
  let run: Observation[] = [];
  let clipId = "";
  const flush = () => {
    const first = run[0], last = run.at(-1);
    const pull = run.find(o => o.phase === "pull"), held = run.find(o => o.phase === "held");
    if (!first || !last || !pull || !held || !run.some(o => o.phase === "grip")) return;
    const source = cut.at(first.frame);
    const offset = source?.relativeTick;
    if (!source?.source.takeId || offset === undefined || offset < 0 || offset % step !== 0) return;
    const frame = (o: Observation) => offset / step + o.frame - first.frame;
    const adjacent = run.some(o=>o.phase==="grip" && o.frame===pull.frame-1) &&
      run.some(o=>o.phase==="pull" && o.frame===held.frame-1);
    const note = !adjacent ? "缺少起动或停稳的相邻前帧，不能自动标作实测起止。" :
      contactReport(run,last.frame).reason;
    result.marked.push({
      takeId: source.source.takeId, pull: pull.frame-origin, held: held.frame-origin, note,
      attempt: { id: String(first.attempt), first: frame(first), end: frame(last)+1,
        movement: { pull: frame(pull), held: frame(held) } },
    });
  };
  const order = ["touch","grip","pull","held"];
  for (const o of [...review.observations].sort((a,b) => a.frame-b.frame)) {
    const sample = cut.at(o.frame), prev = run.at(-1);
    const valid = sample && !sample.combined && !sample.handle && !sample.source.stale &&
      !isRetimed(sample.source.retime) && sample.source.sha256 && o.visibility === "clear" &&
      o.anchor.trim() && (!result.plan || o.anchor === entry!.plan.anchor) && order.includes(o.phase);
    if (prev && (!valid || sample?.source.clipId !== clipId || prev.attempt !== o.attempt ||
        prev.anchor !== o.anchor || order.indexOf(o.phase) < order.indexOf(prev.phase))) {
      flush();
      run = [];
    }
    if (valid && sample) {
      clipId = sample.source.clipId;
      run.push(o);
    }
  }
  flush();
  return result;
}

export function actionAnchors(clock: PullClock | undefined, start: number, length: number,
  { attempt, pacing }: Pick<WindowEvidence,"attempt"|"pacing">): SoundAnchor[] {
  if (pacing === undefined) return [];
  if (pacing !== "plan" && pacing !== "natural-review") throw Error("试排方式无效。");
  if (!attempt?.movement) throw Error("请标明同一次尝试的接触区间、平抽起帧和停稳首帧。");
  if (pacing === "natural-review") return [];
  if (!clock) throw Error("未找到当前有效的平抽排练。");
  if (start > clock.pull || start + length <= clock.held)
    throw Error("解锁区间只覆盖部分平抽，须连续保留起动和停稳。");
  return [
    { event:"pull", source:attempt.movement.pull, target:clock.pull-start },
    { event:"held", source:attempt.movement.held, target:clock.held-start },
  ];
}

/** Main reconstructs the movement targets from the saved shot, independently
 * of the renderer. Sound cues are author-reviewed rather than inferred. */
export function assertActionTiming(content: Input, shotId: string, edit: WindowEvidence, start: number, length: number) {
  if (!Array.isArray(edit.anchors)) throw Error("声画时点记录不完整。");
  const timing = windowTiming(content,shotId);
  if (timing.plan && start <= timing.plan.held && start + length > timing.plan.pull && !edit.pacing)
    throw Error("请明确锁定排练时点或选择自然节奏待审。");
  const current = actionAnchors(timing.plan,start,length,edit);
  const given = edit.anchors.filter(a => a?.event !== undefined);
  if (current.length !== given.length || current.some((a,i) =>
    given[i]?.event !== a.event || given[i]?.source !== a.source || given[i]?.target !== a.target))
    throw Error("实测或计划卡点已变，请重新核对同一版本。");
}
