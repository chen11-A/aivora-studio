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
import type {KdenliveExactVideoPackageResult,KdenliveExactAvStemPackageResult} from "../delivery/kdenlive-exact";
import type { QualityReport } from "../qc";
import type { BatchReview } from "../production/batch-review";
export type { BatchReview } from "../production/batch-review";
import type { SubtitleDocument } from "../subtitles";
import type { LoudnessReport } from "../media";
import type { TimelineDocument, TimelineClip, VideoRetime } from "../timeline";

// Only data crosses the isolated process boundary, never a repository or media bytes.
export type Snapshot = ProjectSnapshot<TimelineDocument>;
export type HandoffFormat = "otio" | "kdenlive";
export type HandoffPayload =
  | {format:"otio";result:OtioPackageResult}
  | {format:"kdenlive";result:KdenliveExactVideoPackageResult|KdenliveExactAvStemPackageResult};
export type RevisionEdit =
  | { type: "editScript"; scriptText: string }
  | { type: "renameProject"; title: string }
  | { type: "addScene"; title: string }
  | { type:"removeEmptyScene";sceneId:string }
  | { type: "addShot"; sceneId: string; title: string }
  | { type: "assignVideo"; shotId: string; assetId: string }
  | { type: "trim"; clipId: string; sourceInTick: number; sourceOutTick: number }
  | { type: "reorder"; clipIds: string[] }
  | { type: "setFilmOutline"; outline: FilmOutline }
  | { type: "proposeDirector" }
  | { type: "adjustProposal"; proposalId: string; shotId: string; durationTick: number }
  | { type: "adoptDirectorProposal"; proposalId: string }
  | { type: "addAssetCandidate"; entityId: string; assetId: string; variantId?:string; role?:ReferenceRole }
  | { type: "adoptAssetCandidate"; candidateId: string }
  | { type: "setSceneStage"; stage: SceneStage; bindings?: StageBinding[]; planReviewed?: true }
  | { type: "setStageBinding"; binding: StageBinding }
  | { type: "split"; clipId: string; atFrame: number }
  | { type: "roll"; leftClipId: string; rightClipId: string; deltaFrames: number }
  | { type: "setDialogueDucking"; enabled: boolean }
  | { type: "setVideoAudio"; clipId: string; audio: NonNullable<TimelineClip["audio"]> }
  | { type: "addAudio"; assetId: string; timelineStartTick: number; audioRole: NonNullable<TimelineClip["audioRole"]>; gain: number }
  | { type: "moveAudio"; trackId: string; clipId: string; timelineStartTick: number }
  | { type: "setAudioPan"; trackId: string; clipId: string; pan: number }
  | { type: "setAudioGain"; trackId: string; clipId: string; gain: number }
  | { type: "setAudioClipMuted"; trackId: string; clipId: string; muted: boolean }
  | { type: "setAudioTrackMuted"; trackId: string; muted: boolean }
  | { type:"addEpisode";title:string }
  | { type:"selectEpisode";episodeId:string }
  | { type:"addShotTake";shotId:string;assetId:string }
  | { type:"registerShotGroup";assetId:string;rows:ShotGroupRow[];manualReviewed:true }
  | { type:"adoptShotTake";takeId:string;subtitleReanchorReviewed?:true;fixedWindow?:true }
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
export type DesktopRequest = GroupSemanticRequest | ReleaseGroupSemantic | GroupCutRequest | ReleaseGroupCuts | SpeechAuditionRequest | ReleaseSpeechAudition | ProviderSettingsRequest | ExtraDesktopRequest | MediaSettingsRequest | ComfyDesktopRequest
  | {kind:"inspectComfy";origin:string}

  | { kind: "new"; title: string; fixture: boolean; size?: "1080" | "360" }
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
  | { kind: "preview"; projectId: string; revision: number; normalizeAudio?:boolean }
  | { kind: "export"; projectId: string; revision: number; normalizeAudio?:boolean }
  | { kind:"subtitleExport";projectId:string;revision:number }
  | { kind: "handoff"; projectId: string; revision: number; format?:HandoffFormat }
  | {kind:"prepareBatch";projectId:string;revision:number;shotIds:string[]}
  | {kind:"authorizeBatch";projectId:string;revision:number;digest:string}
  | { kind: "cancelRender" };

export type AnimaticReceipt = Pick<AnimaticResult, "basisDigest" | "shots" | "audio">;

