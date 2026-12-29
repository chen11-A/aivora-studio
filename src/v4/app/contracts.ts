import type { ProjectSnapshot } from "../core";
import type { FilmOutline } from "../film";
import type { AnimaticResult } from "../animatic";
import type { SceneStage, StageBinding } from "../stage";
import type { OtioPackageResult } from "../delivery";
import type { QualityReport } from "../qc";
import type { TimelineDocument, TimelineClip } from "../timeline";

// Only data crosses the isolated process boundary, never a repository or media bytes.
export type Snapshot = ProjectSnapshot<TimelineDocument>;
export type RevisionEdit =
  | { type: "editScript"; scriptText: string }
  | { type: "renameProject"; title: string }
  | { type: "addScene"; title: string }
  | { type: "addShot"; sceneId: string; title: string }
  | { type: "assignVideo"; shotId: string; assetId: string }
  | { type: "trim"; clipId: string; sourceInTick: number; sourceOutTick: number }
  | { type: "reorder"; clipIds: string[] }
  | { type: "setFilmOutline"; outline: FilmOutline }
  | { type: "proposeDirector" }
  | { type: "adjustProposal"; proposalId: string; shotId: string; durationTick: number }
  | { type: "adoptDirectorProposal"; proposalId: string }
  | { type: "addAssetCandidate"; entityId: string; assetId: string }
  | { type: "adoptAssetCandidate"; candidateId: string }
  | { type: "setSceneStage"; stage: SceneStage; bindings?: StageBinding[] }
  | { type: "setStageBinding"; binding: StageBinding }
  | { type: "split"; clipId: string; atFrame: number }
  | { type: "roll"; leftClipId: string; rightClipId: string; deltaFrames: number }
  | { type: "setVideoAudio"; clipId: string; audio: NonNullable<TimelineClip["audio"]> }
  | { type: "addAudio"; assetId: string; timelineStartTick: number; audioRole: NonNullable<TimelineClip["audioRole"]>; gain: number }
  | { type: "moveAudio"; trackId: string; clipId: string; timelineStartTick: number }
  | { type: "undo" }
  | { type: "redo" };
export type DesktopRequest =
  | { kind: "new"; title: string; fixture: boolean; size?: "1080" | "360" }
  | { kind: "open" }
  | { kind: "close" }
  | { kind: "reopen" }
  | { kind: "snapshot" }
  | { kind: "import"; projectId: string; revision: number; mediaKind?: "reference" | "audio" }
  | { kind: "importScript"; projectId: string; revision: number }
  | { kind: "reference"; projectId: string; revision: number; assetId: string }
  | { kind: "animatic"; projectId: string; revision: number }
  | { kind: "edit"; projectId: string; revision: number; operationId: string; edit: RevisionEdit }
  | { kind: "frame"; projectId: string; revision: number; frame: number }
  | { kind: "preview"; projectId: string; revision: number }
  | { kind: "export"; projectId: string; revision: number }
  | { kind: "handoff"; projectId: string; revision: number }
  | { kind: "cancelRender" };

export type AnimaticReceipt = Pick<AnimaticResult, "basisDigest" | "shots" | "audio">;

export type DesktopResponse =
  | { kind: "project"; directory: string; snapshot: Snapshot }
  | { kind: "closed" }
  | { kind: "cancelled" }
  | { kind: "reference"; projectId: string; revision: number; assetId: string; url: string }
  | { kind: "animatic"; projectId: string; revision: number; url: string; receipt: AnimaticReceipt }
  | { kind: "frame"; projectId: string; revision: number; frame: number; url: string }
  | { kind: "preview"; projectId: string; revision: number; url: string; durationTick: number }
  | { kind: "handoff"; projectId: string; revision: number; result: OtioPackageResult }
  | { kind: "export"; projectId: string; revision: number; path: string; durationTick: number; sha256: string; qc?: QualityReport; qcError?: string };

export type WorkerRequest =
  | { kind: "new"; directory: string; title: string; fixture: boolean; size?: "1080" | "360" }
  | { kind: "open"; directory: string }
  | { kind: "close" }
  | { kind: "snapshot" }
  | { kind: "import"; projectId: string; revision: number; paths: string[]; mediaKind?: "reference" | "audio" }
  | { kind: "importScript"; projectId: string; revision: number; path: string }
  | { kind: "reference"; projectId: string; revision: number; assetId: string; outputPath: string }
  | { kind: "animatic"; projectId: string; revision: number; outputPath: string }
  | { kind: "edit"; projectId: string; revision: number; operationId: string; edit: RevisionEdit }
  | { kind: "frame"; projectId: string; revision: number; frame: number; outputPath: string }
  | { kind: "preview"; projectId: string; revision: number; outputPath: string }
  | { kind: "export"; projectId: string; revision: number; outputPath: string }
  | { kind: "handoff"; projectId: string; revision: number; outputPath: string }
  | { kind: "cancelRender" };

export type WorkerResponse =
  | { kind: "project"; directory: string; snapshot: Snapshot }
  | { kind: "closed" }
  | { kind: "cancelled" }
  | { kind: "reference"; projectId: string; revision: number; assetId: string; path: string; mime: "image/png" | "image/jpeg" }
  | { kind: "animatic"; projectId: string; revision: number; path: string; receipt: AnimaticReceipt }
  | { kind: "frame"; projectId: string; revision: number; frame: number; path: string }
  | { kind: "preview"; projectId: string; revision: number; path: string; durationTick: number }
  | { kind: "handoff"; projectId: string; revision: number; result: OtioPackageResult }
  | { kind: "export"; projectId: string; revision: number; path: string; durationTick: number; sha256: string; qc?: QualityReport; qcError?: string };

export type WorkerEnvelope = { id: string; request: WorkerRequest };
export type WorkerEvent = { ready: true } | WorkerReply;
export type WorkerReply =
  | { id: string; ok: true; response: WorkerResponse }
  | { id: string; ok: false; error: string };

export interface V4Desktop {
  request(message: DesktopRequest): Promise<DesktopResponse>;
}
