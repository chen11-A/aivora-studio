// @vitest-environment happy-dom
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { computeEpisodeExportSnapshotDigest } from "../../shared/studio-truth";
import { ShotSchema, type ProjectWorkspace, type Shot } from "../../shared/types/domain";
import type { PreprodCheckItem } from "../../shared/types/jobs";
import { useAiGenerationStore } from "../store/useAiGenerationStore";
import { PreprodCheckList } from "./PreprodCheckList";
import { ShotReworkImpactCard } from "./ShotReworkImpactCard";

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function makeShot(overrides: Partial<Shot> & { id: string; episodeId: string; orderIndex: number }): Shot {
  return ShotSchema.parse({
    sceneId: "sc1",
    title: `镜头 ${overrides.id}`,
    visualPrompt: "雨夜码头",
    dialogue: "",
    speaker: "",
    scale: "中景",
    cameraMove: "固定",
    durationSec: 4,
    trimInSec: 0,
    trimOutSec: 4,
    characterAssetIds: [],
    selectedImageTakeId: null,
    selectedVideoTakeId: null,
    selectedSpeechTakeId: null,
    updatedAt: "2026-01-01T00:00:00Z",
    ...overrides,
  });
}

describe("Tickets A3 & B3 UI components", () => {
  it("PreprodCheckList auto-expands on blocked items, shows honest not_evaluated labels, and routes repair clicks", async () => {
    const onRepair = vi.fn();
    const checks: PreprodCheckItem[] = [
      { id: "script_sync", label: "剧本同步", status: "passed", detail: "当前分镜与剧本一致" },
      { id: "stage_coordinator", label: "前期分镜与美术门禁", status: "not_evaluated", detail: "旧工程未做自动门禁校验" },
      { id: "locked_refs", label: "定妆与参考图", status: "blocked", detail: "缺少角色定妆图", repairStage: "cast" },
    ];

    await act(async () => {
      root.render(<PreprodCheckList checks={checks} onRepair={onRepair} />);
    });

    const details = host.querySelector('[data-testid="preprod-check-list"]') as HTMLDetailsElement;
    expect(details).toBeTruthy();
    expect(details.open).toBe(true);
    expect(host.textContent).toContain("未评估");
    expect(host.textContent).toContain("已拦截");
    expect(host.textContent).toContain("去角色场景补齐");

    const repairBtn = Array.from(host.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("去角色场景补齐"),
    );
    expect(repairBtn).toBeTruthy();
    await act(async () => {
      repairBtn!.click();
    });
    expect(onRepair).toHaveBeenCalledWith("cast");
  });

  it("ShotReworkImpactCard previews downstream seams, protects frozen episodes, and launches selective scoped rework", async () => {
    const openSelectedRework = vi.fn(async () => undefined);
    const prevOpen = useAiGenerationStore.getState().openSelectedRework;
    useAiGenerationStore.setState({ openSelectedRework });

    try {
      const ws = {
        project: {
          id: "proj1",
          name: "测试作品",
          aspectRatio: "16:9",
          stylePreset: "电影",
          createdAt: "2026-01-01T00:00:00Z",
          updatedAt: "2026-01-01T00:00:00Z",
        },
        dirPath: "/tmp/proj1",
        episodes: [
          { id: "ep1", projectId: "proj1", title: "第1集", orderIndex: 0, scriptText: "A", sourceAnchors: [], updatedAt: "2026-01-01T00:00:00Z" },
          { id: "ep2", projectId: "proj1", title: "第2集", orderIndex: 1, scriptText: "B", sourceAnchors: [], updatedAt: "2026-01-01T00:00:00Z" },
        ],
        scenes: [
          { id: "sc1", episodeId: "ep1", title: "场1", orderIndex: 0, locationAssetId: null, summary: "", paragraphStart: 0, paragraphEnd: 0 },
          { id: "sc2", episodeId: "ep2", title: "场2", orderIndex: 1, locationAssetId: null, summary: "", paragraphStart: 0, paragraphEnd: 0 },
        ],
        assets: [],
        takes: [],
        audioTracks: [],
        shots: [
          makeShot({ id: "s1", episodeId: "ep1", sceneId: "sc1", orderIndex: 0 }),
          makeShot({ id: "s2", episodeId: "ep1", sceneId: "sc1", orderIndex: 1, seamState: { upstreamSeam: { sourceShotId: "s1", sourceTakeId: null, status: "needs_review" } } }),
          makeShot({ id: "s3", episodeId: "ep1", sceneId: "sc1", orderIndex: 2 }),
          makeShot({ id: "s_ep2", episodeId: "ep2", sceneId: "sc2", orderIndex: 0, seamState: { upstreamSeam: { sourceShotId: "s2", sourceTakeId: null, status: "needs_review" } } }),
        ],
        signedOffEpisodeDigests: {},
      } as unknown as ProjectWorkspace;
      ws.signedOffEpisodeDigests = { ep2: computeEpisodeExportSnapshotDigest(ws, "ep2") };

      await act(async () => {
        root.render(<ShotReworkImpactCard workspace={ws} shotId="s1" />);
      });

      expect(host.textContent).toContain("直接 2 镜");
      expect(host.textContent).toContain("已签核冻结保护");
      expect(host.textContent).toContain("其余 1 镜保持原样");

      // Check the second checkbox (s2 downstream seam) in addition to s1 (checked by default)
      const boxes = Array.from(host.querySelectorAll('input[type="checkbox"]')) as HTMLInputElement[];
      expect(boxes).toHaveLength(2);
      expect(boxes[0]!.checked).toBe(true);
      expect(boxes[1]!.checked).toBe(false);

      await act(async () => {
        boxes[1]!.click();
      });

      const launchBtn = host.querySelector('[data-testid="btn-launch-scoped-rework"]') as HTMLButtonElement;
      expect(launchBtn.textContent).toContain("仅对所选 2 镜准备局部候选");
      await act(async () => {
        launchBtn.click();
      });
      expect(openSelectedRework).toHaveBeenCalledWith("ep1", ["s1", "s2"]);
    } finally {
      await act(async () => useAiGenerationStore.setState({ openSelectedRework: prevOpen }));
    }
  });
});
