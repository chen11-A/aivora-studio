/** Only a currently imported video ID; no renderer-supplied paths or hashes. */
export type GroupCutRequest={kind:"groupCuts";projectId:string;revision:number;episodeId:string;assetId:string;requestId:string};
export type ReleaseGroupCuts=Omit<GroupCutRequest,"kind"|"episodeId"|"assetId">&{kind:"releaseGroupCuts"};
export type CutCandidate={sourceFrame:number;nativePts:string;relativeTickNumerator:string;relativeTickDenominator:string;score:number;projectFrame:number|null;beforeTile:number;afterTile:number};
export type GroupCutReview={assetId:string;sourceSha256:string;sourceByteLength:number;nativeFrameCount:number;nativeTimeBase:{num:number;den:number};firstPts:string;method:"ffmpeg-scdet";version:string;threshold:number;totalCandidates:number;candidates:CutCandidate[];sheet?:{sha256:string;byteLength:number;columns:number;rows:number;tileFrames:number[]}};
export type GroupCutResult=Omit<GroupCutRequest,"kind">&{kind:"groupCuts";review:GroupCutReview};
export const GROUP_CUT_LIMITS={durationSeconds:60,frames:3600,bytes:256*1024*1024,pixels:4096*2160,candidates:12} as const;
