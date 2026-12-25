import { IPC_CHANNELS } from "../../shared/ipc-contract";
import type { ResolveInterruptedDirectorScene } from "../../shared/types/director-recovery";
import type { ProjectStore } from "../storage/project-store";
import type { DirectorService } from "../skills/director-service";
import { listInterruptedDirectorScenes, resolveInterruptedDirectorScene } from "../storage/director-attempt-review";
import type { AuthorizedIpcRegistrar } from "./ipc-helpers";

export function registerDirectorRecoveryIpc(handle: AuthorizedIpcRegistrar, projects: ProjectStore, director: DirectorService): void {
  handle(IPC_CHANNELS.LIST_INTERRUPTED_DIRECTOR_SCENES, (input: { projectId: string; episodeId: string }) => listInterruptedDirectorScenes(projects, input.projectId, input.episodeId, director.isSceneRunActive(input.projectId, input.episodeId)));
  handle(IPC_CHANNELS.RESOLVE_INTERRUPTED_DIRECTOR_SCENE, (input: ResolveInterruptedDirectorScene) => resolveInterruptedDirectorScene(projects, input, director.isSceneRunActive(input.projectId, input.episodeId)));
}
