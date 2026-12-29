import type { V33StoryDesktopApi } from "../../shared/types/v33-story-ipc";

const DESKTOP_ONLY = "此 v3.3 故事与本地工具功能仅在桌面客户端可用。";

/** Browser / happy-dom preview stubs for v3.3 Story area methods. */
export function createV33StoryPreviewApi(): V33StoryDesktopApi {
  return {
    listVisualSpecVersions: async () => [],
    previewVisualSpecImpact: async (input) => ({
      projectId: input.projectId,
      scope: input.scope,
      scopeId: input.scopeId,
      affectedScenes: [],
      affectedShots: [],
      note: "预览模式：已有素材不会被作废。",
    }),
    saveVisualSpecVersion: async () => {
      throw new Error(DESKTOP_ONLY);
    },
    freezeVisualSpecVersion: async () => {
      throw new Error(DESKTOP_ONLY);
    },
    resolveEffectiveVisualSpec: async (input) => ({
      projectId: input.projectId,
      shotId: input.shotId,
      sceneId: "",
      layers: [],
      effective: {
        palette: "",
        materials: "",
        lighting: "",
        composition: "",
        exceptions: "",
        referenceAssetIds: [],
      },
      fieldSources: {
        palette: null,
        materials: null,
        lighting: null,
        composition: null,
      },
      references: [],
      digest: "preview-empty",
      hasFrozenLayer: false,
    }),
    getTakeVisualSpecProvenance: async () => [],
    recordTakeVisualSpecProvenance: async () => {
      throw new Error(DESKTOP_ONLY);
    },

    listStoryFactBranches: async () => ["主线"],
    listStoryFacts: async (input) => ({
      projectId: input.projectId,
      branch: input.branch,
      beforeOrder: input.beforeOrder ?? null,
      events: [],
      allActiveEvents: [],
      history: [],
      props: [],
      knowledge: [],
      flashbacks: [],
      warnings: [],
    }),
    appendStoryFact: async () => {
      throw new Error(DESKTOP_ONLY);
    },
    previewStoryFactBinding: async (input) => ({
      projectId: input.projectId,
      shotId: input.shotId,
      branch: input.branch,
      beforeOrder: input.beforeOrder,
      snapshotDigest: "preview",
      updatedAt: new Date().toISOString(),
      status: "clear",
      conflicts: [],
      unacknowledgedCount: 0,
      acknowledgedExceptions: [],
      summary: [],
      message: "预览模式暂无事实事件。",
    }),
    saveStoryFactBinding: async () => {
      throw new Error(DESKTOP_ONLY);
    },
    getStoryFactBinding: async () => null,
    acknowledgeStoryFactException: async () => {
      throw new Error(DESKTOP_ONLY);
    },

    suggestAstraLocalTools: async () => {
      throw new Error(DESKTOP_ONLY);
    },
    listAstraSuggestionTurns: async () => [],
    runAstraLocalTool: async () => {
      throw new Error(DESKTOP_ONLY);
    },
    applyAstraLocalChange: async () => {
      throw new Error(DESKTOP_ONLY);
    },
    undoAstraLocalChange: async () => {
      throw new Error(DESKTOP_ONLY);
    },
    listAstraLocalChanges: async () => [],
  };
}
