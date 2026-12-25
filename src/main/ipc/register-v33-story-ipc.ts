import { V33_STORY_IPC_CHANNELS } from "../../shared/types/v33-story-ipc";
import type {
  AstraApplyChangeInput,
  AstraRunLocalToolInput,
  AstraSuggestToolsInput,
  AstraUndoChangeInput,
} from "../../shared/types/astra-local-tools";
import type { StoryFactRawInput } from "../../shared/types/story-facts";
import type {
  FreezeVisualSpecVersionInput,
  SaveVisualSpecVersionInput,
  VisualSpecScope,
} from "../../shared/types/visual-spec";
import {
  applyAstraLocalChange,
  listAstraLocalChanges,
  listAstraSuggestionTurns,
  runAstraLocalTool,
  suggestAstraLocalTools,
  undoAstraLocalChange,
} from "../skills/astra-local-tools";
import { resolveEffectiveVisualSpec } from "../skills/visual-spec-snapshot";
import {
  acknowledgeStoryFactException,
  currentStoryFactBinding,
  previewStoryFactBinding,
  saveStoryFactBinding,
} from "../storage/story-fact-bindings";
import {
  appendStoryFact,
  listStoryFactBranches,
  listStoryFacts,
} from "../storage/story-facts";
import {
  computeVisualSpecImpact,
  freezeVisualSpecVersion,
  listTakeVisualSpecProvenanceForShot,
  listVisualSpecVersions,
  loadLatestVisualSpecs,
  recordTakeVisualSpecProvenance,
  saveVisualSpecVersion,
} from "../storage/visual-spec-store";
import { createAuthorizedIpcRegistrar } from "./ipc-helpers";
import type { V33IpcDeps } from "./v33-ipc-deps";

