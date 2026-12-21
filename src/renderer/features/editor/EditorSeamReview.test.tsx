// @vitest-environment happy-dom
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { auditEpisodeSeamsContinuity } from "@shared/seam-continuity-audit";
import { evaluateEpisodeExportReadiness } from "@shared/media-selection";
import { previewTimelineSnapshotKey, type EpisodePreviewTimeline } from "@shared/preview-timeline";
import { computeEpisodeExportSnapshotDigest } from "@shared/studio-truth";
import { getDesktopClient } from "../../lib/desktop-client";
import { useStudioStore } from "../../store/useStudioStore";
import { EditorStage } from "./EditorStage";
import { ExportModal } from "./ExportModal";

let root: Root;
let host: HTMLDivElement;
const client = getDesktopClient();

beforeEach(() => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  HTMLElement.prototype.setPointerCapture = vi.fn();
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue();
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => undefined);
  vi.spyOn(HTMLMediaElement.prototype, "readyState", "get").mockReturnValue(4);
  vi.spyOn(HTMLMediaElement.prototype, "duration", "get").mockReturnValue(6);
  vi.spyOn(client, "getAudioWaveformPeaks").mockResolvedValue({ ok: false, peaks: [], durationSec: 0, message: "DOM test" });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  useStudioStore.setState({
    workspace: null,
    activeEpisodeId: null,
    exportModalOpen: false,
    lastExportResult: null,
    toast: null,
  });
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function buildTwoShotSeamWorkspace() {
  const workspace = await client.openDemoProject();
  const ep = workspace.episodes[0]!;
  workspace.shots = workspace.shots.filter((s) => s.episodeId === ep.id).slice(0, 2);
  workspace.project.bgmAssetId = null;
  ep.bgmCues = [];

  workspace.shots.forEach((s, idx) => {
    Object.assign(s, {
      title: idx === 0 ? "码头递钥匙" : "沈叔持钥匙",
      durationSec: 5,
      trimInSec: 0,
      trimOutSec: 5,
      playbackRate: 1,
      freezeTailSec: 0,
      dialogue: "",
      subtitle: "",
      dialogueCues: [],
      selectedSpeechTakeId: null,
      characterAssetIds: [],
      propAssetIds: [],
      requiredRefAssetIds: [],
      seamTransitionType: idx === 0 ? "tail_match" : "cut",
      performanceSheet: {
        intent: s.visualPrompt,
        openingState: "",
        beats: [{ order: 1, timeRange: "0.0-5.0s", action: s.visualPrompt }],
        keepConstraints: [],
        endingState: "",
        continuityIn: {
          locationZoneId: "zone_open_dock",
          locationZoneLabel: "露天码头",
          propHolders: [{ propName: "钥匙", holder: idx === 0 ? "林晚" : "沈叔", hand: "left" }],
          lights: [{ fixture: "铁灯笼", state: "unlit" }],
        },
        continuityOut: {
          locationZoneId: "zone_open_dock",
          locationZoneLabel: "露天码头",
          propHolders: [{ propName: "钥匙", holder: "沈叔", hand: "left" }],
          lights: [{ fixture: "铁灯笼", state: "unlit" }],
        },
        ...(idx === 0
          ? {
              allowedChanges: [
                {
                  kind: "prop_transfer" as const,
                  propName: "钥匙",
                  summary: "递交钥匙",
                  storyJustification: "交给沈叔",
                },
              ],
            }
          : {}),
        sourceMode: "ai" as const,
        providerSummary: "test",
        dependencyDigest: "",
        updatedAt: new Date().toISOString(),
      },
    });
    const visual = workspace.takes.find((t) => t.shotId === s.id)!;
    visual.kind = "video";
    visual.mediaPath = `shot-${idx}.mp4`;
    s.selectedVideoTakeId = visual.id;
  });

  workspace.jobs = [
    {
      id: "job_s2",
      projectId: workspace.project.id,
      shotId: workspace.shots[1]!.id,
      kind: "video",
      status: "succeeded",
      remoteTaskId: null,
      idempotencyKey: "k_s2",
      inputSha256: "in_s2",
      providerSnapshot: JSON.stringify({
        source: "provider",
        sourceId: "p1",
        providerLabel: "Seedance",
        protocol: "seedance-video",
        baseUrl: "https://example.test",
        modelId: "seedance",
        requestSnapshot: {
          referenceItems: [{ assetId: null, role: "scene", label: "露天码头", mediaPath: "dock.png", mediaSha256: "d1", mime: "image/png" }],
          sentReferenceItems: [{ assetId: null, role: "scene", label: "露天码头", mediaPath: "dock.png", mediaSha256: "d1", mime: "image/png" }],
          upstreamAdoptedTake: {
            shotId: workspace.shots[0]!.id,
            shotTitle: workspace.shots[0]!.title,
            takeId: workspace.shots[0]!.selectedVideoTakeId,
            takeVersion: 1,
            mediaPath: "shot-0.mp4",
            mediaSha256: null,
            trimInSec: 0,
            trimOutSec: 5,
            sameZone: true,
            usedTailAnchor: true,
            seamStatus: "aligned",
          },
        },
      }),
      summaryText: "shot 2",
      progress: 100,
      errorMessage: null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    },
  ];

  const timeline: EpisodePreviewTimeline = {
    projectId: workspace.project.id,
    episodeId: ep.id,
    snapshotKey: previewTimelineSnapshotKey(workspace, ep.id),
    totalDurationSec: 10,
    windows: workspace.shots.map((s, index) => ({
      shotId: s.id,
      index,
      startSec: index * 5,
      endSec: (index + 1) * 5,
      durationSec: 5,
      trimInSec: 0,
      trimOutSec: 5,
      playbackRate: 1,
      activePlaybackSec: 5,
      lastIncludedVideoTimeSec: 4.966667,
      freezeTailSec: 0,
      visualTakeId: s.selectedVideoTakeId,
      speechTakeId: null,
      speechOffsetSec: 0,
      spokenDurationSec: null,
      outgoingTransition: null,
    })),
    cues: [],
  };
  return { workspace, ep, timeline };
}

