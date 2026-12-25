import { IPC_CHANNELS } from "../../shared/ipc-contract";
import type { VisualSpecContent, VisualSpecScope } from "../../shared/types/visual-spec";
import type { ProjectStore } from "../storage/project-store";
import { listVisualSpecVersions, saveVisualSpecVersion } from "../storage/visual-spec-store";
import type { AuthorizedIpcRegistrar } from "./ipc-helpers";
import { approveMotionReview } from "../storage/motion-review-store";

export function registerVisualSpecIpc(handle: AuthorizedIpcRegistrar, projects: ProjectStore): void {
  handle(IPC_CHANNELS.APPROVE_MOTION_REVIEW, (input: Parameters<typeof approveMotionReview>[1]) => approveMotionReview(projects, input));
  handle(IPC_CHANNELS.LIST_VISUAL_SPEC_VERSIONS, (input: { projectId: string; scope: VisualSpecScope; scopeId: string }) =>
    projects.withProjectDb(input.projectId, (db) => listVisualSpecVersions(db, input)));
  handle(IPC_CHANNELS.SAVE_VISUAL_SPEC_VERSION, (input: { projectId: string; scope: VisualSpecScope; scopeId: string; expectedRevision: number; content: VisualSpecContent; reason: string }) =>
    projects.withProjectDb(input.projectId, (db) => saveVisualSpecVersion(db, input)));
}
