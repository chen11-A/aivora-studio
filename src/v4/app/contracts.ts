import type { ProjectSnapshot } from "../core";
import type { TimelineDocument } from "../timeline";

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
  | { type: "undo" }
  | { type: "redo" };
export type DesktopRequest =
  | { kind: "new"; title: string; fixture: boolean }
  | { kind: "open" }
  | { kind: "close" }
  | { kind: "reopen" }
  | { kind: "snapshot" }
  | { kind: "import"; projectId: string; revision: number }
  | { kind: "edit"; projectId: string; revision: number; operationId: string; edit: RevisionEdit }
  | { kind: "frame"; projectId: string; revision: number; frame: number }
  | { kind: "preview"; projectId: string; revision: number }
  | { kind: "export"; projectId: string; revision: number }
  | { kind: "cancelRender" };

export type DesktopResponse =
  | { kind: "project"; directory: string; snapshot: Snapshot }
  | { kind: "closed" }
  | { kind: "cancelled" }
  | { kind: "frame"; projectId: string; revision: number; frame: number; url: string }
  | { kind: "preview"; projectId: string; revision: number; url: string; durationTick: number }
  | { kind: "export"; projectId: string; revision: number; path: string; durationTick: number; sha256: string };

export type WorkerRequest =
  | { kind: "new"; directory: string; title: string; fixture: boolean }
  | { kind: "open"; directory: string }
  | { kind: "close" }
  | { kind: "snapshot" }
  | { kind: "import"; projectId: string; revision: number; paths: string[] }
  | { kind: "edit"; projectId: string; revision: number; operationId: string; edit: RevisionEdit }
  | { kind: "frame"; projectId: string; revision: number; frame: number; outputPath: string }
  | { kind: "preview"; projectId: string; revision: number; outputPath: string }
  | { kind: "export"; projectId: string; revision: number; outputPath: string }
  | { kind: "cancelRender" };

export type WorkerResponse =
  | { kind: "project"; directory: string; snapshot: Snapshot }
  | { kind: "closed" }
  | { kind: "cancelled" }
  | { kind: "frame"; projectId: string; revision: number; frame: number; path: string }
  | { kind: "preview"; projectId: string; revision: number; path: string; durationTick: number }
  | { kind: "export"; projectId: string; revision: number; path: string; durationTick: number; sha256: string };

export type WorkerEnvelope = { id: string; request: WorkerRequest };
export type WorkerEvent = { ready: true } | WorkerReply;
export type WorkerReply =
  | { id: string; ok: true; response: WorkerResponse }
  | { id: string; ok: false; error: string };

export interface V4Desktop {
  request(message: DesktopRequest): Promise<DesktopResponse>;
}
