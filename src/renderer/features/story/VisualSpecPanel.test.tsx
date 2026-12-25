// @vitest-environment happy-dom
import * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProjectWorkspace } from "../../../shared/types/domain";
import type {
  EffectiveVisualSpec,
  VisualSpecImpactReport,
  VisualSpecVersion,
} from "../../../shared/types/visual-spec";
import { VisualSpecPanel } from "./VisualSpecPanel";
import { StoryGovernanceDrawer } from "./StoryGovernanceDrawer";

const mocks = vi.hoisted(() => ({
  listVisualSpecVersions: vi.fn<() => Promise<VisualSpecVersion[]>>(),
  previewVisualSpecImpact: vi.fn<() => Promise<VisualSpecImpactReport>>(),
  saveVisualSpecVersion: vi.fn(),
  freezeVisualSpecVersion: vi.fn(),
  resolveEffectiveVisualSpec: vi.fn<() => Promise<EffectiveVisualSpec>>(),
  getTakeVisualSpecProvenance: vi.fn(async () => []),
  listStoryFactBranches: vi.fn(async () => ["主线"]),
  listStoryFacts: vi.fn(async () => ({
    projectId: "prj_1",
    branch: "主线",
    beforeOrder: null,
    events: [],
    allActiveEvents: [],
    history: [],
    props: [],
    knowledge: [],
    flashbacks: [],
    warnings: [],
  })),
  getStoryFactBinding: vi.fn(async () => null),
  listAstraSuggestionTurns: vi.fn(async () => []),
  listAstraLocalChanges: vi.fn(async () => []),
}));

vi.mock("../../lib/desktop-client", () => ({
  getDesktopClient: () => mocks,
}));

const sampleWorkspace = {
  project: { id: "prj_1", name: "测试作品", aspectRatio: "16:9" },
  episodes: [{ id: "ep_1", projectId: "prj_1", orderIndex: 0, title: "第 1 集", scriptText: "" }],
  scenes: [{ id: "sc_1", episodeId: "ep_1", orderIndex: 0, title: "第 1 场 书房" }],
  shots: [{ id: "sh_1", episodeId: "ep_1", sceneId: "sc_1", orderIndex: 0, title: "镜 01 · 开场" }],
  assets: [],
  takes: [],
  jobs: [],
} as unknown as ProjectWorkspace;

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe("VisualSpecPanel (R51)", () => {
  it("displays 3-level scope controls, impact list, saves a version, and locks controls when frozen", async () => {
    vi.stubGlobal("React", React);
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

    const impact: VisualSpecImpactReport = {
      projectId: "prj_1",
      scope: "project",
      scopeId: "prj_1",
      affectedScenes: [{ id: "sc_1", episodeId: "ep_1", title: "第 1 场 书房", hasOwnSpec: false, frozen: false }],
      affectedShots: [{ id: "sh_1", episodeId: "ep_1", sceneId: "sc_1", title: "镜 01 · 开场", hasOwnSpec: false, frozen: false, existingTakeCount: 1 }],
      note: "修改作品级视觉规范会影响 1 个场次、1 个镜头；已有素材全部保留。",
    };
    const v1: VisualSpecVersion = {
      projectId: "prj_1",
      scope: "project",
      scopeId: "prj_1",
      revision: 1,
      content: { palette: "雨夜冷蓝", materials: "", lighting: "", composition: "", exceptions: "", referenceAssetIds: [] },
      contentSha256: "sha1",
      reason: "初版",
      frozen: false,
      createdAt: "2026-12-25T10:00:00Z",
    };
    const v1Frozen: VisualSpecVersion = { ...v1, frozen: true };

    mocks.listVisualSpecVersions
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([v1])
      .mockResolvedValueOnce([v1Frozen]);
    mocks.previewVisualSpecImpact.mockResolvedValue(impact);
    mocks.saveVisualSpecVersion.mockResolvedValue({ version: v1, impact });
    mocks.freezeVisualSpecVersion.mockResolvedValue(v1Frozen);
    mocks.resolveEffectiveVisualSpec.mockResolvedValue({
      projectId: "prj_1",
      shotId: "sh_1",
      sceneId: "sc_1",
      layers: [{ scope: "project", scopeId: "prj_1", revision: 1, contentSha256: "sha1", frozen: false }],
      effective: v1.content,
      fieldSources: { palette: "project", materials: null, lighting: null, composition: null },
      references: [],
      digest: "abcdef1234567890",
      hasFrozenLayer: false,
    });

    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(
          <VisualSpecPanel workspace={sampleWorkspace} activeEpisodeId="ep_1" activeShotId="sh_1" />,
        );
      });

      expect(host.textContent).toContain("第 1 场 书房");
      expect(host.textContent).toContain("镜 01 · 开场");
      expect(host.textContent).toContain("已有素材全部保留");

      const saveBtn = host.querySelector<HTMLButtonElement>('[data-testid="btn-save-visual-spec"]')!;
      await act(async () => {
        saveBtn.click();
      });
      expect(mocks.saveVisualSpecVersion).toHaveBeenCalledWith(
        expect.objectContaining({ projectId: "prj_1", scope: "project", scopeId: "prj_1", expectedRevision: 0 }),
      );

      const freezeBtn = host.querySelector<HTMLButtonElement>('[data-testid="btn-freeze-visual-spec"]')!;
      await act(async () => {
        freezeBtn.click();
      });
      expect(mocks.freezeVisualSpecVersion).toHaveBeenCalledWith({
        projectId: "prj_1",
        scope: "project",
        scopeId: "prj_1",
        expectedRevision: 1,
      });
      expect(host.textContent).toContain("已冻结");
      expect(host.querySelector<HTMLButtonElement>('[data-testid="btn-save-visual-spec"]')!.disabled).toBe(true);
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it("mounts StoryGovernanceDrawer and switches across VisualSpec, StoryFacts, and AstraLocalTools tabs", async () => {
    vi.stubGlobal("React", React);
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    mocks.listVisualSpecVersions.mockResolvedValue([]);
    mocks.previewVisualSpecImpact.mockResolvedValue({
      projectId: "prj_1",
      scope: "project",
      scopeId: "prj_1",
      affectedScenes: [],
      affectedShots: [],
      note: "已有素材全部保留。",
    });
    mocks.resolveEffectiveVisualSpec.mockResolvedValue({
      projectId: "prj_1",
      shotId: "sh_1",
      sceneId: "sc_1",
      layers: [],
      effective: { palette: "", materials: "", lighting: "", composition: "", exceptions: "", referenceAssetIds: [] },
      fieldSources: { palette: null, materials: null, lighting: null, composition: null },
      references: [],
      digest: "empty",
      hasFrozenLayer: false,
    });

    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(
          <StoryGovernanceDrawer
            open={true}
            onClose={() => {}}
            workspace={sampleWorkspace}
            activeEpisodeId="ep_1"
            activeShotId="sh_1"
          />,
        );
      });
      expect(host.querySelector('[data-testid="visual-spec-panel"]')).toBeTruthy();

      await act(async () => {
        host.querySelector<HTMLButtonElement>('[data-testid="story-tab-story-facts"]')!.click();
      });
      expect(host.querySelector('[data-testid="story-fact-selection"]')).toBeTruthy();

      await act(async () => {
        host.querySelector<HTMLButtonElement>('[data-testid="story-tab-astra-tools"]')!.click();
      });
      expect(host.querySelector('[data-testid="astra-local-tools"]')).toBeTruthy();
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });
});
