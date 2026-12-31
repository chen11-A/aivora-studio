import type {ProjectRepository} from "../core";
import type {MediaTools} from "../media";
import type {TimelineDocument} from "../timeline";
import type {Snapshot,WorkerRequest,WorkerResponse} from "./contracts";
import {SpeechAuditionSession} from "./speech-audition";
import {GroupCutSession} from "./group-cuts";
import {GroupSemanticSession} from "./group-semantics";

type LocalPreviewRequest=Extract<WorkerRequest,{kind:"speechAudition"|"releaseSpeechAudition"|"groupCuts"|"releaseGroupCuts"|"groupSemantic"|"releaseGroupSemantic"}>;
export function isLocalPreviewRequest(request:WorkerRequest):request is LocalPreviewRequest{
 return request.kind==="speechAudition"||request.kind==="releaseSpeechAudition"||request.kind==="groupCuts"||request.kind==="releaseGroupCuts"||request.kind==="groupSemantic"||request.kind==="releaseGroupSemantic";
}
/** Independent read-only preview cancellation scopes. No remote/operator authority. */
export class LocalPreviewJobs{
 private speech=new SpeechAuditionSession();
 private cuts=new GroupCutSession();
 private semantics=new GroupSemanticSession();
 invalidate(snapshot:Snapshot){this.speech.invalidate(snapshot);this.cuts.invalidate(snapshot);this.semantics.invalidate(snapshot);}
 cancelAll(){this.speech.cancel();this.cuts.cancel();this.semantics.cancel();}
 async dispatch(request:LocalPreviewRequest,current:()=>ProjectRepository<TimelineDocument>,tools:MediaTools):Promise<WorkerResponse>{
  switch(request.kind){
   case "releaseSpeechAudition":this.speech.cancel(request);return {kind:"cancelled"};
   case "releaseGroupCuts":this.cuts.cancel(request);return {kind:"cancelled"};
   case "speechAudition":return this.speech.run(current(),request,tools);
   case "groupCuts":return this.cuts.run(current(),request,tools);
   case "releaseGroupSemantic":this.semantics.cancel(request);return {kind:"cancelled"};
   case "groupSemantic":return this.semantics.run(current(),request,tools);
  }
 }
}
