import type {LanguagePictureInput,LanguagePictureReview} from "../production/language-picture";
import type {ContinuityReceipt,ContinuityStatus} from "./continuity-basis";
import type {StageGuideManifest,StageGuideRange} from "../stage-export";
import type {ObservationManifest,ObservationRecord} from "../observations";
import type {SourceManifest,ApprovedSegmentation,OutlineRequest} from "../story";
import type {DirectorPreview} from "../production/director-job";
import type {OutlinePreparedReview,OutlineProgress} from "../production/outline-session";
import type {DeliveryBundleManifest} from "../delivery-bundle";
import type {ReferenceInspection,ContactSheet,AngleConsistencyReport} from "../reference-qc";
import type {SceneCutDetectionResult} from "../media";
import type {SpeechAuditionSelection} from "./speech-audition-contract";
import type {ExperimentalSpeechResult} from "../speech-align/qwen-local";
import type {LocalForcedAlignmentResult} from "../speech-align";
import type {GeneratedVoiceCandidate} from "../core";
import type {SharedAssetBundleManifest} from "./asset-bundle";
import type {SpeechReviewRecord,SpeechReviewSelection} from "./speech-review";
import type {SpeechCueSuggestion} from "../core/speech-state";
import type {FrameRate} from "../timeline";
type Identity={projectId:string;revision:number};
export type ObservationSelection =
 | {purpose:"take-review";takeId:string;clipId?:string;keyTicks?:number[];registeredWindow?:true}
 | {purpose:"comparison";alternateTakeId:string;clipId?:string;keyTicks?:number[]}
 | {purpose:"seam";previousClipId:string;nextClipId:string;nextKeyTicks?:number[]};
export type ExtraDesktopRequest =
 | ({kind:"stageGuide";range:StageGuideRange}&Identity)
 | ({kind:"observe";selection:ObservationSelection}&Identity)
 | ({kind:"continuityReference";shotId:string}&Identity)
 | ({kind:"continuityCheck";referenceId:string}&Identity)
 | ({kind:"continuityOpen";shotId:string}&Identity)
 | ({kind:"listObservations"}&Identity)
 | ({kind:"listSpeechReview";lineId?:string}&Identity)
 | ({kind:"suggestSpeechReview";selection:SpeechReviewSelection}&Identity)
 | ({kind:"recordHumanObservation";observationId:string;text:string;frameIds:string[];findingKind:"fact"|"suggestion"}&Identity)
 | ({kind:"inspectVfr"}&Identity)
 | ({kind:"normalizeVfr";ticket:string;acceptedMaxGapTick:number}&Identity)
 | ({kind:"storySegments";boundaries?:number[]}&Identity)
 | ({kind:"approveStorySegments";sourceHash:string;chunkIds:string[];boundaries?:number[]}&Identity)
 | ({kind:"previewOutlineRequest";approvalId:string;chunkId:string}&Identity)
 | ({kind:"dispatchOutlineChunk";approvalId:string;requestId:string;preparationId:string}&Identity)
 | ({kind:"cancelOutlineChunk";approvalId:string;requestId:string;preparationId:string}&Identity)
 | ({kind:"confirmOutlineCandidate";approvalId:string;candidateId:string;confirmations:{beatId:string;speakerId:string}[]}&Identity)
 | ({kind:"previewDirectorRequest"}&Identity)
 | ({kind:"dispatchDirectorCandidate";requestId:string;preparationId:string}&Identity)
 | ({kind:"cancelDirectorCandidate";requestId:string;preparationId:string}&Identity)
 | ({kind:"finalizeDirectorDraft";draftId:string}&Identity)
 | ({kind:"generateLipPicture";basis:LanguagePictureInput}&Identity)
 | ({kind:"portableDelivery";languages:string[];manualPictureReviews?:LanguagePictureReview[];reviewedLipTickets?:string[]}&Identity)
 | ({kind:"referenceInspect";requireTransparency:boolean}&Identity)
 | ({kind:"referenceConsistency"}&Identity)
 | ({kind:"referenceSheet";inspectionDigests:string[];requireTransparency:boolean}&Identity)
 | ({kind:"exportAssetBundle";entityId:string;rightsNote?:string}&Identity)
 | ({kind:"importAssetBundle"}&Identity)
 | ({kind:"detectShotGroupCuts";assetId:string;shotIds:string[];threshold?:number}&Identity)
 | ({kind:"extractClipWav";assetId:string;sourceInTick:number;sourceOutTick:number;name?:string}&Identity)
 | ({kind:"localSpeechAlign";experimentalQwen?:boolean;experimentalSpeechRequestId?:string;selection:Exclude<SpeechAuditionSelection,{mode:"evidence"}>}&Identity)
 | ({kind:"listGeneratedVoices"}&Identity)
 | ({kind:"generateTitleCard";title:string;subtitle?:string;style?:"lower-third"|"center-title";width?:number;height?:number}&Identity);
