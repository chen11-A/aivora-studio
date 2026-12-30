import { compileAnimatic } from "../director";
import { plannedReferenceIds } from "../film";
import { audioSampleAtOrAfterTick } from "../timeline";
import type { AnimaticGuideVoice, AnimaticInput, AnimaticVoiceSelection } from "../animatic";
import type { Snapshot } from "./contracts";

/** The animatic is the adopted director plan, not the current adopted take
 * timeline. Never infer its voice from a formal subtitle/voice binding. */
export function buildAnimaticInput(snapshot:Snapshot,selections:readonly AnimaticVoiceSelection[]=[]):{input:AnimaticInput;assetIds:string[]}{
  const outline=snapshot.film.outline;
  const proposal=snapshot.film.proposals.find(item=>item.id===snapshot.film.adoptedProposalId);
  if(!outline||!proposal||proposal.outlineId!==outline.id||proposal.scriptRevision!==snapshot.film.scriptRevision||
    outline.scriptRevision!==snapshot.film.scriptRevision)throw new Error("请采用当前故事节拍的导演计划。");
  const timing=compileAnimatic(outline,proposal,snapshot.timeline.frameRate);
  if(!Array.isArray(selections))throw new Error("临时对白选择格式无效。");
  const assetIds=new Set<string>(),used=new Set<string>();
  let cursor=0,matched=0;
  const shots=proposal.shots.filter(shot=>snapshot.scenes.find(scene=>scene.id===shot.sceneId)?.episodeId===snapshot.production.activeEpisodeId).map(shot=>{
    const planned=plannedReferenceIds(proposal,shot.id);
    const archived=planned?.length?proposal.review?.references.find(ref=>ref.candidateId===planned[0]):undefined;
    const reference=archived?snapshot.assets.find(asset=>asset.id===archived.assetId&&asset.kind==="image"&&asset.sha256===archived.sha256):
      planned!==undefined?undefined:shot.referenceEntityIds.map(entityId=>{
      const adoption=snapshot.film.adoptions.find(item=>item.entityId===entityId&&item.role==="primary"&&item.variantId===undefined);
      const candidate=snapshot.film.candidates.find(item=>item.id===adoption?.candidateId&&item.outlineId===outline.id&&item.scriptRevision===snapshot.film.scriptRevision);
      return snapshot.assets.find(item=>item.id===candidate?.assetId&&item.kind==="image");
    }).find(asset=>asset!==undefined);
    if(planned?.length&&!reference)throw Error("计划静帧参考的原始素材摘要不可用，未切换其他参考。");
    if(reference)assetIds.add(reference.id);
    const shotTiming=timing.shots.find(item=>item.shotId===shot.id);
    if(!shotTiming)throw new Error("当前导演镜头没有计划时长依据。");
    const guideVoices:AnimaticGuideVoice[]=selections.filter(selection=>selection?.shotId===shot.id).map(selection=>{
      const key=JSON.stringify([selection.shotId,selection.beatId]);
      const line=shot.lines.find(item=>item.beatId===selection.beatId&&item.speakerId===selection.speakerId);
      const cue=timing.cues.find(item=>item.shotId===shot.id&&item.beatId===selection.beatId&&item.kind==="dialogue"&&item.speakerId===selection.speakerId);
      if(used.has(key)||!line||!cue||line.text!==cue.text)throw new Error("临时对白必须明确绑定当前导演计划的对白节拍及角色。");
      const asset=snapshot.assets.find(item=>item.id===selection.assetId&&item.kind==="audio");
      if(!asset||asset.sha256!==selection.sha256||asset.durationTick===undefined||
        !Number.isSafeInteger(selection.sourceInTick)||!Number.isSafeInteger(selection.sourceOutTick)||
        selection.sourceInTick<0||selection.sourceOutTick<=selection.sourceInTick||selection.sourceOutTick>asset.durationTick||
        selection.sourceInTick%5||selection.sourceOutTick%5)throw new Error("临时对白需使用当前项目已导入音频的真实样本区间。");
      const cueStartTick=cue.startTick-shotTiming.startTick,cueEndTick=cue.endTick-shotTiming.startTick;
      const shotOffsetTick=audioSampleAtOrAfterTick(cursor+cueStartTick)*5-cursor;
      if(shotOffsetTick+selection.sourceOutTick-selection.sourceInTick>cueEndTick){
        throw new Error("临时对白时长超出计划节拍，请手动选择较短源区间或延长导演计划，不自动截断或变速。");
      }
      assetIds.add(asset.id);used.add(key);matched++;
      return {beatId:line.beatId,speakerId:line.speakerId,assetId:asset.id,sha256:asset.sha256,
        sourceInTick:selection.sourceInTick,sourceOutTick:selection.sourceOutTick,cueStartTick,cueEndTick,shotOffsetTick};
    });
    cursor+=shot.durationTick;
    return {sceneId:shot.sceneId,shotId:shot.id,durationTick:shot.durationTick,
      dialogue:shot.lines.map(line=>({beatId:line.beatId,speakerId:line.speakerId,text:line.text})),
      ...(reference?{reference:{assetId:reference.id,sha256:reference.sha256}}:{}),
      ...(guideVoices.length?{guideVoices}:{})};
  });
  if(matched!==selections.length)throw new Error("临时对白选择包含不属于当前分集导演计划的镜头或节拍。");
  return {input:{frameRate:snapshot.timeline.frameRate,width:snapshot.timeline.width,height:snapshot.timeline.height,shots},assetIds:[...assetIds]};
}
