import type {GroupSemanticRequest,ReleaseGroupSemantic,GroupSemanticResult} from "./group-semantic-contract";
import type {GroupCutRequest,ReleaseGroupCuts,GroupCutResult} from "./group-cut-contract";
import type {SpeechAuditionRequest,ReleaseSpeechAudition,SpeechAuditionResult} from "./speech-audition-contract";
import type {ComfyDesktopRequest,ComfyWorkerRequest,ComfyWorkerData} from "./comfy-contract";
import type {ShotGroupRow} from "./shot-group";
import type {MediaSettingsRequest,MediaDoctorResult} from "./media-settings-contract";
import type {ExtraDesktopRequest,ExtraDesktopResponse,ExtraWorkerRequest,ExtraWorkerResponse} from "./extra-contracts";
import type { ProviderSettingsRequest,ProviderSettingsView } from "./provider-settings-contract";
import type {OverlayDocument} from "../overlay/domain";
import type {VideoTransitionEdit} from "../timeline";
import type { ProjectSnapshot } from "../core";
import type { FilmOutline, ReferenceRole } from "../film";
import type { AnimaticResult, AnimaticVoiceSelection } from "../animatic";
import type { SceneStage, StageBinding } from "../stage";
import type { OtioPackageResult } from "../delivery";
import type { MultiNleHandoffResult } from "../delivery/nle-handoff";
import type {KdenliveExactVideoPackageResult,KdenliveExactAvStemPackageResult} from "../delivery/kdenlive-exact";
import type { QualityReport } from "../qc";
import type { BatchReview } from "../production/batch-review";
export type { BatchReview } from "../production/batch-review";
import type { SubtitleDocument } from "../subtitles";
import type { LoudnessReport } from "../media";
import type { TimelineDocument, TimelineClip, VideoRetime } from "../timeline";

// Only data crosses the isolated process boundary, never a repository or media bytes.
export type Snapshot = ProjectSnapshot<TimelineDocument>;
export type VisionRequest = {
  kind: "cloudVision"; projectId: string; revision: number; observationId: string;
  frameIds?: string[]; useContactSheet?: boolean; question?: string;
} & (
  | { phase: "prepare" }
  | { phase: "cancel"; digest: string }
  | { phase: "confirm"; digest: string; consent: true; paidLimitMicrosUsd?: number; acknowledgeHeldRequestId?: string }
);
/** Only the text and fingerprints of the exact request cross IPC. */
export interface VisionReview {
  projectId: string; revision: number; observationId: string; evidenceDigest: string;
  digest: string; requestId: string; bodySha256: string; expiresAt: number;
  account: string; accountId: string; remoteProjectId: string; billingScope: string;
  model: string; modelVersion: string; checkedAt: number; prompt: string; maxOutputTokens: number;
  paid: boolean; ceilingMicrosUsd: number; priceSource: string; reason?: string;
  /** Historical hold remains in the ledger. Only ceilingMicrosUsd is new. */
  heldReview?: { requestId: string; responseId: string; boundMicrosUsd: number; totalMicrosUsd: number };
  layout: "sheet" | "frames";
  frames: { id: string; role: string; frameIndex: number; sourceTick: number; shotId: string; takeId: string }[];
  images: { id: string; sha256: string; byteLength: number; mimeType: string }[];
}
export type VisionResponse =
  | { kind: "visionReview"; review: VisionReview }
  | { kind: "visionCached"; record: import("../observations").ObservationRecord };
export type HandoffFormat = "otio" | "kdenlive" | "fcpxml" | "premiere" | "jianying" | "all";
export type HandoffPayload =
  | {format:"otio";result:OtioPackageResult}
  | {format:"kdenlive";result:KdenliveExactVideoPackageResult|KdenliveExactAvStemPackageResult}
  | {format:"fcpxml"|"premiere"|"jianying"|"all";result:MultiNleHandoffResult};