/** Registers v3.3 Story area ipcMain handlers via createAuthorizedIpcRegistrar(deps.assertAuthorized). */
export function registerV33StoryIpcHandlers(deps: V33IpcDeps): void {
  const handle = createAuthorizedIpcRegistrar(deps.assertAuthorized);
  const { projects } = deps;

  // R51 Visual Spec
  handle(
    V33_STORY_IPC_CHANNELS.STORY_LIST_VISUAL_SPEC_VERSIONS,
    (input: { projectId: string; scope: VisualSpecScope; scopeId: string }) =>
      projects.withProjectDb(input.projectId, (db) => listVisualSpecVersions(db, input)),
  );

  handle(
    V33_STORY_IPC_CHANNELS.STORY_PREVIEW_VISUAL_SPEC_IMPACT,
    (input: { projectId: string; scope: VisualSpecScope; scopeId: string }) => {
      const ws = projects.openProject(input.projectId);
      const latest = projects.withProjectDb(input.projectId, (db) =>
        loadLatestVisualSpecs(db, input.projectId),
      );
      return computeVisualSpecImpact(ws, { scope: input.scope, scopeId: input.scopeId }, latest);
    },
  );

  handle(
    V33_STORY_IPC_CHANNELS.STORY_SAVE_VISUAL_SPEC_VERSION,
    (input: SaveVisualSpecVersionInput) => {
      const version = projects.withProjectDb(input.projectId, (db) =>
        saveVisualSpecVersion(db, input),
      );
      const ws = projects.openProject(input.projectId);
      const latest = projects.withProjectDb(input.projectId, (db) =>
        loadLatestVisualSpecs(db, input.projectId),
      );
      const impact = computeVisualSpecImpact(
        ws,
        { scope: input.scope, scopeId: input.scopeId },
        latest,
      );
      return { version, impact };
    },
  );

  handle(
    V33_STORY_IPC_CHANNELS.STORY_FREEZE_VISUAL_SPEC_VERSION,
    (input: FreezeVisualSpecVersionInput) =>
      projects.withProjectDb(input.projectId, (db) => freezeVisualSpecVersion(db, input)),
  );

  handle(
    V33_STORY_IPC_CHANNELS.STORY_RESOLVE_EFFECTIVE_VISUAL_SPEC,
    (input: { projectId: string; shotId: string }) => {
      const ws = projects.openProject(input.projectId);
      return resolveEffectiveVisualSpec(ws, input.shotId, { projects });
    },
  );

  handle(
    V33_STORY_IPC_CHANNELS.STORY_GET_TAKE_VISUAL_SPEC_PROVENANCE,
    (input: { projectId: string; shotId: string }) =>
      projects.withProjectDb(input.projectId, (db) =>
        listTakeVisualSpecProvenanceForShot(db, input.projectId, input.shotId),
      ),
  );

  handle(
    V33_STORY_IPC_CHANNELS.STORY_RECORD_TAKE_VISUAL_SPEC_PROVENANCE,
    (input: { projectId: string; shotId: string; takeId: string }) => {
      const ws = projects.openProject(input.projectId);
      const spec = resolveEffectiveVisualSpec(ws, input.shotId, { projects });
      return projects.withProjectDb(input.projectId, (db) =>
        recordTakeVisualSpecProvenance(db, {
          takeId: input.takeId,
          projectId: input.projectId,
          shotId: input.shotId,
          effectiveSpecDigest: spec.digest,
          snapshotJson: JSON.stringify(spec),
        }),
      );
    },
  );

  // R53 Story Facts
  handle(
    V33_STORY_IPC_CHANNELS.STORY_LIST_FACT_BRANCHES,
    (input: { projectId: string }) => listStoryFactBranches(projects, input.projectId),
  );

  handle(
    V33_STORY_IPC_CHANNELS.STORY_LIST_FACTS,
    (input: { projectId: string; branch: string; beforeOrder?: number | null }) =>
      listStoryFacts(projects, input.projectId, input.branch, {
        beforeOrder: input.beforeOrder ?? null,
      }),
  );

  handle(
    V33_STORY_IPC_CHANNELS.STORY_APPEND_FACT,
    (input: StoryFactRawInput) => appendStoryFact(projects, input),
  );

  handle(
    V33_STORY_IPC_CHANNELS.STORY_PREVIEW_FACT_BINDING,
    (input: { projectId: string; shotId: string; branch: string; beforeOrder: number }) =>
      previewStoryFactBinding(projects, input),
  );

  handle(
    V33_STORY_IPC_CHANNELS.STORY_SAVE_FACT_BINDING,
    (input: {
      projectId: string;
      shotId: string;
      branch: string;
      beforeOrder: number;
      expectedDigest: string;
    }) => saveStoryFactBinding(projects, input),
  );

  handle(
    V33_STORY_IPC_CHANNELS.STORY_GET_FACT_BINDING,
    (input: { projectId: string; shotId: string }) =>
      currentStoryFactBinding(projects, input.projectId, input.shotId),
  );

  handle(
    V33_STORY_IPC_CHANNELS.STORY_ACK_FACT_EXCEPTION,
    (input: {
      projectId: string;
      shotId: string;
      conflictKey: string;
      reason: string;
      clear?: boolean;
    }) => acknowledgeStoryFactException(projects, input),
  );

  // R46 Astra Local Tools
  handle(
    V33_STORY_IPC_CHANNELS.STORY_ASTRA_SUGGEST_TOOLS,
    (input: AstraSuggestToolsInput) => suggestAstraLocalTools(projects, input),
  );

  handle(
    V33_STORY_IPC_CHANNELS.STORY_ASTRA_LIST_TURNS,
    (input: { projectId: string; shotId: string }) =>
      listAstraSuggestionTurns(projects, input),
  );

  handle(
    V33_STORY_IPC_CHANNELS.STORY_ASTRA_RUN_TOOL,
    (input: AstraRunLocalToolInput) => runAstraLocalTool(projects, input),
  );

  handle(
    V33_STORY_IPC_CHANNELS.STORY_ASTRA_APPLY_CHANGE,
    (input: AstraApplyChangeInput) => applyAstraLocalChange(projects, input),
  );

  handle(
    V33_STORY_IPC_CHANNELS.STORY_ASTRA_UNDO_CHANGE,
    (input: AstraUndoChangeInput) => undoAstraLocalChange(projects, input),
  );

  handle(
    V33_STORY_IPC_CHANNELS.STORY_ASTRA_LIST_CHANGES,
    (input: { projectId: string; turnId: string }) =>
      listAstraLocalChanges(projects, input),
  );
}
