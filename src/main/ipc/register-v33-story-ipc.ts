import { resolveActiveVisualTake } from "../../shared/media-selection";
import { visualSpecReviewNotice } from "../../shared/visual-spec-freshness";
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
  getTakeVisualSpecProvenance,
  listTakeVisualSpecProvenanceForShot,
  listVisualSpecVersions,
  loadLatestVisualSpecs,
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
    (input: { projectId: string; scope: VisualSpecScope; scopeId: string; reviewEpisodeId?: string }) => {
      const ws = projects.openProject(input.projectId);
      const latest = projects.withProjectDb(input.projectId, (db) =>
        loadLatestVisualSpecs(db, input.projectId),
      );
      const impact = computeVisualSpecImpact(ws, { scope: input.scope, scopeId: input.scopeId }, latest);
      if (!input.reviewEpisodeId || input.scope !== "project" || input.scopeId !== ws.project.id || !latest.length) {
        return impact;
      }
      const takeReviewNotices = projects.withProjectDb(input.projectId, (db) => {
        const notices: Array<{ takeId: string; notice: string }> = [];
        // 同一次读取中，相同的规范层组合共享摘要，避免每镜重复读取同一批参考文件。
        const scopes = new Set(latest.map((layer) => layer.scope + "/" + layer.scopeId));
        const summaries = new Map<string, ReturnType<typeof resolveEffectiveVisualSpec>>();
        for (const shot of ws.shots) {
          if (shot.episodeId !== input.reviewEpisodeId) continue;
          const take = resolveActiveVisualTake(shot, ws.takes);
          if (!take) continue;
          const key = ["shot/" + shot.id, "scene/" + shot.sceneId, "project/" + ws.project.id]
            .find((scope) => scopes.has(scope));
          if (!key) continue;
          const spec = summaries.get(key) ?? resolveEffectiveVisualSpec(ws, shot.id, { specs: latest });
          summaries.set(key, spec);
          const row = getTakeVisualSpecProvenance(db, take.id);
          const provenance = row?.projectId === ws.project.id && row.shotId === shot.id ? row : null;
          const notice = visualSpecReviewNotice(spec.digest, spec.layers.length, provenance);
          if (notice) notices.push({ takeId: take.id, notice });
        }
        return notices;
      });
      return { ...impact, takeReviewNotices };
    },
  );

  handle(
    V33_STORY_IPC_CHANNELS.STORY_SAVE_VISUAL_SPEC_VERSION,
    (input: SaveVisualSpecVersionInput) => {
      const { version, previous } = projects.withProjectDb(input.projectId, db => db.transaction(() => ({
        previous: loadLatestVisualSpecs(db, input.projectId),
        version: saveVisualSpecVersion(db, input),
      })));
      const ws = projects.openProject(input.projectId);
      const latest = projects.withProjectDb(input.projectId, (db) =>
        loadLatestVisualSpecs(db, input.projectId),
      );
      const impact = computeVisualSpecImpact(
        ws,
        { scope: input.scope, scopeId: input.scopeId },
        latest, previous,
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
      // Generation owns the immutable receipt. Never stamp today's spec onto an older take.
      const receipt = projects.withProjectDb(input.projectId, db => getTakeVisualSpecProvenance(db, input.takeId));
      if (receipt?.projectId !== input.projectId || receipt.shotId !== input.shotId) {
        throw new Error("没有该素材生成时的规范记录，无法用当前版本追认。");
      }
      return receipt;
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