export type DesktopResponse = (GroupSemanticResult&{url:string}) | (GroupCutResult&{url?:string}) | ExtraDesktopResponse | ComfyWorkerData | (SpeechAuditionResult&{url:string})
  | {kind:"providerSettings";settings:ProviderSettingsView}
  | {kind:"mediaDoctor";result:MediaDoctorResult}
  | {kind:"comfyDoctor";origin:string;version:string;devices:readonly {name:string;type:string;vramTotal:number|null;vramFree:number|null}[];nodeCount:number;status:"metadata-only"}
  | { kind: "project"; directory: string; snapshot: Snapshot;lastProjectWarning?:string }
  | { kind: "closed" }
  | { kind: "cancelled" }
  | { kind: "reference"; projectId: string; revision: number; assetId: string; url: string }
  | { kind: "animatic"; projectId: string; revision: number; url: string; receipt: AnimaticReceipt }
  | { kind: "frame"; projectId: string; revision: number; frame: number; url: string; subtitleNotes?:string[] }
  | { kind: "preview"; projectId: string; revision: number; url: string; durationTick: number; subtitleNotes?:string[] }
  | ({ kind: "handoff"; projectId: string; revision: number; episodeId?:string } & HandoffPayload)
  | { kind: "export"; projectId: string; revision: number; path: string; durationTick: number; sha256: string; qc?: QualityReport; qcError?: string;loudness?:LoudnessReport; subtitleNotes?:string[] }
  | {kind:"subtitleExport";projectId:string;revision:number;path:string;cueCount:number}
  | {kind:"batchReview";review:BatchReview};

export type WorkerRequest = (GroupSemanticRequest&{outputPath:string;modelDirectory:string}) | ReleaseGroupSemantic | (GroupCutRequest&{outputPath:string}) | ReleaseGroupCuts | ExtraWorkerRequest | ComfyWorkerRequest | (SpeechAuditionRequest&{outputPath:string}) | ReleaseSpeechAudition
  | { kind: "new"; directory: string; title: string; fixture: boolean; size?: "1080" | "360" }
  | { kind: "open"; directory: string;expectedProjectId?:string }
  | { kind: "close" }
  | { kind: "snapshot" }
  | { kind: "import"; projectId: string; revision: number; paths: string[]; mediaKind?: "reference" | "audio" }
  | { kind: "importScript"; projectId: string; revision: number; path: string }
  | { kind: "reference"; projectId: string; revision: number; assetId: string; outputPath: string }
  | { kind: "animatic"; projectId: string; revision: number; outputPath: string; guideVoices?: AnimaticVoiceSelection[] }
  | { kind: "edit"; projectId: string; revision: number; operationId: string; edit: RevisionEdit }
  | { kind: "frame"; projectId: string; revision: number; frame: number; outputPath: string }
  | { kind: "preview"; projectId: string; revision: number; outputPath: string;normalizeAudio?:boolean }
  | { kind: "export"; projectId: string; revision: number; outputPath: string;normalizeAudio?:boolean }
  | {kind:"subtitleExport";projectId:string;revision:number;outputPath:string}
  | { kind: "handoff"; projectId: string; revision: number; outputPath: string; format?:HandoffFormat }
  | {kind:"prepareBatch";projectId:string;revision:number;shotIds:string[]}
  | {kind:"authorizeBatch";projectId:string;revision:number;digest:string}
  | { kind: "cancelRender" };

export type WorkerResponse = (GroupSemanticResult&{path:string}) | (GroupCutResult&{path?:string}) | ExtraWorkerResponse | ComfyWorkerData | (SpeechAuditionResult&{path:string})
  | { kind: "project"; directory: string; snapshot: Snapshot }
  | { kind: "closed" }
  | { kind: "cancelled" }
  | { kind: "reference"; projectId: string; revision: number; assetId: string; path: string; mime: "image/png" | "image/jpeg" }
  | { kind: "animatic"; projectId: string; revision: number; path: string; receipt: AnimaticReceipt }
  | { kind: "frame"; projectId: string; revision: number; frame: number; path: string; subtitleNotes?:string[] }
  | { kind: "preview"; projectId: string; revision: number; path: string; durationTick: number; subtitleNotes?:string[] }
  | ({ kind: "handoff"; projectId: string; revision: number; episodeId?:string } & HandoffPayload)
  | { kind: "export"; projectId: string; revision: number; path: string; durationTick: number; sha256: string; qc?: QualityReport; qcError?: string;loudness?:LoudnessReport; subtitleNotes?:string[] }
  | {kind:"subtitleExport";projectId:string;revision:number;path:string;cueCount:number}
  | {kind:"batchReview";review:BatchReview};

export type WorkerEnvelope = { id: string; request: WorkerRequest };
export type WorkerEvent = { ready: true } | WorkerReply;
export type WorkerReply =
  | { id: string; ok: true; response: WorkerResponse }
  | { id: string; ok: false; error: string };

export interface V4Desktop {
  request(message: DesktopRequest): Promise<DesktopResponse>;
}