export type RevisionEdit =
  | import('../film/room-cut').RoomCutCommand
  | import('../story/quote-repair').QuoteRepair
  | import('../story/writer-session').AdoptWriterDraft
  | { type: "editScript"; scriptText: string }
  | { type: "renameProject"; title: string }
  | { type: "setProjectIntent"; intent: import("../core").ProjectIntent }
  | { type: "setCharacterVoice"; profile: import("../core").CharacterVoiceProfile }
  | { type: "reorderProjectShots"; shotIds: string[]; sceneAssignments?: Record<string, string> }
  | { type: "addScene"; title: string }
  | { type:"removeEmptyScene";sceneId:string }
  | { type: "addShot"; sceneId: string; title: string }
  | { type: "assignVideo"; shotId: string; assetId: string }
  | { type: "trim"; clipId: string; sourceInTick: number; sourceOutTick: number }
  | { type: "reorder"; clipIds: string[] }
  | { type: "setFilmOutline"; outline: FilmOutline }
  | { type: "proposeDirector" }
  | { type: "adjustProposal"; proposalId: string; shotId: string; durationTick: number }
  | { type: "setShotVariantOverride"; proposalId: string; shotId: string; entityId: string; variantId?: string }
  | { type: "alignProposalToGuideAudio"; proposalId: string; measurements: { shotId: string; beatId: string; durationTick: number }[] }
  | { type: "adoptDirectorProposal"; proposalId: string }
  | { type: "addAssetCandidate"; entityId: string; assetId: string; variantId?: string; role?: ReferenceRole | string }
  | { type: "adoptAssetCandidate"; candidateId: string }
  | { type: "addDirectorRevisionCard"; card: import("../film").DirectorRevisionCard }
  | import("../stage/studio").StudioCommand
  | { type: "directorDecision"; decision: import("../film/types").DirectorDecision }
  | { type: "setSceneStage"; stage: SceneStage; bindings?: StageBinding[]; planReviewed?: true }
  | { type: "setStageBinding"; binding: StageBinding }
  | { type: "split"; clipId: string; atFrame: number }
  | { type: "roll"; leftClipId: string; rightClipId: string; deltaFrames: number }
  | { type: "setDialogueDucking"; enabled: boolean }
  | { type: "setVideoAudio"; clipId: string; audio: NonNullable<TimelineClip["audio"]> }
  | { type: "addAudio"; assetId: string; timelineStartTick: number; audioRole: NonNullable<TimelineClip["audioRole"]>; gain: number }
  | { type: "moveAudio"; trackId: string; clipId: string; timelineStartTick: number }
  | { type: "trimAudio"; trackId: string; clipId: string; sourceInTick: number; sourceOutTick: number }
  | { type: "setAudioGain"; trackId: string; clipId: string; gain: number }
  | { type: "removeAudio"; trackId: string; clipId: string }
  | { type: "setAudioPan"; trackId: string; clipId: string; pan: number }
  | { type: "setAudioClipMuted"; trackId: string; clipId: string; muted: boolean }
  | { type: "setAudioTrackMuted"; trackId: string; muted: boolean }
  | { type:"addEpisode";title:string }
  | { type:"selectEpisode";episodeId:string }
  | { type:"addShotTake";shotId:string;assetId:string }
  | { type:"registerShotGroup";assetId:string;rows:ShotGroupRow[];manualReviewed:true;boundarySource?:"manual"|"auto-detected-reviewed" }
  | { type:"adoptShotTake";takeId:string;subtitleReanchorReviewed?:true;fixedWindow?:true;windowEdit?:import("../timeline").WindowEdit }
  | { type:"setShotLock";shotId:string;locked:boolean }
  | {type:"setEpisodeOverlay";episodeId:string;document:OverlayDocument;timelineBasis:string}
  | {type:"setVideoTransition";rightClipId:string;transition?:VideoTransitionEdit}
  | { type:"setRetime";clipId:string;retime?:VideoRetime;audioPolicy?:"mute"|"replace" }
  | { type:"applySubtitleVoiceTracks" }
  | { type:"clearAppliedSubtitleVoiceTracks" }
  | { type:"setEpisodeSubtitles";episodeId:string;document:SubtitleDocument }
  | { type:"approveWordHighlight";recordId:string;characterId:string }
  | { type:"clearWordHighlight";lineId:string;language:string }
  | { type:"addFilmVariant";entityId:string;name:string;description?:string }
  | { type: "undo" }
  | { type: "redo" };