describe("Editor seam ±1s continuous playback, deterministic checks & 待看片 honesty", () => {
  it("plays ±1s across the cut when clicking timeline 看接缝, stops at cut+1s, and updates 待看片 -> 已看片通过", async () => {
    const rafQueue = new Map<number, FrameRequestCallback>();
    let rafIdSeq = 0;
    let fakeNow = 1000;
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      const id = ++rafIdSeq;
      rafQueue.set(id, cb);
      return id;
    });
    vi.stubGlobal("cancelAnimationFrame", (id: number) => {
      rafQueue.delete(id);
    });

    const data = await buildTwoShotSeamWorkspace();
    vi.spyOn(client, "getEpisodePreviewTimeline").mockResolvedValue({ ok: true, timeline: data.timeline });
    vi.spyOn(client, "updateShot").mockImplementation(async (input) => {
      const ws = useStudioStore.getState().workspace!;
      const target = ws.shots.find((s) => s.id === input.shotId)!;
      return { ...target, ...input, updatedAt: new Date().toISOString() };
    });

    await act(async () => {
      useStudioStore.setState({ workspace: data.workspace, activeEpisodeId: data.ep.id, activeStage: "editor" });
      root.render(React.createElement(EditorStage));
    });

    // 1. Cut-point 看接缝 button renders right at seam 0 and Inspector shows 待看片 + 3 deterministic checks
    const seamBtn = host.querySelector('[data-testid="cut-seam-play-0"]') as HTMLElement;
    expect(seamBtn).toBeTruthy();
    expect(seamBtn.getAttribute("data-visual-status")).toBe("pending_watch");

    const visualBadge = host.querySelector('[data-testid="seam-visual-status-badge"]')!;
    expect(visualBadge.textContent).toBe("待看片");
    expect(host.querySelector('[data-testid="seam-check-ref"]')?.textContent).toContain("参考图已发");
    expect(host.querySelector('[data-testid="seam-check-version"]')?.textContent).toContain("上游版本对齐");
    expect(host.querySelector('[data-testid="seam-check-plan"]')?.textContent).toContain("收镜与开场计划一致");

    // 2. Click 看接缝 -> jumps to cut - 1s (4.0s) and starts ±1s continuous playback (4.0s - 6.0s)
    await act(async () => {
      seamBtn.click();
    });
    expect(host.querySelector('[data-testid="active-seam-window-badge"]')?.textContent).toContain("4.0s–6.0s");
    expect(host.querySelector('[data-testid="editor-timecode"]')?.textContent).toContain("00:04.0 / 00:10.0");

    // Advance animation frames across 5.0s cut all the way to 6.0s
    for (let step = 0; step < 24; step += 1) {
      const entries = [...rafQueue.entries()];
      if (entries.length === 0) break;
      rafQueue.clear();
      fakeNow += 100;
      await act(async () => {
        for (const [, cb] of entries) cb(fakeNow);
      });
    }
    expect(host.querySelector('[data-testid="editor-timecode"]')?.textContent).toContain("00:06.0 / 00:10.0");
    expect(host.querySelector('[data-testid="active-seam-window-badge"]')).toBeNull();

    // 3. The timeline clock isn't proof of decoding the adopted trim. Check the rendered pair.
    const digest = auditEpisodeSeamsContinuity(data.workspace, data.ep.id).seams[0]!.evidence!.digest;
    const request = vi.spyOn(client, "previewShotSeam").mockResolvedValueOnce({
      ok: true, mediaPath: "old.mp4", message: "旧版", reviewDigest: "stale",
    }).mockResolvedValue({ ok: true, mediaPath: "seam.mp4", message: "已生成", reviewDigest: digest });
    const renderPreview = () => host.querySelector<HTMLButtonElement>('[data-testid="btn-preview-seam"]')!;
    await act(async () => renderPreview().click());
    expect(host.textContent).toContain("采用区间已变化");
    expect(host.querySelector('[data-testid="btn-seam-mark-verified"]')).toBeNull();
    await act(async () => renderPreview().click());
    expect(request).toHaveBeenLastCalledWith(expect.objectContaining({ shotId: data.workspace.shots[0]!.id }));
    const player = host.querySelector<HTMLVideoElement>('[data-testid="seam-preview-player"]')!;
    const checks = host.querySelectorAll<HTMLInputElement>('[data-testid="shot-seam-continuity-card"] input');
    const played = { length: 1, start: () => 4, end: () => 6 };
    Object.defineProperty(player, "played", { value: played });
    await act(async () => { player.dispatchEvent(new Event("ended")); });
    expect(host.textContent).toContain("从头连续播放");
    played.start = () => 0;
    await act(async () => { player.dispatchEvent(new Event("ended")); });
    await act(async () => checks[0]!.click());
    const verifyBtn = host.querySelector('[data-testid="btn-seam-mark-verified"]') as HTMLButtonElement;
    expect(verifyBtn.disabled).toBe(true);
    await act(async () => checks[1]!.click());
    expect(verifyBtn.disabled).toBe(false);
    await act(async () => {
      verifyBtn.click();
    });
    expect(host.querySelector('[data-testid="seam-visual-status-badge"]')?.textContent).toBe("已看片通过");
  });

  it("keeps visual continuity strictly 待看片 inside ExportModal even when FFmpeg technical QC is green", async () => {
    const data = await buildTwoShotSeamWorkspace();
    const readiness = evaluateEpisodeExportReadiness(data.workspace, data.ep.id);
    const digest = computeEpisodeExportSnapshotDigest(data.workspace, data.ep.id);

    vi.spyOn(client, "preflightExportEpisode").mockResolvedValue({
      ok: true,
      blockingIssues: [],
      warnings: [],
      shortClips: [],
      freeSpaceMb: 4096,
    });
    vi.spyOn(client, "getEpisodePreviewTimeline").mockResolvedValue({ ok: true, timeline: data.timeline });

    await act(async () => {
      useStudioStore.setState({
        workspace: data.workspace,
        activeEpisodeId: data.ep.id,
        exportModalOpen: true,
        lastExportResult: {
          ok: true,
          outputPath: "/tmp/out.mp4",
          width: 1920,
          height: 1080,
          durationSec: 10,
          message: "导出完成",
          qcReport: {
            status: "passed",
            ok: true,
            durationSec: 10,
            integratedLufs: -16.1,
            truePeakDbtp: -1.3,
            issues: [],
            snapshotDigest: digest,
            summary: "FFmpeg 技术质检通过（仅音画/黑屏/静帧，不含画面连戏） · -16.1 LUFS",
          },
        },
      });
      root.render(React.createElement(ExportModal, { readiness }));
    });

    expect(document.body.querySelector('[data-testid="export-modal-continuity-status"]')?.textContent).toContain("待看片");
    expect(document.body.querySelector('[data-testid="export-qc-visual-caveat"]')?.textContent).toContain("技术通过不等于连戏通过");
  });
});
