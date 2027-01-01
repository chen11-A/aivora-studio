import type { Snapshot } from "./contracts";
import { compileCurrentOverlay } from "../core";
import type { MediaTools, ResolveMedia } from "../media";
import { analyzeLetter, selectedLetterSource } from "./letter-motion";
import { shadowLayer, trialPlan, type TrialRequest } from "./letter-trial";
import { compileOverlay,type OverlayPlan } from "../overlay/domain";
import type { RenderPlan,VideoRenderSpan } from "../timeline";

// Only recompile the already verified overlay for this disposable comparison.
// Never mutate or rebind the stored document, including on an export failure.
export function candidateTrialRender(plan:RenderPlan,c:VideoRenderSpan,overlay?:OverlayPlan) {
  const span=plan.videoSpans.find(s=>s.clipId===c.clipId);
  if(!span||c.outputStartFrame!==span.outputStartFrame||c.outputFrames!==span.outputFrames||
    c.shotId!==span.shotId||!c.lockedSource||c.timelineStartTick!==span.timelineStartTick||
    c.timelineEndTick!==span.timelineEndTick||c.sourceInTick!==span.sourceInTick||c.sourceOutTick!==span.sourceOutTick)
    throw Error("候选试剪的画面或原声时窗不符。");
  const next={...plan,videoSpans:plan.videoSpans.map(s=>s===span?
    {...s,assetId:c.assetId,takeId:c.takeId,lockedSource:c.lockedSource}:s)};
  if(!overlay)return {plan:next};
  if(JSON.stringify(compileOverlay(overlay.document,plan))!==JSON.stringify(overlay))
    throw Error("当前书页叠图依据已变化，请重新测量。");
  const layer=compileOverlay(overlay.document,next);
  if(JSON.stringify(layer.clips)!==JSON.stringify(overlay.clips)||
    layer.clips.some(i=>i.startFrame<span.outputStartFrame+span.outputFrames&&i.endFrame>span.outputStartFrame&&
      (i.kind!=="still"||i.keyframes.length!==1)))
    throw Error("请先核对叠图位置，动态叠图不支持候选试剪。");
  return {plan:next,overlay:layer};
}

export async function verifyTrial(snapshot: Snapshot, request: TrialRequest, resolve: ResolveMedia, tools: MediaTools) {
  if(request.candidateTakeId!==undefined&&request.confirmCandidate!==true)
    throw Error("请先确认仅将候选用于本次试剪，保留原声、静态叠图与剪点。");
  const input = {kind:"letterMotion" as const, projectId:snapshot.project.id,revision:snapshot.revision,clipId:request.clipId,
    candidateTakeId:request.candidateTakeId};
  const {plan,span,shot} = selectedLetterSource(snapshot,input);
  if (shot.lines.length) throw Error("本镜含对白，请先核实口型，本次不调整动作速度。");
  const overlay=compileCurrentOverlay(snapshot);
  const end=span.outputStartFrame+span.outputFrames;
  if(request.shadowOverlaySha!==undefined && (!request.candidateTakeId||
      typeof request.shadowOverlaySha!=="string"||!/^[a-f0-9]{64}$/.test(request.shadowOverlaySha)||
      shadowLayer(snapshot,span.outputStartFrame,end)?.sha256!==request.shadowOverlaySha))
    throw Error("校字层与本次候选试剪不符，请重新核对。");
  if (overlay?.clips.some(c=>c.startFrame<end && c.endFrame>span.outputStartFrame &&
      (c.kind!=="still" || c.keyframes.length!==1)))
    throw Error("画面上有动态叠加层，无法单独调整底片动作。");
  const measured=await analyzeLetter(snapshot,input,resolve,tools);
  const current=trialPlan(measured,plan.frameRate,span,request);
  if (current.basis!==request.basis) throw Error("实际素材、排练或测量已变化，请重新测量。");
  return {mapping:current.mapping,span};
}
