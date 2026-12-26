import type { BrowserWindow, IpcMainInvokeEvent } from "electron";
import type { OAuthManager } from "../auth/auth-manager";
import type { GenerationJobQueue } from "../jobs/job-queue";
import type { DirectorService } from "../skills/director-service";
import type { GlobalConfigStore } from "../storage/global-store";
import type { ProjectStore } from "../storage/project-store";

/** Shared dependency bag for every v3.3 area IPC registrar (export/director/spatial/safety/story). */
export type V33IpcDeps = {
  projects: ProjectStore;
  globalConfig: GlobalConfigStore;
  oauth?: OAuthManager;
  jobQueue: GenerationJobQueue;
  director: DirectorService;
  getWindow: () => BrowserWindow | null;
  allowedRevealPaths: Set<string>;
  assertAuthorized: (event: IpcMainInvokeEvent) => void;
  fetcher?: typeof fetch;
};