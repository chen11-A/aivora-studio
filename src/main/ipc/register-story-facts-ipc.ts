import { IPC_CHANNELS } from "../../shared/ipc-contract";
import type { StoryFactInput } from "../../shared/types/story-facts";
import { appendStoryFact, listStoryFacts } from "../storage/story-facts";
import type { ProjectStore } from "../storage/project-store";
import type { AuthorizedIpcRegistrar } from "./ipc-helpers";
import { previewStoryFactBinding, saveStoryFactBinding } from "../storage/story-fact-bindings";

export function registerStoryFactsIpc(handle: AuthorizedIpcRegistrar, projects: ProjectStore): void {
  handle(IPC_CHANNELS.LIST_STORY_FACTS, (input: { projectId: string; branch: string }) => listStoryFacts(projects, input.projectId, input.branch));
  handle(IPC_CHANNELS.APPEND_STORY_FACT, (input: StoryFactInput) => appendStoryFact(projects, input));
  handle(IPC_CHANNELS.PREVIEW_STORY_FACT_BINDING, (input: { projectId: string; shotId: string; branch: string; beforeOrder: number }) => previewStoryFactBinding(projects, input));
  handle(IPC_CHANNELS.SAVE_STORY_FACT_BINDING, (input: { projectId: string; shotId: string; branch: string; beforeOrder: number; expectedDigest: string }) => saveStoryFactBinding(projects, input));
}
