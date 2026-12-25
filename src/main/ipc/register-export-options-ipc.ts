import { IPC_CHANNELS } from "../../shared/ipc-contract";
import type { ProjectExportOptions } from "../../shared/types/project-export-options";
import type { ProjectStore } from "../storage/project-store";
import { readProjectExportOptions, saveProjectExportOptions } from "../storage/project-export-options";
import type { AuthorizedIpcRegistrar } from "./ipc-helpers";

export function registerExportOptionsIpc(handle: AuthorizedIpcRegistrar, projects: ProjectStore): void {
  handle(IPC_CHANNELS.READ_PROJECT_EXPORT_OPTIONS, (projectId: string) => readProjectExportOptions(projects, projectId));
  handle(IPC_CHANNELS.SAVE_PROJECT_EXPORT_OPTIONS, (projectId: string, options: ProjectExportOptions, expectedRevision: number) => saveProjectExportOptions(projects, projectId, options, expectedRevision));
}
