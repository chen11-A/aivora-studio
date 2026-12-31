import type {StageGuideManifest,StageGuideRange} from "../stage-export";
import type {ObservationManifest,ObservationRecord} from "../observations";
import type {SourceManifest,ApprovedSegmentation,OutlineRequest,DirectorRequest} from "../story";
import type {DeliveryBundleManifest} from "../delivery-bundle";
import type {ReferenceInspection,ContactSheet,AngleConsistencyReport} from "../reference-qc";
import type {SceneCutDetectionResult} from "../media";
import type {LocalForcedAlignmentResult,SpeechPlacement} from "../speech-align";
import type {GeneratedVoiceCandidate} from "../core";
import type {SharedAssetBundleManifest} from "./asset-bundle";
import type {SpeechReviewRecord,SpeechReviewSelection} from "./speech-review";
import type {SpeechCueSuggestion} from "../core/speech-state";
import type {FrameRate} from "../timeline";
type Identity={projectId:string;revision:number};
export type ObservationSelection =
 | {purpose:"take-review";takeId:string}
 | {purpose:"comparison";alternateTakeId:string}
 | {purpose:"seam";previousClipId:string;nextClipId:string};
export type ExtraDesktopRequest =
 | ({kind:"stageGuide";range:StageGuideRange}&Identity)
 | ({kind:"observe";selection:ObservationSelection}&Identity)
 | ({kind:"listObservations"}&Identity)
 | ({kind:"listSpeechReview";lineId?:string}&Identity)
 | ({kind:"suggestSpeechReview";selection:SpeechReviewSelection}&Identity)
 | ({kind:"recordHumanObservation";observationId:string;text:string;frameIds:string[];findingKind:"fact"|"suggestion"}&Identity)
 | ({kind:"inspectVfr"}&Identity)
 | ({kind:"normalizeVfr";ticket:string;acceptedMaxGapTick:number}&Identity)
 | ({kind:"storySegments";boundaries?:number[]}&Identity)
 | ({kind:"approveStorySegments";sourceHash:string;chunkIds:string[];boundaries?:number[]}&Identity)
 | ({kind:"previewOutlineRequest";approvalId:string;chunkId:string}&Identity)
 | ({kind:"previewDirectorRequest"}&Identity)
 | ({kind:"portableDelivery";languages:string[]}&Identity)
 | ({kind:"referenceInspect";requireTransparency:boolean}&Identity)
 | ({kind:"referenceConsistency"}&Identity)
 | ({kind:"referenceSheet";inspectionDigests:string[];requireTransparency:boolean}&Identity)
 | ({kind:"exportAssetBundle";entityId:string;rightsNote?:string}&Identity)
 | ({kind:"importAssetBundle"}&Identity)
 | ({kind:"detectShotGroupCuts";assetId:string;shotIds:string[];threshold?:number}&Identity)
 | ({kind:"extractClipWav";assetId:string;sourceInTick:number;sourceOutTick:number;name?:string}&Identity)
 | ({kind:"localSpeechAlign";assetId:string;expectedText:string;placement:SpeechPlacement}&Identity)
 | ({kind:"listGeneratedVoices"}&Identity)
 | ({kind:"generateTitleCard";title:string;subtitle?:string;style?:"lower-third"|"center-title";width?:number;height?:number}&Identity);
export type ExtraWorkerRequest =
 | (Extract<ExtraDesktopRequest,{kind:"stageGuide"|"observe"|"portableDelivery"|"referenceSheet"|"exportAssetBundle"}>&{outputPath:string})
 | (Extract<ExtraDesktopRequest,{kind:"inspectVfr"|"importAssetBundle"}>&{sourcePath:string})
 | Exclude<ExtraDesktopRequest,{kind:"stageGuide"|"observe"|"inspectVfr"|"portableDelivery"|"referenceSheet"|"exportAssetBundle"|"importAssetBundle"}>;
export type GuideSummary=Pick<StageGuideManifest,"basisSha256"|"revision"|"range"|"frameRate"|"width"|"height"|"frameCount"|"durationTick"|"providerVerified"|"files">;
export type VfrReview={ticket:string;name:string;sha256:string;byteLength:number;sourceFrames:number;variable:boolean;maxGapTick:number;outputFrames:number;outputRate:FrameRate;sourceDurationSeconds:number;audio:boolean};
export type ExtraBaseResponse =
 | ({kind:"speechReview";records:SpeechReviewRecord[]}&Identity)
 | ({kind:"speechSuggestion";suggestion:SpeechCueSuggestion}&Identity)
 | ({kind:"observationHistory";records:{manifest:ObservationManifest;record:ObservationRecord}[]}&Identity)
 | ({kind:"listObservations"}&Identity)
 | ({kind:"recordHumanObservation";record:ObservationRecord;path:string}&Identity)
 | ({kind:"vfrReview";review:VfrReview}&Identity)
 | ({kind:"storySegments";manifest:SourceManifest}&Identity)
 | ({kind:"storyApproved";approved:ApprovedSegmentation}&Identity)
 | ({kind:"outlineRequestPreview";request:OutlineRequest}&Identity)
 | ({kind:"directorRequestPreview";request:DirectorRequest}&Identity)
 | ({kind:"portableDelivery";directory:string;manifest:DeliveryBundleManifest}&Identity)
 | ({kind:"referenceInspect";inspections:ReferenceInspection[]}&Identity)
 | ({kind:"referenceConsistency";reports:AngleConsistencyReport[]}&Identity)
 | ({kind:"assetBundleExported";directory:string;manifest:SharedAssetBundleManifest}&Identity)
 | ({kind:"detectedShotGroupCuts";detection:SceneCutDetectionResult}&Identity)
 | ({kind:"localSpeechAligned";alignment:LocalForcedAlignmentResult}&Identity)
 | ({kind:"generatedVoices";candidates:GeneratedVoiceCandidate[]}&Identity);
export type ExtraDesktopResponse=ExtraBaseResponse
 | ({kind:"stageGuide";directory:string;guide:GuideSummary;url:string}&Identity)
 | ({kind:"observation";observationId:string;directory:string;manifest:ObservationManifest;url:string}&Identity)
 | ({kind:"referenceSheet";sheet:ContactSheet;url:string}&Identity);
export type ExtraWorkerResponse=ExtraBaseResponse
 | ({kind:"stageGuide";directory:string;guide:GuideSummary;path:string}&Identity)
 | ({kind:"observation";observationId:string;directory:string;manifest:ObservationManifest;path:string}&Identity)
 | ({kind:"referenceSheet";sheet:ContactSheet;path:string}&Identity);
