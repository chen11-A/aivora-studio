import type { ProjectWorkspace } from "./domain";

export type GridLayout = "2x2" | "3x3";
export type GridAssignMode = "multi_shot" | "single_shot_candidates";

export type SkillMdStage = "screenplay" | "storyboard" | "cast" | "continuity";

export type SafeSkillDocumentView = {
  id: string;
  name: string;
  version: string;
  stage: SkillMdStage;
  sha256: string;
  body: string;
  rawMarkdown: string;
  isDefault: boolean;
};

export type ActiveProjectSkills = {
  screenplaySkillId: string;
  storyboardSkillId: string;
};

export type SkillLibrarySnapshot = {
  skills: SafeSkillDocumentView[];
  active: ActiveProjectSkills;
};

export type PreGenQcSeverity = "warn" | "info";

export type PreGenQcCategory =
  | "action_overload"
  | "repeated_framing"
  | "unlocked_asset_ref"
  | "dialogue_duration_risk"
  | "first_last_crossfade_risk"
  | "dialogue_staging_risk"
  | "opening_hook"
  | "ending_hook";

export type PreGenQcIssue = {
  id: string;
  severity: PreGenQcSeverity;
  category: PreGenQcCategory;
  shotId: string;
  shotIndex: number;
  shotTitle: string;
  message: string;
  suggestion: string;
};

export type PreGenQcReport = {
  episodeId: string;
  totalShots: number;
  warnCount: number;
  infoCount: number;
  issues: PreGenQcIssue[];
  summary: string;
};

export type TurnaroundPromptResult = {
  ok: boolean;
  assetId?: string;
  prompt?: string;
  message: string;
};

export type GridKeyframePromptResult = {
  ok: boolean;
  layout: GridLayout;
  cellCount: number;
  prompt: string;
  targetShotIds: string[];
  targetLabels?: string[];
  sceneTitle?: string;
  message: string;
};

export type SplitGridAssignResult = {
  ok: boolean;
  layout?: GridLayout;
  assignedCount?: number;
  assignedShotIds?: string[];
  workspace?: ProjectWorkspace;
  message: string;
};

export type AudioWaveformPeaksResult = {
  ok: boolean;
  peaks: number[];
  durationSec: number;
  cached?: boolean;
  message?: string;
};

export const V22_IPC_CHANNELS = {
  CREATIVE_TURNAROUND_PROMPT: "creative:turnaround-prompt",
  CREATIVE_GRID_PROMPT: "creative:grid-prompt",
  CREATIVE_SPLIT_GRID_AND_ASSIGN: "creative:split-grid-and-assign",
  SKILLS_LIST: "skills:list",
  SKILLS_SAVE: "skills:save",
  SKILLS_SET_ACTIVE: "skills:set-active",
  MEDIA_AUDIO_WAVEFORM: "media:audio-waveform",
} as const;

export type AivoraV22DesktopApi = {
  buildTurnaroundPrompt: (input: { projectId: string; assetId: string }) => Promise<TurnaroundPromptResult>;
  buildGridKeyframePrompt: (input: {
    projectId: string;
    episodeId: string;
    startShotId: string;
    layout: GridLayout;
    mode: GridAssignMode;
  }) => Promise<GridKeyframePromptResult>;
  splitGridImageAndAssign: (input: {
    projectId: string;
    episodeId: string;
    startShotId: string;
    layout: GridLayout;
    mode: GridAssignMode;
    targetShotIds?: string[];
    sourceFilePath?: string;
  }) => Promise<SplitGridAssignResult>;
  listSkillTemplates: (projectId: string) => Promise<SkillLibrarySnapshot>;
  saveSkillTemplate: (input: {
    projectId: string;
    id: string;
    rawMarkdown: string;
  }) => Promise<{ ok: boolean; skill?: SafeSkillDocumentView; snapshot?: SkillLibrarySnapshot; message: string }>;
  setActiveProjectSkills: (input: {
    projectId: string;
    screenplaySkillId?: string;
    storyboardSkillId?: string;
    expectedSha256?: string;
    disable?: boolean;
  }) => Promise<{ ok: boolean; active?: ActiveProjectSkills; message: string }>;
  getAudioWaveformPeaks: (input: {
    projectId: string;
    mediaPath: string;
    bins?: number;
  }) => Promise<AudioWaveformPeaksResult>;
};