/** These messages only compile and quote. Only confirmCloud can authorize a normal desktop request. */
export type SingleCloudRequest =
  | { kind: 'cloudWriter'; projectId: string; revision: number; brief: string; targetSeconds: number; round: 1|2|3 }
  | { kind: "cloudDirector"; projectId: string; revision: number; targetSeconds?: number; maximumShotSeconds?: number }
  | { kind: "cloudImage"; projectId: string; revision: number; entityId: string; role: string; variantId?: string; visualDirection: string }
  | { kind: "cloudVideo"; projectId: string; revision: number; shotId: string; reshootMode?: "seam-bridge" | "tail-extend" | "local-comfy-control" | "shot-endpoints"; splitAtFrame?: number; nextShotId?: string; instruction?: string }
  | { kind: "cloudVoice"; projectId: string; revision: number; shotId: string; beatId: string; subtitle?: { lineId: string; language: string }; voice?: string; style?: string }
  | { kind: "cloudSpeechAlign"; projectId: string; revision: number; lineId: string; language: string; audioClipId: string; diarization?: boolean };
export type CloudDecision = {projectId:string; revision:number; digest:string} & (
  | {kind:"confirmCloud"; consent:true; paidLimitMicrosUsd?:number; preserveReviewStamp?:string}
  | {kind:"cancelCloud"}
);
export interface SingleCloudReview {
  projectId: string; projectTitle: string; revision: number; target: string;
  action: SingleCloudRequest["kind"]; digest: string; requestId: string;
  provider: string; account: string; accountId: string; credentialRevision: string;
  remoteProjectId: string; billingScope: string; model: string; modelVersion: string;
  checkedAt: number; expiresAt: number;
  paid: boolean; ceilingMicrosUsd: number; priceSource: string; reason?: string;
  independentWork?:{stamp:string;heldMicrosUsd:number;count:number};
  separateReview?: {oldId:string;visionId:string;heldMicrosUsd:number;stamp:string};
  bodySha256: string; requestText: string; details: string;
  media: {role:string; mimeType:string; sha256:string; byteLength:number}[];
}
export type SingleCloudResponse = {kind:"cloudReview";review:SingleCloudReview};
export type DesktopRequest = GroupSemanticRequest | ReleaseGroupSemantic | GroupCutRequest | ReleaseGroupCuts | SpeechAuditionRequest | ReleaseSpeechAudition | ProviderSettingsRequest | ExtraDesktopRequest | MediaSettingsRequest | ComfyDesktopRequest
  | import("./order-contract").OrderRequest
  | import("./letter-motion").LetterRequest
  | import("./fine-contract").FineRequest
  | import("./render-contract").RenderRequest
  | SingleCloudRequest | CloudDecision
  | {kind:"autoWriter";projectId:string;revision:number;brief:string;targetSeconds:number}
  | {kind:"stopAutoWriter";projectId:string}
  | {kind:"importConnection";origin:import("./import-connection").ImportOrigin}
  | {kind:"inspectComfy";origin:string}
  | VisionRequest
  | { kind: "new"; title: string; fixture: boolean; size?: "1080" | "360"; aspectRatio?: "16:9" | "9:16" }
  | {kind:"backupProject";projectId:string;revision:number}|{kind:"restoreProject"}
  | {kind:"exportSeries";projectId:string;revision:number;episodeIds:string[];normalizeAudio?:boolean}
  | { kind: "open" }
  | { kind: "close" }
  | { kind: "reopen" }
  | { kind: "snapshot" }
  | { kind: "import"; projectId: string; revision: number; mediaKind?: "reference" | "audio" }
  | { kind: "importScript"; projectId: string; revision: number }
  | { kind: "reference"; projectId: string; revision: number; assetId: string }
  | { kind: "animatic"; projectId: string; revision: number; guideVoices?: AnimaticVoiceSelection[] }
  | { kind: "edit"; projectId: string; revision: number; operationId: string; edit: RevisionEdit }
  | { kind: "frame"; projectId: string; revision: number; frame: number }
  | { kind: "preview"; projectId: string; revision: number; roomCut?: import("../film/room-cut").RoomCutCommand; normalizeAudio?:boolean }
  | { kind: "export"; projectId: string; revision: number; normalizeAudio?:boolean; letterTrial?:import("./letter-trial").TrialRequest }
  | { kind:"subtitleExport";projectId:string;revision:number }
  | { kind: "handoff"; projectId: string; revision: number; format?: HandoffFormat;normalizeAudio?:boolean }
  | {kind:"prepareBatch";projectId:string;revision:number;shotIds:string[]}
  | {kind:"authorizeBatch";projectId:string;revision:number;digest:string;paidLimitMicrosUsd?:number;sampleDigest?:string}
  | { kind: "cancelRender"; experimentalSpeechRequestId?:string };

