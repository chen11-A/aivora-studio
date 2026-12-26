import type { ProjectWorkspace } from "./domain";
import type {
  AstraAppliedChange,
  AstraApplyChangeInput,
  AstraLocalToolResult,
  AstraRunLocalToolInput,
  AstraSuggestToolsInput,
  AstraToolSuggestionTurn,
  AstraUndoChangeInput,
} from "./astra-local-tools";
import type {
  StoryFactBinding,
  StoryFactProjection,
  StoryFactRawInput,
} from "./story-facts";
import type {
  EffectiveVisualSpec,
  FreezeVisualSpecVersionInput,
  SaveVisualSpecVersionInput,
  SaveVisualSpecVersionResult,
  TakeVisualSpecProvenance,
  VisualSpecImpactReport,
  VisualSpecScope,
  VisualSpecVersion,
} from "./visual-spec";

/**
 * v3.3 Story area IPC contract (owned exclusively by the story worktree).
 * Preload-safe: type-only imports (zero zod or Node runtime imports).
 */
export const V33_STORY_IPC_CHANNELS = {
  // R51 Visual spec (project / scene / shot inheritance & provenance)
  STORY_LIST_VISUAL_SPEC_VERSIONS: "aivora:v33:story:visual-spec-list",
  STORY_PREVIEW_VISUAL_SPEC_IMPACT: "aivora:v33:story:visual-spec-impact",
  STORY_SAVE_VISUAL_SPEC_VERSION: "aivora:v33:story:visual-spec-save",
  STORY_FREEZE_VISUAL_SPEC_VERSION: "aivora:v33:story:visual-spec-freeze",
  STORY_RESOLVE_EFFECTIVE_VISUAL_SPEC: "aivora:v33:story:visual-spec-resolve",
  STORY_GET_TAKE_VISUAL_SPEC_PROVENANCE: "aivora:v33:story:visual-spec-take-provenance",
  STORY_RECORD_TAKE_VISUAL_SPEC_PROVENANCE: "aivora:v33:story:visual-spec-record-take-provenance",

  // R53 Cross-episode story facts, knowledge projection & shot bindings
  STORY_LIST_FACT_BRANCHES: "aivora:v33:story:facts-branches",
  STORY_LIST_FACTS: "aivora:v33:story:facts-list",
  STORY_APPEND_FACT: "aivora:v33:story:facts-append",
  STORY_PREVIEW_FACT_BINDING: "aivora:v33:story:facts-preview-binding",
  STORY_SAVE_FACT_BINDING: "aivora:v33:story:facts-save-binding",
  STORY_GET_FACT_BINDING: "aivora:v33:story:facts-get-binding",
  STORY_ACK_FACT_EXCEPTION: "aivora:v33:story:facts-ack-exception",

  // R46 Astra local tools controlled loop
  STORY_ASTRA_SUGGEST_TOOLS: "aivora:v33:story:astra-suggest",
  STORY_ASTRA_LIST_TURNS: "aivora:v33:story:astra-list-turns",
  STORY_ASTRA_RUN_TOOL: "aivora:v33:story:astra-run-tool",
  STORY_ASTRA_APPLY_CHANGE: "aivora:v33:story:astra-apply-change",
  STORY_ASTRA_UNDO_CHANGE: "aivora:v33:story:astra-undo-change",
  STORY_ASTRA_LIST_CHANGES: "aivora:v33:story:astra-list-changes",
} as const;

export interface V33StoryDesktopApi {
  // R51 Visual Spec
  listVisualSpecVersions: (input: {
    projectId: string;
    scope: VisualSpecScope;
    scopeId: string;
  }) => Promise<VisualSpecVersion[]>;
  previewVisualSpecImpact: (input: {
    projectId: string;
    scope: VisualSpecScope;
    scopeId: string;
    reviewEpisodeId?: string;
  }) => Promise<VisualSpecImpactReport & {
    takeReviewNotices?: Array<{ takeId: string; notice: string }>;
  }>;
  saveVisualSpecVersion: (
    input: SaveVisualSpecVersionInput,
  ) => Promise<SaveVisualSpecVersionResult>;
  freezeVisualSpecVersion: (
    input: FreezeVisualSpecVersionInput,
  ) => Promise<VisualSpecVersion>;
  resolveEffectiveVisualSpec: (input: {
    projectId: string;
    shotId: string;
  }) => Promise<EffectiveVisualSpec>;
  getTakeVisualSpecProvenance: (input: {
    projectId: string;
    shotId: string;
  }) => Promise<TakeVisualSpecProvenance[]>;
  recordTakeVisualSpecProvenance: (input: {
    projectId: string;
    shotId: string;
    takeId: string;
  }) => Promise<TakeVisualSpecProvenance>;

