import type {HandoffDraft,HandoffSuggestion,HandoffTrack} from "../media/handoff-cut";
import type {TransferOpinion} from "./handoff-review";
import type {FineChoice} from "../media/fine-solver";
import type {DirectorCutMapping} from "../media/director-cut-plan";
export type FineRequest={kind:"directorCut";projectId:string;revision:number;shotId:string} & (
  |{action:"inspect"}
  |{action:"baseline";basis:string}
  |{action:"handoff";basis:string;framing:HandoffDraft}
  |{action:"quote"|"render";basis:string}
  |{action:"confirm";basis:string;digest:string;consent:true;limit:number}
  |{action:"add";framing?:HandoffDraft;reviewed?:true;local?:boolean;basis:string;sha256:string}
  |{action:"feedback";framing?:HandoffDraft;local?:boolean;basis:string;sha256:string;attribute:"节奏"|"动作"|"物件"|"声音"|"美术";decision:"retain"|"reject"|"withdraw";note:string}
);
export type FineOpinion=FineChoice & {
  transfer?:TransferOpinion|null;
  observations:{frameId:string;fact:string}[];continuity:string;issue:string;edit:string;unresolved:string;
};
export type FineArchive={basis:string;requestId:string;responseId:string;model:string;opinion:FineOpinion};
export type FineFeedback=Pick<Extract<FineRequest,{action:"feedback"}>,"attribute"|"decision"|"note"|"sha256"> & {at:number};
export type FinePreview={local:boolean;framing?:HandoffDraft;leadNote:string;sha256:string;url:string;mapping:DirectorCutMapping;notes:string[];added:boolean;feedback:FineFeedback[]};
export type FineInspection={kind:"fineInspection";basis:string;warnings:string[];seam:string[];leadNote:string;
  handoff?:HandoffSuggestion & {track:HandoffTrack;url:string};sources:{title:string;sha256:string;fps:number;frames:number;
  speechStart:number|null;speechEnd:number|null}[];images:{id:string;source:number;frame:number;url:string}[];
  archive?:FineArchive;preview?:FinePreview};
export type FineQuote={kind:"fineQuote";digest:string;model:string;expires:number;cost:number;old:number;
  count:number;total:number;account:string;prompt:string;requestId:string};
export type FineAnswer=FineInspection|FineQuote|{kind:"fineOpinion";archive:FineArchive}|{kind:"fineResult";preview:FinePreview};
