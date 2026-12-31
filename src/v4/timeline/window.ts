/** All frames are zero-based on the *project* grid. End points are exclusive.
 * Source frames are relative to the registered take in-point, never file zero.
 * A contact run is one continuous reviewed attempt, including the visible end state. */
export interface SourceAttempt {
  id: string;
  first: number;
  end: number;
  /** First outward motion and first held frame, both in this attempt. */
  movement?: { pull: number; held: number };
}
export interface SoundAnchor {
  source: number;
  /** Relative to the beginning of the replacement, on the original sound clock. */
  target: number;
  /** Distinguish an explicit movement constraint from an original audio cue. */
  event?: "pull" | "held";
}
export interface WindowEvidence {
  attempt?: SourceAttempt;
  anchors: readonly SoundAnchor[];
  /** Never drops manually entered sound anchors. A natural cut is not a timing pass. */
  pacing?: "plan" | "natural-review";
}
export interface WindowRequest extends WindowEvidence {
  length: number;
  available: number;
  usableStart: number;
  usableEnd: number;
  /** Optional, explicitly reviewed skip of source frames outside the contact. */
  cut?: { at: number; skip: number; continuityReviewed: true };
}
export interface WindowEdit extends Omit<WindowRequest,"length"|"available"> {
  /** A separate, explicit whole-shot decision. Recomputed from both placements at commit/redo. */
  join?: { firstId:string; secondId:string; basis:string; reviewed:true; rebindStill?:true };
  /** Single-window only; reviewed static overlays outside the changed master frames. */
  preserveStill?: { basis:string; reviewed:true };
  clipId: string;
  priorTakeId: string;
  priorSha256: string;
  takeSha256: string;
  targetStart: number;
  targetEnd: number;
  sourceStart: number;
  sourceApproved: true;
  /** Explicitly no contact, or a bounded, single reviewed attempt. */
  contact: "none"|"reviewed";
}
export type WindowSolution =
  | {ok:true; min:number; max:number; splice?:WindowRequest["cut"]}
  | {ok:false; gap:number; reason:string};

const impossible=(reason:string,gap=0):WindowSolution=>({ok:false,gap,reason});
const valid=(n:number)=>Number.isSafeInteger(n)&&n>=0;

/** Intersect the inclusive admissible source starts. A gap describes the
 * conflicting constraints, not permission to retime or a promise that more footage fixes it. */