  // R53 Story Facts
  listStoryFactBranches: (input: { projectId: string }) => Promise<string[]>;
  listStoryFacts: (input: {
    projectId: string;
    branch: string;
    beforeOrder?: number | null;
  }) => Promise<StoryFactProjection>;
  appendStoryFact: (input: StoryFactRawInput) => Promise<StoryFactProjection>;
  previewStoryFactBinding: (input: {
    projectId: string;
    shotId: string;
    branch: string;
    beforeOrder: number;
  }) => Promise<StoryFactBinding>;
  saveStoryFactBinding: (input: {
    projectId: string;
    shotId: string;
    branch: string;
    beforeOrder: number;
    expectedDigest: string;
  }) => Promise<StoryFactBinding>;
  getStoryFactBinding: (input: {
    projectId: string;
    shotId: string;
  }) => Promise<StoryFactBinding | null>;
  acknowledgeStoryFactException: (input: {
    projectId: string;
    shotId: string;
    conflictKey: string;
    reason: string;
    clear?: boolean;
  }) => Promise<StoryFactBinding>;

  // R46 Astra Local Tools
  suggestAstraLocalTools: (input: AstraSuggestToolsInput) => Promise<AstraToolSuggestionTurn>;
  listAstraSuggestionTurns: (input: {
    projectId: string;
    shotId: string;
  }) => Promise<AstraToolSuggestionTurn[]>;
  runAstraLocalTool: (input: AstraRunLocalToolInput) => Promise<AstraLocalToolResult>;
  applyAstraLocalChange: (
    input: AstraApplyChangeInput,
  ) => Promise<{ changeId: string; workspace: ProjectWorkspace }>;
  undoAstraLocalChange: (input: AstraUndoChangeInput) => Promise<ProjectWorkspace>;
  listAstraLocalChanges: (input: {
    projectId: string;
    turnId: string;
  }) => Promise<AstraAppliedChange[]>;
}

export const V33_STORY_INVOKE_SPEC: {
  [K in keyof V33StoryDesktopApi]: (typeof V33_STORY_IPC_CHANNELS)[keyof typeof V33_STORY_IPC_CHANNELS];
} = {
  listVisualSpecVersions: V33_STORY_IPC_CHANNELS.STORY_LIST_VISUAL_SPEC_VERSIONS,
  previewVisualSpecImpact: V33_STORY_IPC_CHANNELS.STORY_PREVIEW_VISUAL_SPEC_IMPACT,
  saveVisualSpecVersion: V33_STORY_IPC_CHANNELS.STORY_SAVE_VISUAL_SPEC_VERSION,
  freezeVisualSpecVersion: V33_STORY_IPC_CHANNELS.STORY_FREEZE_VISUAL_SPEC_VERSION,
  resolveEffectiveVisualSpec: V33_STORY_IPC_CHANNELS.STORY_RESOLVE_EFFECTIVE_VISUAL_SPEC,
  getTakeVisualSpecProvenance: V33_STORY_IPC_CHANNELS.STORY_GET_TAKE_VISUAL_SPEC_PROVENANCE,
  recordTakeVisualSpecProvenance: V33_STORY_IPC_CHANNELS.STORY_RECORD_TAKE_VISUAL_SPEC_PROVENANCE,
  listStoryFactBranches: V33_STORY_IPC_CHANNELS.STORY_LIST_FACT_BRANCHES,
  listStoryFacts: V33_STORY_IPC_CHANNELS.STORY_LIST_FACTS,
  appendStoryFact: V33_STORY_IPC_CHANNELS.STORY_APPEND_FACT,
  previewStoryFactBinding: V33_STORY_IPC_CHANNELS.STORY_PREVIEW_FACT_BINDING,
  saveStoryFactBinding: V33_STORY_IPC_CHANNELS.STORY_SAVE_FACT_BINDING,
  getStoryFactBinding: V33_STORY_IPC_CHANNELS.STORY_GET_FACT_BINDING,
  acknowledgeStoryFactException: V33_STORY_IPC_CHANNELS.STORY_ACK_FACT_EXCEPTION,
  suggestAstraLocalTools: V33_STORY_IPC_CHANNELS.STORY_ASTRA_SUGGEST_TOOLS,
  listAstraSuggestionTurns: V33_STORY_IPC_CHANNELS.STORY_ASTRA_LIST_TURNS,
  runAstraLocalTool: V33_STORY_IPC_CHANNELS.STORY_ASTRA_RUN_TOOL,
  applyAstraLocalChange: V33_STORY_IPC_CHANNELS.STORY_ASTRA_APPLY_CHANGE,
  undoAstraLocalChange: V33_STORY_IPC_CHANNELS.STORY_ASTRA_UNDO_CHANGE,
  listAstraLocalChanges: V33_STORY_IPC_CHANNELS.STORY_ASTRA_LIST_CHANGES,
};
