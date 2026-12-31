/** A choice in the active subtitle document, not a media path or approval. */
export type SpeechAuditionSelection = {episodeId:string;lineId:string;language:string} & (
 | {mode:"candidate";assetId:string;sourceOutTick:number}
 | {mode:"bound"}
 | {mode:"evidence";recordId:string}
);
export type SpeechAuditionRequest={kind:"speechAudition";projectId:string;revision:number;requestId:string;selection:SpeechAuditionSelection};
export type ReleaseSpeechAudition={kind:"releaseSpeechAudition";projectId:string;revision:number;requestId:string};
export type SpeechAuditionSummary={assetId:string;name:string;sourceSha256:string;sourceInTick:number;sourceOutTick:number;sampleRate:number;channels:number;sampleCount:number;sha256:string;byteLength:number};
export type SpeechAuditionResult={kind:"speechAudition";projectId:string;revision:number;requestId:string;audio:SpeechAuditionSummary};
