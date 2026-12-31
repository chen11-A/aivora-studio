import type { Input } from "../stage/art";
import { currentAssetCandidates, currentDirectorProposal } from "../film";
import { assertWindowSourceAllowed, replaceWindow, solveSourceWindow, ticksPerFrame,
  type WindowEdit, type WindowEvidence, type WindowRequest, type WindowSolution } from "../timeline";
import { prepareJoinWindow } from "./join-window";
import { singleWindowOverlay } from "./window-overlay";
import type { ShotTake } from "./types";
import { actionAnchors, type MarkedRun, type WindowTiming } from "./window-timing";

export type MarkDraft = Partial<Record<"id"|"first"|"end"|"pull"|"held"|"a"|"b"|"lo"|"hi"|"source"|"at"|"skip",string>>
  & {contact?: "none"|"reviewed"; reviewedCut?: boolean};
export type SharedTargets = {a?:string; b?:string; pacing?:WindowEvidence["pacing"]};
export type TrialRange = { mode:"join"|"single"; shotId:string; clipId:string;
  start:number; end:number; shotOffset:number };
export interface Trial {
  take: ShotTake;
  available: number;
  outcome: "fit" | "preview" | "pending" | "conflict" | "excluded";
  /** Independent of the math. Even a feasible window may be read-only. */
  applyBlocked?: string;
  previewCut?: WindowRequest["cut"];
  reason: string;
  gap?: number;
  min?: number;
  max?: number;
  source?: number;
  blockedContinuous?: string;
  edit?: WindowEdit;
}
const number = (raw?:string) => raw?.trim() ? Number(raw) : NaN;
const explain = (e:unknown) => e instanceof Error ? e.message : String(e);
export const problem = (s: Extract<WindowSolution,{ok:false}>) => s.reason + (s.gap ? ` 相差 ${s.gap} 帧。` : "");

export function timingRequired(range: TrialRange, timing:WindowTiming) {
  return !!timing.plan && range.shotOffset + range.start <= timing.plan.held &&
    range.shotOffset + range.end > timing.plan.pull;
}

export function markedDraft(mark:MarkedRun):MarkDraft {
  const {attempt} = mark;
  return {contact:"reviewed",id:attempt.id,first:String(attempt.first),end:String(attempt.end),
    pull:String(attempt.movement!.pull),held:String(attempt.movement!.held)};
}

/** A single, fully observed run can seed a trial. Multiple attempts require a choice. */
export function observedDrafts(timing:WindowTiming) {
  const drafts = new Map<string,MarkDraft>();
  for (const mark of timing.marked) {
    if (mark.note || timing.marked.some(other=>other!==mark && other.takeId===mark.takeId)) continue;
    drafts.set(mark.takeId,markedDraft(mark));
  }
  return drafts;
}

/** Every trial is a dry run over one registered take. Shared original-audio
 * targets apply to all takes, but the corresponding source frames never do. */
