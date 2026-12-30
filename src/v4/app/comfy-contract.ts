export type ComfyProjectScope={projectId:string;revision:number};
export type WorkflowTicket=ComfyProjectScope & {ticket:string;name:string;sha256:string;referenceNodes:string[];controlNode?:string;outputNode:string};
export type ComfyReview=ComfyProjectScope & {requestId:string;origin:string;shotId:string;shotTitle:string;durationTick:number;workflowName:string;
 workflowJson:string;workflowSha256:string;guide?:{startFrame:number;endFrame:number;width:number;height:number;tailHoldFrames:number;generationFrames:number};bindings:{nodeId:string;role:"reference-image"|"control-video";assetId:string;sha256:string;name:string}[];status:"metadata-only"};
export type LocalJobView={requestId:string;shotId:string;origin:string;state:string;nativeId:string|null;projectStatus:string};
export type ComfyDesktopRequest=
 | (ComfyProjectScope & {kind:"comfyChooseWorkflow"})
 | (ComfyProjectScope & {kind:"comfyPrepare";ticket:string;origin:string;shotId:string;referenceSlots:{nodeId:string;candidateId:string}[]})
 | (ComfyProjectScope & {kind:"comfyDispatch";requestId:string})
 | (ComfyProjectScope & {kind:"comfyList";shotId:string})
 | (ComfyProjectScope & {kind:"comfyPoll"|"comfyCancel";requestId:string;origin:string});
export type ComfyWorkerRequest=
 | (ComfyProjectScope & {kind:"comfyChooseWorkflow";path:string})
 | Exclude<ComfyDesktopRequest,{kind:"comfyChooseWorkflow"}>;
export type ComfyWorkerData=
 | {kind:"comfyWorkflow";workflow:WorkflowTicket}
 | {kind:"comfyPrepared";review:ComfyReview}
 | {kind:"comfyJobs";jobs:LocalJobView[];message?:string};
