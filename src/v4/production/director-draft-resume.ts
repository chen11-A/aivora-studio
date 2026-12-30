import { canonicalJson } from "../core/json";
import type { DirectorDraftManifest, DirectorUnitIntent, StoredDirectorDraft } from "../core/director-draft";
import type { ProjectSnapshot } from "../core";
import { compileAnimatic } from "../director";
import { currentOutline, validateDirectorProposal, type DirectorProposal } from "../film";
import type { DispatchLedger, Target } from "../providers";
import { decodeDirectorResponse, directorScope, sourceHash, storyDigest, type DirectorCandidate, type ReferenceEvidence } from "../story";
import { compileDirectorUnits, directorJsonBytes, type DirectorUnitBounds, type DirectorUnitPlan } from "../story/director-units";
import type { TimelineDocument } from "../timeline";

export type DirectorProgress={draftId:string;total:number;completed:number;next?:number;ready?:boolean;blocked?:string};
export type DraftPlan={manifest:DirectorDraftManifest;plan:DirectorUnitPlan};
type Checkpoint={intent:DirectorUnitIntent;candidate:DirectorCandidate;responseId:string;payloadSha256:string};
export type DraftInspection={progress:DirectorProgress;verified:Checkpoint[]};

export function planDirectorDraft(snapshot:ProjectSnapshot<TimelineDocument>,references:ReferenceEvidence[],bounds?:DirectorUnitBounds):DraftPlan {
 const outline=currentOutline(snapshot.film),scope=directorScope(outline,references),frameRate=snapshot.timeline.frameRate;
 const planId="director:"+storyDigest([snapshot.project.id,snapshot.revision,scope,frameRate]);
 const plan=compileDirectorUnits(outline,references,frameRate,planId,bounds);
 const basis={version:1 as const,projectId:snapshot.project.id,revision:snapshot.revision,sourceHash:sourceHash(snapshot.project.scriptText),
  scope,frameRate,planId,bounds:plan.bounds,units:plan.units.map(({start,end,request})=>({start,end,compiledRequestId:request.requestId}))};
 return {manifest:{...basis,id:storyDigest(basis)},plan};
}
export function unitTarget(draft:DraftPlan,ordinal:number):Target {
 const unit=draft.plan.units[ordinal]!;
 return {projectId:draft.manifest.projectId,targetId:draft.manifest.id+":unit:"+ordinal,
  revision:storyDigest([draft.manifest.id,ordinal,unit.request.requestId])};
}
export function inspectDirectorDraft(draft:DraftPlan,stored:StoredDirectorDraft|undefined,ledger:DispatchLedger|null):DraftInspection{
 const {manifest,plan}=draft,verified:Checkpoint[]=[];
 const progress=(blocked?:string):DraftInspection=>({verified,progress:{draftId:manifest.id,total:plan.units.length,completed:verified.length,
  ...(blocked?{blocked}:verified.length===plan.units.length?{ready:true}:{next:verified.length})}});
 if(!stored)return progress();
 if(canonicalJson(stored.manifest)!==canonicalJson(manifest)||stored.units.length>plan.units.length)throw Error("保存的导演草稿分单元、原文、身份或修订不匹配。");
 // This is only an identity check. The trusted backend decides whether the
 // ledger supplied for inspection is authoritative; missing row alone never
 // establishes that an intent may be sent again.
 if(!ledger||sourceHash(ledger.identity())!==stored.ledgerId)return progress("无法核对原实际账本，导演草稿暂不可恢复或重派。");
 for(const [ordinal,row] of stored.units.entries()){
  const {intent,payload}=row,request=plan.units[ordinal]!.request;
  if(intent.ordinal!==ordinal||intent.compiledRequestId!==request.requestId||intent.targetRevision!==unitTarget(draft,ordinal).revision||
   !/^[a-f0-9]{64}$/u.test(intent.requestId)||!/^[a-f0-9]{64}$/u.test(intent.bodySha256))
   throw Error("导演单元发送意图损坏，停止恢复。");
  const receipt=ledger.find(intent.requestId);
  if(!payload){
   if(ordinal!==stored.units.length-1)throw Error("导演单元草稿有缺口，停止恢复。");
   if(!receipt)return progress(); // additional trusted nonacceptance proof is required to prepare
   return progress(receipt.state==="candidate"?"账本已有候选回执，但返回内容未保存；不可自动恢复或重派。":
    "导演单元已有提交或不确定回执，不能自动重派。");
  }
  if(!receipt||receipt.target_revision!==intent.targetRevision||receipt.state!=="candidate"||
   !payload.responseId||receipt.response_id!==payload.responseId)return progress("保存的导演内容缺少匹配的实际候选账本回执，停止恢复。");
  if(directorJsonBytes(payload.value)>plan.bounds.maxReplyBytes||storyDigest(payload.value)!==payload.sha256)
   throw Error("保存的导演单元内容摘要或大小不符，停止恢复。");
  if(receipt.validated_payload_sha256!==payload.sha256)
   return progress("导演单元内容与独立账本验证摘要不符或原回执没有内容摘要，禁止恢复或重派。");
  const candidate=decodeDirectorResponse(request,payload.value,request.data.scope);
  verified.push({intent,candidate,responseId:payload.responseId,payloadSha256:payload.sha256});
 }
 return progress();
}
export function assembleDirectorDraft(draft:DraftPlan,verified:Checkpoint[],snapshot:ProjectSnapshot<TimelineDocument>,references:ReferenceEvidence[]):DirectorProposal{
 if(verified.length!==draft.plan.units.length)throw Error("导演草稿尚未完整，不能形成公开候选。");
 const outline=currentOutline(snapshot.film),id=draft.manifest.planId;
 const shots:DirectorProposal["shots"]=[],shotReferences:NonNullable<DirectorProposal["review"]>["shotReferences"]=[],proposedExpansions:DirectorCandidate["proposedExpansions"]=[];
 const unitRequests=verified.map(({intent,candidate,responseId,payloadSha256},ordinal)=>{
  const request=draft.plan.units[ordinal]!.request;
  if(candidate.proposal.id!==request.data.planId||canonicalJson(candidate.scope)!==canonicalJson(request.data.scope))
   throw Error("导演单元候选不匹配。");
  for(const [i,shot] of candidate.proposal.shots.entries()){
   const shotId=id+":shot:"+(shots.length+1);
   shots.push({...shot,id:shotId});shotReferences.push({...candidate.shotReferences[i]!,shotId});
  }
  proposedExpansions.push(...candidate.proposedExpansions);
  return {preparedRequestId:intent.requestId,compiledRequestId:intent.compiledRequestId,responseId,payloadSha256,
   beatIds:request.data.outline.beats.map(beat=>beat.id),referenceDigest:request.data.scope.referenceDigest,
   offeredReferenceCandidateIds:request.data.selectedReferences.map(ref=>ref.candidateId)};
 });
 const offeredIds=new Set(unitRequests.flatMap(unit=>unit.offeredReferenceCandidateIds));
 const offered=references.filter(ref=>offeredIds.has(ref.candidateId));
 const proposal:DirectorProposal={id,scriptRevision:outline.scriptRevision,outlineId:outline.id,shots,review:{
  sourceProposalId:id,unitRequests,referenceDigest:storyDigest(offered),references:offered,shotReferences,proposedExpansions}};
 validateDirectorProposal(outline,proposal);compileAnimatic(outline,proposal,snapshot.timeline.frameRate);
 return proposal;
}

