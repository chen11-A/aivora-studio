/** Renderer supplies current project identity and a selection, never media paths or a model command. */
export type GroupSemanticRequest={kind:"groupSemantic";projectId:string;revision:number;episodeId:string;assetId:string;requestId:string;shotIds:string[];requireVulkan?:true;startFrame?:number;endFrame?:number};
export type ReleaseGroupSemantic=Pick<GroupSemanticRequest,"projectId"|"revision"|"requestId">&{kind:"releaseGroupSemantic"};
export type SemanticTarget={key:string;shotId:string;beatId:string;shotTitle:string;kind:"action"|"dialogue";text:string;description:string};
export type SemanticSample={id:number;sourceFrame:number;nativePts:string;relativeTickNumerator:string;relativeTickDenominator:string;projectFrame:number|null;sha256:string};
export type SemanticModelEvidence={id:string;revision:string;runtime:string;modelSha256:string;projectorSha256:string;inputSha256:string;elapsedMs:number};
export type SemanticFinding={targetKey:string;status:"match"|"uncertain"|"contradicted"|"not-audio-verified";firstSample:number|null;lastSample:number|null;evidence:string};
export type SemanticOrderConflict={expectedBefore:string;expectedAfter:string;kind:"reverse"|"overlap"};
export type SemanticSampleSelection="uniform-short"|"uniform-distinct"|"uniform-no-change"|"uniform-time-limit"|"visual-change-refined";
export type GroupSemanticReview={assetId:string;sourceSha256:string;sourceByteLength:number;scriptRevision:string;outlineId:string;proposalId:string;targets:SemanticTarget[];targetDigest:string;nativeTimeBase:{num:number;den:number};nativeFrameCount:number;samples:SemanticSample[];sampleSelection?:SemanticSampleSelection;sampleBounds:{first:number;last:number};model:SemanticModelEvidence;findings:SemanticFinding[];orderConflicts:SemanticOrderConflict[];sheet:{sha256:string;byteLength:number;columns:number;rows:number}};
export type GroupSemanticResult=Omit<GroupSemanticRequest,"kind">&{kind:"groupSemantic";review:GroupSemanticReview};
export const GROUP_SEMANTIC_LIMITS={samples:14,minSamples:4,shots:6,targets:12,promptBytes:3000,timeoutMs:180_000,preparationMs:60_000,sampleWidth:336,sampleHeight:190} as const;
