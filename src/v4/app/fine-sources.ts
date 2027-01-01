import type {Snapshot} from "./contracts";
import {currentDirectorProposal,currentAssetCandidates,plannedReferencesCurrent} from "../film/validation";
import {assertWindowSourceAllowed} from "../timeline";
import {propReview} from "../stage/prop-rehearsal";
import {artContinuity} from "../stage/art-continuity";

export function finePairs(snapshot:Snapshot){
  const proposal=currentDirectorProposal(snapshot.film);
  if(!proposal)return [];
  const episode=snapshot.production.activeEpisodeId;
  const shots=proposal.shots.filter(s=>snapshot.scenes.some(c=>c.id===s.sceneId&&c.episodeId===episode));
  const {jobs,takes}=snapshot.production;
  const refs=currentAssetCandidates(snapshot.film);
  const rows=shots.map(shot=>{
    const matched=jobs.filter(job=>job.status==="succeeded"&&job.shotId===shot.id&&job.proposalId===proposal.id&&
      job.scriptRevision===snapshot.film.scriptRevision&&job.outlineId===proposal.outlineId&&
      /^[a-f0-9]{64}$/.test(job.providerReceiptId??"")&&job.takeId==="take:"+job.providerReceiptId);
    const job=matched[0];
    if(!job||matched.length!==1)return {shot,problem:!job?"缺少本稿原片":"存在多条原单，不能默认选片"};
    const take=takes.find(t=>t.id===job.takeId&&t.assetId==="asset:"+job.providerReceiptId);
    const asset=snapshot.assets.find(a=>a.kind==="video"&&a.id===take?.assetId);
    if(!take||take.shotId!==shot.id||take.proposalId!==proposal.id||take.scriptRevision!==proposal.scriptRevision||
      take.outlineId!==proposal.outlineId||take.staleReason||take.stageGuide||take.group||
      !asset||!/^[a-f0-9]{64}$/.test(asset.sha256)||asset.relativePath!=="media/"+asset.sha256+".media"||
      take.sourceInTick!==0||take.sourceOutTick!==asset.durationTick||take.sourceOutTick!==shot.durationTick||
      !plannedReferencesCurrent(snapshot.film,proposal,shot.id)||take.referenceCandidateIds.some(id=>!refs.some(c=>c.id===id)))
      return {shot,problem:"需核对原单、参考与未裁切的等长素材"};
    try {assertWindowSourceAllowed(snapshot.film.revisionCards,take,snapshot.assets,takes);}
    catch{return {shot,problem:"选片已失效或不允许复用"};}
    return {shot,problem:"",source:{shotId:shot.id,takeId:take.id,sha256:asset.sha256,relativePath:asset.relativePath,
      sourceInTick:take.sourceInTick,sourceOutTick:take.sourceOutTick}};
  });
  return rows.slice(1).map((current,i)=>{
    const previous=rows[i]!;
    const label=(i+1)+" → "+(i+2)+" · "+current.shot.title;
    const problem=[previous,current].filter(r=>r.problem).map(r=>r.shot.title+" · "+r.problem).join("，");
    return {previous,current,label,problem};
  });
}
export function fineBrief(snapshot:Snapshot,pair:ReturnType<typeof finePairs>[number]){
  const cast=[pair.previous.shot,pair.current.shot];
  const plans=cast.map(s=>propReview(snapshot,s));
  const brief=JSON.stringify(cast.map((s,i)=>({title:s.title,camera:s.cameraIntent,lines:s.lines.map(l=>l.text),
    rehearsal:plans[i]!.direction})));
  return {brief,warnings:[...plans.flatMap((p,i)=>[...p.issues,...p.cues].map(x=>cast[i]!.title+" · "+x)),
    ...artContinuity(snapshot,pair.previous.shot,pair.current.shot)]};
}