export function solveSourceWindow(input:WindowRequest):WindowSolution {
  const {length,available,usableStart,usableEnd,attempt,anchors,cut}=input;
  if(![length,available,usableStart,usableEnd].every(valid)||!length||usableEnd>available||usableEnd<=usableStart)
    return impossible("有效片段必须在候选登记范围内，且至少有一帧。");
  if(!Array.isArray(anchors)||anchors.length>32||anchors.some(a=>!a||!valid(a.source)||!valid(a.target)||
      a.target>=length||a.source<usableStart||a.source>=usableEnd))
    return impossible("声点不在可用源段或替换区间内。");
  if(attempt!==undefined&&(!attempt||typeof attempt.id!=="string"||!attempt.id.trim()||
    !valid(attempt.first)||!valid(attempt.end)||attempt.first<usableStart||attempt.end>usableEnd||attempt.end<=attempt.first))
    return impossible("请标出同一次尝试的完整接触至带动区间，不能借用另一次动作。");
  const movement=attempt?.movement;
  if(movement!==undefined&&(!movement||!valid(movement.pull)||!valid(movement.held)||
      movement.pull<attempt!.first||movement.held<=movement.pull||movement.held>=attempt!.end))
    return impossible("平移起帧和停稳首帧须按顺序落在同一次接触与停留区间内。");
  const events=anchors.filter(a=>a.event!==undefined);
  if(input.pacing!==undefined&&(!movement||!["plan","natural-review"].includes(input.pacing)))
    return impossible("请明确试排方式和同次动作的实测起止。");
  if(input.pacing==="plan" ? !movement||events.length!==2||
      !events.some(a=>a.event==="pull"&&a.source===movement.pull)||
      !events.some(a=>a.event==="held"&&a.source===movement.held) : events.length>0)
    return impossible("两个动作时点必须来自同一次实测的平移和停稳。");
  if(attempt&&attempt.end-attempt.first>length)
    return impossible("同一次动作比解锁区间长，不能切断接触。",attempt.end-attempt.first-length);
  if(cut!==undefined&&(!cut||cut.continuityReviewed!==true||!valid(cut.at)||!valid(cut.skip)||!cut.skip||!cut.at||cut.at>=length||cut.skip>available))
    return impossible("内切需逐项核对动作、遮挡、机位、服装、知情和原声，并指定有效切点。");
  const solve=(splice?:WindowRequest["cut"]):WindowSolution=>{
    const skip=splice?.skip??0;
    let lo=usableStart,hi=usableEnd-length-skip;
    if(lo>hi)return impossible("单条可信原速素材长度不足。",lo-hi);
    const starts=anchors.map(a=>a.source-a.target-(splice&&a.target>=splice.at?skip:0));
    if(starts.length){
      const min=Math.min(...starts),max=Math.max(...starts);
      if(min!==max)return impossible(`${events.length?"动作与指定时点":"声点"}分别要求从第 ${min} 和 ${max} 帧起，无法同时对齐。`,max-min);
      lo=Math.max(lo,min);hi=Math.min(hi,max);
    }
    if(hi<lo)return impossible("对齐原声后超出可信区间。",lo-hi);
    if(!attempt)return {ok:true,min:lo,max:hi,...(splice?{splice}:{})};
    // The full attempt must fit on one side. Never join two partial attempts.
    const sides=splice?[[0,splice.at],[splice.at+skip,length+skip]] as const:[[0,length]] as const;
    let gap=Infinity;
    for(const [a,b] of sides){
      const min=Math.max(lo,attempt.end-b),max=Math.min(hi,attempt.first-a);
      if(min<=max)return {ok:true,min,max,...(splice?{splice}:{})};
      gap=Math.min(gap,min-max);
    }
    return impossible("声点或切口会裁掉本次接触、位移或停稳，保留原版。",gap);
  };
  const continuous=solve();
  if(continuous.ok||!cut)return continuous;
  return solve(cut);
}

/** Keep audio and subtitle clocks on the original take through successive edits. */
export interface LockedSource {
  readonly assetId:string;
  readonly takeId:string;
  readonly sha256:string;
  readonly sourceInTick:number;
  readonly sourceOutTick:number;
  readonly pictureInTick:number;
  readonly originalStartTick:number;
  /** Exact sample aligned to the first edited frame, including fractional FPS phase. */
  readonly firstSample:number;
}
export function originalSpan<T extends {assetId:string;takeId?:string;sourceInTick:number;sourceOutTick:number;lockedSource?:LockedSource}>(span:T):T {
  const original=span.lockedSource;
  if(!original)return span;
  const offset=span.sourceInTick-original.pictureInTick;
  const sourceInTick=original.sourceInTick+offset;
  const sourceOutTick=sourceInTick+span.sourceOutTick-span.sourceInTick;
  if(!original.takeId||!original.assetId||!/^[a-f0-9]{64}$/i.test(original.sha256)||
     ![original.sourceInTick,original.sourceOutTick,original.pictureInTick,original.originalStartTick,original.firstSample,sourceOutTick].every(valid)||
     Math.abs(original.firstSample-Math.ceil(original.sourceInTick/5))>1||
     offset<0||sourceOutTick>original.sourceOutTick)throw Error("保声来源或裁窗已改变，请先撤销局部替换。");
  return {...span,assetId:original.assetId,takeId:original.takeId,sourceInTick,sourceOutTick};
}
export function firstNativeSample(clip:{sourceInTick:number;lockedSource?:LockedSource}){
  const lock=clip.lockedSource;
  if(!lock)return Math.ceil(clip.sourceInTick/5);
  return lock.firstSample+Math.ceil((lock.originalStartTick+clip.sourceInTick-lock.pictureInTick)/5)-Math.ceil(lock.originalStartTick/5);
}

