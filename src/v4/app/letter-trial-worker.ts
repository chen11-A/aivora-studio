import type { Snapshot } from "./contracts";
import { compileCurrentOverlay } from "../core";
import type { MediaTools, ResolveMedia } from "../media";
import { analyzeLetter, selectedLetterSource } from "./letter-motion";
import { trialPlan, type TrialRequest } from "./letter-trial";

export async function verifyTrial(snapshot: Snapshot, request: TrialRequest, resolve: ResolveMedia, tools: MediaTools) {
  if(request.candidateTakeId!==undefined&&request.confirmCandidate!==true)
    throw Error("请先确认仅将候选用于本次试剪，保留原声、静态叠图与剪点。");
  const input = {kind:"letterMotion" as const, projectId:snapshot.project.id,revision:snapshot.revision,clipId:request.clipId,
    candidateTakeId:request.candidateTakeId};
  const {plan,span,shot} = selectedLetterSource(snapshot,input);
  if (shot.lines.length) throw Error("本镜含对白，请先核实口型，本次不调整动作速度。");
  const overlay=compileCurrentOverlay(snapshot);
  const end=span.outputStartFrame+span.outputFrames;
  if (overlay?.clips.some(c=>c.startFrame<end && c.endFrame>span.outputStartFrame &&
      (c.kind!=="still" || c.keyframes.length!==1)))
    throw Error("画面上有动态叠加层，无法单独调整底片动作。");
  const measured=await analyzeLetter(snapshot,input,resolve,tools);
  const current=trialPlan(measured,plan.frameRate,span,request);
  if (current.basis!==request.basis) throw Error("实际素材、排练或测量已变化，请重新测量。");
  return {mapping:current.mapping,span};
}