export function compareWindows(snapshot:Input, range:TrialRange, timing:WindowTiming,
  targets:SharedTargets, drafts:ReadonlyMap<string,MarkDraft>):Trial[] {
  const {assets,production,film,timeline} = snapshot;
  const step = ticksPerFrame(timeline.frameRate);
  const selected = production.takeSelections.find(s=>s.shotId===range.shotId);
  const prior = production.takes.find(t=>t.id===selected?.takeId);
  const priorAsset = assets.find(a=>a.id===prior?.assetId);
  const proposal = currentDirectorProposal(film);
  const shot = proposal?.shots.find(s=>s.id===range.shotId);
  const length = range.end-range.start;
  const joining = range.mode==="join";
  const refs = currentAssetCandidates(film);
  const clips = timeline.tracks.find(t=>t.kind==="video")?.clips;
  const original = clips?.find(c=>c.id===range.clipId);
  const required = timingRequired(range,timing);
  const layer=joining ? undefined : singleWindowOverlay(snapshot,range.clipId,range.start,range.end);
  const applyBlocked=[selected?.locked?"本镜已锁定，保留当前版本。":"",layer?.blocked].filter(Boolean).join(" ");
  const test = (take:ShotTake):Trial => {
    const available = Math.floor((take.sourceOutTick-take.sourceInTick)/step);
    const base:Trial = {take,available,outcome:"excluded",reason:"",...(applyBlocked?{applyBlocked}:{})};
    const pending = (reason:string):Trial => ({...base,outcome:"pending",reason});
    const conflict = (reason:string,gap?:number):Trial => ({...base,outcome:"conflict",reason,gap});
    try {
      if (!prior || !priorAsset || !selected || !proposal || !shot ||
          !joining && original?.takeId!==prior.id) throw Error("当前选版不可用。");
      if (take.stageGuide || take.staleReason || take.proposalId!==proposal.id ||
          take.scriptRevision!==proposal.scriptRevision || take.outlineId!==proposal.outlineId ||
          take.referenceCandidateIds.some(id=>!refs.some(r=>r.id===id && shot.referenceEntityIds.includes(r.entityId))))
        throw Error("非当前稿、参考已失效或需专用指导片合同。");
      assertWindowSourceAllowed(film.revisionCards,take,assets,production.takes);
      const asset = assets.find(a=>a.id===take.assetId);
      if (!asset || asset.kind!=="video" || !asset.durationTick || take.sourceOutTick>asset.durationTick)
        throw Error("候选文件缺失或登记窗越界。");
      if (!Number.isSafeInteger(length) || length<=0 || range.start<0) return pending("请核对解锁帧。");
      if (length>available) return conflict(`原速不足，缺 ${length-available} 帧。`,length-available);
      const d:MarkDraft = drafts.get(take.id) ?? {};
      const {pacing} = targets;
      if (required && !pacing) return pending("请选择排练时点或自然节奏待审。");
      const measured = !!(d.pull || d.held || pacing);
      const needsAttempt = measured || d.contact==="reviewed" || !!(d.id||d.first||d.end);
      const attempt = needsAttempt ? {
        id:d.id?.trim()??"", first:number(d.first), end:number(d.end),
        ...(measured ? {movement:{pull:number(d.pull),held:number(d.held)}} : {}),
      } : undefined;
      if (needsAttempt && (!attempt?.id || !d.first || !d.end || measured && (!d.pull || !d.held)))
        return pending("缺同一次尝试的编号和实测帧。");
      const anchors = actionAnchors(timing.plan,range.shotOffset+range.start,length,{attempt,pacing});
      for (const k of ["a","b"] as const) {
        if (!d[k] && !targets[k]) continue;
        if (!d[k] || !targets[k]) return pending("声点需同时填写原声目标与本版动作帧。");
        anchors.push({source:number(d[k]),target:number(targets[k])});
      }
      const request:WindowRequest = {length,available,anchors,
        usableStart:joining || d.lo===undefined ? 0 : number(d.lo),
        usableEnd:joining || d.hi===undefined ? available : number(d.hi),
        ...(attempt?{attempt}:{}),...(pacing?{pacing}:{})};
      const uncut = solveSourceWindow(request);
      if (!uncut.ok && !joining) {
        base.blockedContinuous = problem(uncut);
        if (d.reviewedCut) request.cut={at:number(d.at),skip:number(d.skip),continuityReviewed:true};
      }
      const solution = request.cut ? solveSourceWindow(request) : uncut;
      if (!solution.ok) return conflict(problem(solution),solution.gap);
      base.min=solution.min;
      base.max=solution.max;
      const source = d.source===undefined ? solution.min : number(d.source);
      base.source=source;
      if (!Number.isSafeInteger(source) || source<solution.min || source>solution.max)
        return pending(`源起帧可选 ${solution.min}–${solution.max}。`);
      if (!joining && !needsAttempt && !d.contact)
        return pending(`原速可从 ${solution.min}–${solution.max} 帧起，尚未说明是否需完整保留动作。`);
      const reason=`原速 [${source}, ${source+length+(solution.splice?.skip??0)})` +
        (solution.splice ? `，跳过 ${solution.splice.skip} 帧` : "，连续") +
        (pacing==="natural-review" ? "，自然节奏待审" : pacing==="plan" ? "，双时点相符" : "，表演待核");
      if (applyBlocked) return {...base,outcome:"preview",reason,previewCut:solution.splice};
      const edit:WindowEdit = joining ? prepareJoinWindow(snapshot,range.shotId,take.id,source,request) :
        {clipId:range.clipId,priorTakeId:prior.id,priorSha256:priorAsset.sha256,takeSha256:asset.sha256,
         sourceApproved:true,contact:attempt?"reviewed":"none",targetStart:range.start,targetEnd:range.end,
         sourceStart:source,anchors,usableStart:request.usableStart,usableEnd:request.usableEnd,
         ...(layer?.preserveStill?{preserveStill:layer.preserveStill}:{}),
         ...(attempt?{attempt}:{}),...(solution.splice?{cut:solution.splice}:{}),...(pacing?{pacing}:{})};
      replaceWindow(timeline,prior,take,assets,edit);
      return {...base,outcome:"fit",edit,reason};
    } catch(e) { return {...base,reason:explain(e)}; }
  };
  const rank = {fit:0,preview:1,conflict:2,pending:3,excluded:4};
  const skip=(t:Trial)=>t.edit?.cut?.skip??t.previewCut?.skip??0;
  return production.takes.filter(t=>t.shotId===range.shotId && t.id!==prior?.id).map(test)
    .sort((a,b)=>rank[a.outcome]-rank[b.outcome] ||
      (a.outcome==="fit" || a.outcome==="preview" ? skip(a)-skip(b) :
        (a.gap || Infinity)-(b.gap || Infinity)));
}
