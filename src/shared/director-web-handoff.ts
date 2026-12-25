import type { DirectorProposal } from "./types/jobs";
import type { ScreenwriterSceneDraft } from "./types/story-pipeline";

export const GEMINI_DIRECTOR_WEB_URL = "https://gemini.google.com/app";
export const WEB_DIRECTOR_SOURCE = "Gemini 网页回填（人工导入，未验证来源）";
export const ANTIGRAVITY_DIRECTOR_SOURCE = "Google Antigravity 导演 Agent（本机 CLI）";
export const MAX_WEB_DIRECTOR_REPLY = 512_000;

export type DirectorSplitInput = {
  projectId: string;
  episodeId: string;
  softTargetShotsPerScene?: number;
  sceneDrafts?: ScreenwriterSceneDraft[];
  mode?: "ai" | "offline";
  offlineOption?: "conservative" | "compact";
  storyFactSelection?: import("./types/story-facts").StoryFactSelection;
  antigravity?: { kind: "run" } | { kind: "cancel" };
  webHandoff?: { kind: "prepare" } | { kind: "import"; ticket: string; reply: string };
};

export type DirectorSplitResult = {
  ok: boolean;
  message: string;
  errorCode?: "AUTH_VAULT_UNAVAILABLE" | "OAUTH_NOT_LOGGED_IN" | "NO_SCRIPT_MODEL";
  proposal?: DirectorProposal;
  webHandoff?: { ticket: string; prompt: string };
};