export type ExtraWorkerRequest =
 | (Extract<ExtraDesktopRequest,{kind:"stageGuide"|"observe"|"generateLipPicture"|"portableDelivery"|"referenceSheet"|"continuityReference"|"exportAssetBundle"}>&{outputPath:string})
 | (Extract<ExtraDesktopRequest,{kind:"inspectVfr"|"importAssetBundle"}>&{sourcePath:string})
 | (Extract<ExtraDesktopRequest,{kind:"continuityOpen"}>&{manifestPath:string})
 | Exclude<ExtraDesktopRequest,{kind:"stageGuide"|"observe"|"inspectVfr"|"generateLipPicture"|"portableDelivery"|"referenceSheet"|"continuityReference"|"continuityOpen"|"exportAssetBundle"|"importAssetBundle"}>;
export type GuideSummary=Pick<StageGuideManifest,"basisSha256"|"revision"|"range"|"frameRate"|"width"|"height"|"frameCount"|"durationTick"|"providerVerified"|"files">;
export type VfrReview={ticket:string;name:string;sha256:string;byteLength:number;sourceFrames:number;variable:boolean;maxGapTick:number;outputFrames:number;outputRate:FrameRate;sourceDurationSeconds:number;audio:boolean};
export type ExtraBaseResponse =
 | ({kind:"speechReview";records:SpeechReviewRecord[]}&Identity)
 | ({kind:"continuityCheck";referenceId:string;status:Exclude<ContinuityStatus,"current">}&Identity)
 | ({kind:"continuityOpen";status:"damaged"|"unverified";message:string}&Identity)
 | ({kind:"speechSuggestion";suggestion:SpeechCueSuggestion}&Identity)
 | ({kind:"observationHistory";records:{manifest:ObservationManifest;record:ObservationRecord}[]}&Identity)
 | ({kind:"listObservations"}&Identity)
 | ({kind:"recordHumanObservation";record:ObservationRecord;path:string}&Identity)
 | ({kind:"vfrReview";review:VfrReview}&Identity)
 | ({kind:"storySegments";manifest:SourceManifest}&Identity)
 | ({kind:"storyApproved";approved:ApprovedSegmentation;progress:OutlineProgress}&Identity)
 | ({kind:"outlineRequestPreview";request:OutlineRequest;progress:OutlineProgress;prepared?:OutlinePreparedReview}&Identity)
 | ({kind:"outlineProgress";progress:OutlineProgress}&Identity)
 | ({kind:"directorRequestPreview"}&DirectorPreview&Identity)
 | ({kind:"portableDelivery";directory:string;manifest:DeliveryBundleManifest}&Identity)
 | ({kind:"referenceInspect";inspections:ReferenceInspection[]}&Identity)
 | ({kind:"referenceConsistency";reports:AngleConsistencyReport[]}&Identity)
 | ({kind:"assetBundleExported";directory:string;manifest:SharedAssetBundleManifest}&Identity)
 | ({kind:"detectedShotGroupCuts";detection:SceneCutDetectionResult}&Identity)
 | ({kind:"experimentalSpeechAligned";alignment:ExperimentalSpeechResult}&Identity)
 | ({kind:"localSpeechAligned";alignment:LocalForcedAlignmentResult}&Identity)
 | ({kind:"generatedVoices";candidates:GeneratedVoiceCandidate[]}&Identity);
export type LipPictureResult=({kind:"lipPicture";ticket:string;shotId:string;language:string;imageId:string;modelRevision:string}&Identity);
export type ExtraDesktopResponse=ExtraBaseResponse
 | (LipPictureResult&{url:string})
 | ({kind:"stageGuide";directory:string;guide:GuideSummary;url:string}&Identity)
 | ({kind:"observation";observationId:string;directory:string;manifest:ObservationManifest;url:string}&Identity)
 | ({kind:"referenceSheet";sheet:ContactSheet;url:string}&Identity)
 | ({kind:"continuityReference";referenceId:string;directory:string;receipt:ContinuityReceipt;url:string}&Identity)
 | ({kind:"continuityCheck";referenceId:string;status:"current";url:string}&Identity)
 | ({kind:"continuityOpen";status:"current"|"historical";referenceId:string;directory:string;receipt:ContinuityReceipt;url:string}&Identity);
export type ExtraWorkerResponse=ExtraBaseResponse
 | (LipPictureResult&{path:string})
 | ({kind:"stageGuide";directory:string;guide:GuideSummary;path:string}&Identity)
 | ({kind:"observation";observationId:string;directory:string;manifest:ObservationManifest;path:string}&Identity)
 | ({kind:"referenceSheet";sheet:ContactSheet;path:string}&Identity)
 | ({kind:"continuityReference";referenceId:string;directory:string;receipt:ContinuityReceipt;path:string}&Identity)
 | ({kind:"continuityCheck";referenceId:string;status:"current";png:ContinuityReceipt["png"];path:string}&Identity)
 | ({kind:"continuityOpen";status:"current"|"historical";referenceId:string;directory:string;receipt:ContinuityReceipt;path:string}&Identity);