export type AnimaticReceipt = Pick<AnimaticResult, "basisDigest" | "shots" | "audio">;

export type DesktopResponse = (GroupSemanticResult&{url:string}) | (GroupCutResult&{url?:string}) | ExtraDesktopResponse | ComfyWorkerData | (SpeechAuditionResult&{url:string})
  | import("./order-contract").OrderResponse
  | import("./letter-motion").LetterResponse
  | import("./fine-contract").FineAnswer
  | import("./render-contract").RenderAnswer
  | SingleCloudResponse
  | VisionResponse
  | {kind:"projectCopy";directory:string;projectId:string;revision:number}
  | {kind:"seriesExport";directory:string;written:number;reused:number}
  | {kind:"providerSettings";settings:ProviderSettingsView}
  | {kind:"mediaDoctor";result:MediaDoctorResult}
  | {kind:"comfyDoctor";origin:string;version:string;devices:readonly {name:string;type:string;vramTotal:number|null;vramFree:number|null}[];nodeCount:number;status:"metadata-only"}
  | { kind: "project"; directory: string; snapshot: Snapshot;instanceKey?:string;lastProjectWarning?:string }
  | { kind: "closed" }
  | { kind: "cancelled" }
  | { kind: "reference"; projectId: string; revision: number; assetId: string; url: string }
  | { kind: "animatic"; projectId: string; revision: number; url: string; receipt: AnimaticReceipt }
  | { kind: "frame"; projectId: string; revision: number; frame: number; url: string; subtitleNotes?:string[] }
  | { kind: "preview"; projectId: string; revision: number; url: string; durationTick: number; subtitleNotes?:string[] }
  | ({ kind: "handoff"; projectId: string; revision: number; episodeId?:string } & HandoffPayload)
  | { kind: "export"; projectId: string; revision: number; path: string; durationTick: number; sha256: string; qc?: QualityReport; qcError?: string;loudness?:LoudnessReport; subtitleNotes?:string[];
      trialReview?: import("./letter-output").TrialReview }
  | {kind:"subtitleExport";projectId:string;revision:number;path:string;cueCount:number}
  | {kind:"batchReview";review:BatchReview};

