// @vitest-environment happy-dom
import * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProjectWorkspace } from "../../../shared/types/domain";
import type {
  StoryFactBinding,
  StoryFactEvent,
  StoryFactProjection,
} from "../../../shared/types/story-facts";
import { StoryFactSelectionPanel } from "./StoryFactSelection";

const mocks = vi.hoisted(() => ({
  listStoryFactBranches: vi.fn(async () => ["主线"]),
  listStoryFacts: vi.fn<() => Promise<StoryFactProjection>>(),
  appendStoryFact: vi.fn(),
  previewStoryFactBinding: vi.fn(),
  saveStoryFactBinding: vi.fn(),
  getStoryFactBinding: vi.fn<() => Promise<StoryFactBinding | null>>(async () => null),
  acknowledgeStoryFactException: vi.fn(),
}));

vi.mock("../../lib/desktop-client", () => ({
  getDesktopClient: () => mocks,
}));

const sampleWorkspace = {
  project: { id: "prj_1", name: "跨集测试" },
  episodes: [{ id: "ep_1", projectId: "prj_1", orderIndex: 0, title: "第 1 集", scriptText: "" }],
  scenes: [{ id: "sc_1", episodeId: "ep_1", orderIndex: 0, title: "第 1 场" }],
  shots: [{ id: "sh_1", episodeId: "ep_1", sceneId: "sc_1", orderIndex: 0, title: "镜 01" }],
  assets: [],
  takes: [],
  jobs: [],
} as unknown as ProjectWorkspace;

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe("StoryFactSelectionPanel (R53)", () => {
  it("renders projected possession & lie/knowledge traceability, handles opt-in selection, and acknowledges exceptions", async () => {
    vi.stubGlobal("React", React);
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

    const activeEvent: StoryFactEvent = {
      id: "fact_1",
      projectId: "prj_1",
      branch: "主线",
      storyOrder: 10,
      event: {
        kind: "lie",
        subject: "密道在祠堂",
        object: "",
        holder: "",
        fromHolder: "管家",
        knowers: ["周明"],
        hand: "unknown",
        sourceEpisodeId: "ep_1",
        sourceSceneId: "sc_1",
        sourceShotId: "sh_1",
        evidence: "管家对周明撒谎",
      },
      sourceDigest: "dig_1",
      stale: false,
      createdAt: "2026-12-25T10:00:00Z",
      supersededBy: null,
    };
    const projection: StoryFactProjection = {
      projectId: "prj_1",
      branch: "主线",
      beforeOrder: null,
      events: [activeEvent],
      allActiveEvents: [activeEvent],
      history: [],
      props: [],
      knowledge: [
        {
          character: "周明",
          subject: "密道在祠堂",
          knowsTruth: false,
          status: "deceived",
          liedBy: "管家",
          provenance: {
            eventId: "fact_1",
            branch: "主线",
            storyOrder: 10,
            kind: "lie",
            sourceEpisodeId: "ep_1",
            sourceSceneId: "sc_1",
            sourceShotId: "sh_1",
            evidence: "管家对周明撒谎",
            stale: false,
          },
          trail: [],
        },
      ],
      flashbacks: [],
      warnings: [],
    };
    const conflictBinding: StoryFactBinding = {
      projectId: "prj_1",
      shotId: "sh_1",
      branch: "主线",
      beforeOrder: 20,
      snapshotDigest: "snap_1",
      updatedAt: "2026-12-25T10:00:00Z",
      status: "notice",
      conflicts: [
        {
          key: "knowledge:周明:密道在祠堂",
          kind: "character_knowledge",
          summary: "角色「周明」仅听过谎言、知情未成立",
          expected: "未获知真相",
          actual: "台词提及",
          provenance: null,
          acknowledged: false,
        },
      ],
      unacknowledgedCount: 1,
      acknowledgedExceptions: [],
      summary: [],
      message: "检测到 1 处提示项",
    };

    mocks.listStoryFacts.mockResolvedValue(projection);
    mocks.getStoryFactBinding.mockResolvedValue(conflictBinding);
    mocks.acknowledgeStoryFactException.mockResolvedValue({
      ...conflictBinding,
      status: "acknowledged",
      unacknowledgedCount: 0,
      conflicts: [{ ...conflictBinding.conflicts[0]!, acknowledged: true, acknowledgedReason: "剧情刻意安排" }],
    });

    const onChange = vi.fn();
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(
          <StoryFactSelectionPanel
            workspace={sampleWorkspace}
            activeShotId="sh_1"
            onChange={onChange}
          />,
        );
      });

      expect(host.textContent).toContain("仅听过谎言（知情不成立）");
      expect(host.textContent).toContain("管家对周明撒谎");

      // Opt-in selection checkbox works
      const checkbox = host.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
      expect(checkbox.checked).toBe(false);
      await act(async () => {
        checkbox.click();
      });
      expect(onChange).toHaveBeenLastCalledWith({
        branch: "主线",
        shotId: "sh_1",
        events: [{ id: "fact_1", sourceDigest: "dig_1" }],
      });

      // Author exception acknowledgement button works
      const ackBtn = host.querySelector<HTMLButtonElement>(
        '[data-testid="btn-ack-exception-knowledge:周明:密道在祠堂"]',
      )!;
      await act(async () => {
        ackBtn.click();
      });
      expect(mocks.acknowledgeStoryFactException).toHaveBeenCalledWith(
        expect.objectContaining({
          projectId: "prj_1",
          shotId: "sh_1",
          conflictKey: "knowledge:周明:密道在祠堂",
        }),
      );
      expect(host.textContent).toContain("已确认为作者例外");
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });
});
