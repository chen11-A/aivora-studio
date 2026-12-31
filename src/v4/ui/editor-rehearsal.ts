import type { Snapshot } from "../app/contracts";
import { canonicalJson } from "../core/json";
import { currentDirectorProposal } from "../film";
import { cutState } from "../stage/cut-state";
import { actions, localRehearsal, rehearsalState, validateRehearsal } from "../stage/rehearsal";
import { findPlan, matchesPrior, previousEvidence } from "../stage/studio";
import { isRetimed, ticksPerFrame, type RenderPlan } from "../timeline";

/** Only project frames with an unambiguous 1:1 mapping to the saved local
 * rehearsal can drive it. This deliberately creates no scene or binding. */
export function editorRehearsal(snapshot:Snapshot, plan:RenderPlan, clipId:string|undefined) {
  if (!clipId || !snapshot.stage.studio?.plans.length) return;
  const span=plan.videoSpans.find(s=>s.clipId===clipId);
  const shot=currentDirectorProposal(snapshot.film)?.shots.find(s=>s.id===(span?.shotId??span?.clipId));
  if (!span || !shot) return;
  try {
    const saved=findPlan(snapshot,shot);
    if(!saved) return;
    if(!snapshot.scenes.some(s=>s.id===shot.sceneId && s.episodeId===snapshot.production.activeEpisodeId))
      return "本镜与当前分集不符。";
    const cut=cutState(snapshot,shot);
    if(cut.spans.length!==1 || cut.transitions.length || isRetimed(span.retime))
      return "分段、叠化、变速或定格无法和局部排练逐帧对应。";
    const step=ticksPerFrame(plan.frameRate);
    if(!cut.acceptsBasis(saved.basis) || saved.durationTick!==shot.durationTick ||
       plan.width!==snapshot.timeline.width || plan.height!==snapshot.timeline.height ||
       step!==ticksPerFrame(snapshot.timeline.frameRate) || canonicalJson(cut.spans[0])!==canonicalJson(span))
      return "本镜的选版、裁点或排练依据已改变。";
    validateRehearsal(saved.plan,saved.durationTick);
    const prior=previousEvidence(snapshot,shot,saved.plan);
    if(prior) {
      if(!matchesPrior(saved.previousBasis,prior))
        return "上镜的出点、排练或观察依据已改变。";
    } else if(saved.previousBasis || ["match","reverse","resume","threshold"].includes(saved.plan.relation))
      return "缺少排练所依赖的上镜。";
    const origin=span.outputStartFrame;
    const first=cut.at(origin);
    if(!first || first.source.stale || !first.source.sha256 || !first.source.takeId || first.relativeTick!==0 ||
       span.outputFrames*step!==saved.durationTick || span.sourceOutTick-span.sourceInTick!==saved.durationTick ||
       cut.end?.relativeTick!==saved.durationTick-step)
      return "需要当前采用版从登记入点开始的等长原速单段。";
    return (frame:number)=>{
      const visible=cut.at(frame), at=frame-origin, tick=at*step;
      if(!visible || visible.combined || visible.handle || visible.relativeTick!==tick ||
         tick<0 || tick>=saved.durationTick || visible.source.clipId!==span.clipId) return;
      return {frame,at,tick,shotId:shot.id,action:actions[saved.plan.action],
        phase:rehearsalState(saved.plan,tick,saved.durationTick).phase,
        sample:{...localRehearsal(shot.sceneId,saved.plan,tick,saved.durationTick),frame}};
    };
  } catch {
    return "局部排练或剪辑依据暂时无法核对。";
  }
}