export type WorkerRequest = (GroupSemanticRequest&{outputPath:string;modelDirectory:string}) | ReleaseGroupSemantic | (GroupCutRequest&{outputPath:string}) | ReleaseGroupCuts | ExtraWorkerRequest | ComfyWorkerRequest | (SpeechAuditionRequest&{outputPath:string}) | ReleaseSpeechAudition
  | { kind: "new"; directory: string; title: string; fixture: boolean; size?: "1080" | "360"; aspectRatio?: "16:9" | "9:16" }
  | { kind: "open"; directory: string;expectedProjectId?:string }
  | { kind: "close" }
  | { kind: "snapshot" }
  | { kind: "pollExternalChanges" }
  | { kind: "observationSession"; projectId: string; observationId: string }
  | { kind: "import"; projectId: string; revision: number; paths: string[]; mediaKind?: "reference" | "audio" }
  | { kind: "importScript"; projectId: string; revision: number; path: string }
  | { kind: "reference"; projectId: string; revision: number; assetId: string; outputPath: string }
  | { kind: "animatic"; projectId: string; revision: number; outputPath: string; guideVoices?: AnimaticVoiceSelection[] }
  | { kind: "edit"; projectId: string; revision: number; operationId: string; edit: RevisionEdit }
  | { kind: "frame"; projectId: string; revision: number; frame: number; outputPath: string }
  | { kind: "preview"; projectId: string; revision: number; outputPath: string;roomCut?: import("../film/room-cut").RoomCutCommand;normalizeAudio?:boolean }
  | { kind: "export"; projectId: string; revision: number; episodeId?:string; validateOnly?:boolean; outputPath: string;normalizeAudio?:boolean; letterTrial?:import("./letter-trial").TrialRequest }
  | {kind:"subtitleExport";projectId:string;revision:number;outputPath:string}
  | { kind: "handoff"; projectId: string; revision: number; outputPath: string; format?: HandoffFormat;normalizeAudio?:boolean }
  | {kind:"prepareBatch";projectId:string;revision:number;shotIds:string[]}
  | {kind:"authorizeBatch";projectId:string;revision:number;digest:string;paidLimitMicrosUsd?:number;sampleDigest?:string}
  | { kind: "ingestReceipts"; projectId: string; receipts: import("../providers").UnclaimedReceipt[] }
  | { kind: "cancelRender"; experimentalSpeechRequestId?:string };

export type WorkerResponse = (GroupSemanticResult&{path:string}) | (GroupCutResult&{path?:string}) | ExtraWorkerResponse | ComfyWorkerData | (SpeechAuditionResult&{path:string})
  | {kind:"seriesValidated"}
  | { kind: "project"; directory: string; snapshot: Snapshot }
  | { kind: "externalUnchanged" }
  | { kind: "observationSession"; directory: string; manifest: import("../observations").ObservationManifest; existing: import("../core/observation-state").StoredObservation[] }
  | { kind: "receiptsIngested"; directory: string; snapshot: Snapshot; claimedIds: string[] }
  | { kind: "closed" }
  | { kind: "cancelled" }
  | { kind: "reference"; projectId: string; revision: number; assetId: string; path: string; mime: "image/png" | "image/jpeg" }
  | { kind: "animatic"; projectId: string; revision: number; path: string; receipt: AnimaticReceipt }
  | { kind: "frame"; projectId: string; revision: number; frame: number; path: string; subtitleNotes?:string[] }
  | { kind: "preview"; projectId: string; revision: number; path: string; durationTick: number; subtitleNotes?:string[] }
  | ({ kind: "handoff"; projectId: string; revision: number; episodeId?:string } & HandoffPayload)
  | { kind: "export"; projectId: string; revision: number; path: string; durationTick: number; sha256: string; qc?: QualityReport; qcError?: string;loudness?:LoudnessReport; subtitleNotes?:string[];
      trialWindow?: import("./letter-output").TrialWindow }
  | {kind:"subtitleExport";projectId:string;revision:number;path:string;cueCount:number}
  | {kind:"batchReview";review:BatchReview};

export type WorkerEnvelope = { id: string; request: WorkerRequest };
export type WorkerEvent = { ready: true } | WorkerReply;
export type WorkerReply =
  | { id: string; ok: true; response: WorkerResponse }
  | { id: string; ok: false; error: string };

export interface V4Desktop {
  request(message: DesktopRequest): Promise<DesktopResponse>;
  onExternalUpdate?(listener: (payload: { directory: string; snapshot: Snapshot; instanceKey?: string }) => void): () => void;
}
