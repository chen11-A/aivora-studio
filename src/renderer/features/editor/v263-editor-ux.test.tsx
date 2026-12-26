// @vitest-environment happy-dom
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { evaluateEpisodeExportReadiness } from "@shared/media-selection";
import { previewTimelineSnapshotKey, type EpisodePreviewTimeline } from "@shared/preview-timeline";
import type { DirectorProposal } from "@shared/types/jobs";
import { McpControlModal } from "../../components/McpControlModal";
import { StudioShell } from "../../components/StudioShell";
import { getDesktopClient } from "../../lib/desktop-client";
import { useAiGenerationStore } from "../../store/useAiGenerationStore";
import { useEditHistoryStore } from "../../store/useEditHistoryStore";
import { useStudioStore } from "../../store/useStudioStore";
import { buildDeliveryEpisodeCards } from "../delivery/DeliveryDrawer";
import { DirectorProposalModal } from "../script/DirectorProposalModal";
import { ShotPerformanceSheetBox } from "../storyboard/ShotPerformanceSheetBox";
import { ShotPerformanceSheetFields } from "../storyboard/ShotPerformanceSheetFields";
import { ShotV3ActionsPanel } from "../storyboard/ShotV3ActionsPanel";
import { StoryboardStage } from "../storyboard/StoryboardStage";
import type { ExternalDownloadEvent } from "@shared/types/external-pack";
import { EditorStage } from "./EditorStage";
import { EditorTimelineTracks } from "./EditorTimelineTracks";
import { ExportModal } from "./ExportModal";
import { computeSegmentLayouts } from "./timeline-math";
import type { TimelineSegment } from "./useTimelinePlayback";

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
  vi.spyOn(HTMLMediaElement.prototype, "duration", "get").mockReturnValue(12);
  vi.spyOn(client, "getAudioWaveformPeaks").mockResolvedValue({ ok: false, peaks: [], durationSec: 0, message: "DOM test" });
  useEditHistoryStore.getState().clear();
  useAiGenerationStore.setState({ directorProposal: null });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  useEditHistoryStore.getState().clear();
  useAiGenerationStore.setState({ directorProposal: null });
  useStudioStore.setState({ toast: null, exportModalOpen: false, workspace: null });
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function makeEditorFixture() {
  const workspace = await client.openDemoProject();
  const ep = workspace.episodes[0]!;
  workspace.shots = workspace.shots.filter((s) => s.episodeId === ep.id).slice(0, 2);
  workspace.project.bgmAssetId = null;
  ep.bgmCues = [];
  workspace.shots.forEach((s, i) => {
    Object.assign(s, {
      title: `镜头${i + 1}`, durationSec: 6, trimInSec: 0, trimOutSec: 6,
      playbackRate: 1, freezeTailSec: 0, dialogue: "", subtitle: "", dialogueCues: [], selectedSpeechTakeId: null,
      seamTransitionType: i === 0 ? "dissolve" : "cut", seamTransitionSec: 0.6, seamSfxType: i === 0 ? "whoosh" : "none",
    });
    const visual = workspace.takes.find((t) => t.shotId === s.id)!;
    visual.kind = "video";
    visual.mediaPath = `shot-${i}.mp4`;
    s.selectedVideoTakeId = visual.id;
  });
  return { workspace, ep };
}

function buildTimelineFor(workspace: Awaited<ReturnType<typeof client.openDemoProject>>, epId: string): EpisodePreviewTimeline {
  const epShots = workspace.shots.filter((s) => s.episodeId === epId).sort((a, b) => a.orderIndex - b.orderIndex);
  let cursor = 0;
  const windows = epShots.map((s, index) => {
    const dur = Number((s.trimOutSec - s.trimInSec).toFixed(2));
    const startSec = cursor;
    const endSec = Number((startSec + dur).toFixed(2));
    const dissolve = index < epShots.length - 1 && s.seamTransitionType === "dissolve" ? (s.seamTransitionSec ?? 0.4) : 0;
    cursor = Number((endSec - dissolve).toFixed(2));
    return {
      shotId: s.id, index, startSec, endSec, durationSec: dur,
      trimInSec: s.trimInSec, trimOutSec: s.trimOutSec, playbackRate: 1, activePlaybackSec: dur,
      lastIncludedVideoTimeSec: s.trimOutSec, freezeTailSec: 0, visualTakeId: s.selectedVideoTakeId,
      speechTakeId: null, speechOffsetSec: 0, spokenDurationSec: null,
      outgoingTransition: dissolve > 0 ? { type: "dissolve" as const, durationSec: dissolve, overlapReductionSec: dissolve, audioCrossfadeMs: Math.round(dissolve * 1000) } : null,
    };
  });
  return {
    projectId: workspace.project.id,
    episodeId: epId,
    snapshotKey: previewTimelineSnapshotKey(workspace, epId),
    totalDurationSec: windows.at(-1)?.endSec ?? 0,
    windows,
    cues: [],
  };
}

describe("v2.6.3 Editor & Studio UI regressions (#10, #13–#16, #18–#20)", () => {
  it("#10: optimistic editShot where SQLite recomputes durationSec & updatedAt keeps Editor timeline mounted & interactive", async () => {
    const { workspace, ep } = await makeEditorFixture();
    let persisted = structuredClone(workspace);

    vi.spyOn(client, "updateShot").mockImplementation(async (patch) => {
      persisted = structuredClone(persisted);
      persisted.project.updatedAt = "2099-05-05T12:00:00.000Z";
      const target = persisted.shots.find((s) => s.id === patch.shotId)!;
      const fields: Record<string, unknown> = { ...patch };
      delete fields.shotId;
      delete fields.projectId;
      Object.assign(target, fields, { updatedAt: "2099-05-05T12:00:00.000Z" });
      if (patch.trimOutSec !== undefined && patch.durationSec === undefined) {
        target.durationSec = Number((target.trimOutSec - target.trimInSec).toFixed(2));
      }
      return structuredClone(target);
    });
    vi.spyOn(client, "getEpisodePreviewTimeline").mockImplementation(async () => ({
      ok: true,
      timeline: buildTimelineFor(persisted, ep.id),
    }));

    await act(async () => {
      useStudioStore.setState({ workspace, activeEpisodeId: ep.id, activeStage: "editor" });
      root.render(React.createElement(EditorStage));
    });
    expect(host.querySelectorAll('[data-testid^="timeline-video-clip-"]')).toHaveLength(2);
    expect((host.querySelector('[data-testid="editor-play-toggle"]') as HTMLButtonElement).disabled).toBe(false);

    // Perform optimistic editShot (same path as dragging trim handle or editing inspector)
    await act(async () => {
      useStudioStore.getState().editShot({ shotId: workspace.shots[0]!.id, trimOutSec: 3.0 });
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 40));
    });

    // Timeline MUST stay alive, 2 clips mounted, play enabled, ZERO "剪辑仍在保存" blanking!
    expect(host.textContent).not.toContain("剪辑仍在保存");
    expect(host.querySelectorAll('[data-testid^="timeline-video-clip-"]')).toHaveLength(2);
    expect((host.querySelector('[data-testid="editor-play-toggle"]') as HTMLButtonElement).disabled).toBe(false);
    expect(host.querySelector('[data-testid="editor-timecode"]')!.textContent).toContain("/ 00:08.4");
  });

  it("#13: ExportModal displays finalized timeline duration and DeliveryDrawer accounts for dissolve overlap", async () => {
    const { workspace, ep } = await makeEditorFixture();
    const readiness = evaluateEpisodeExportReadiness(workspace, ep.id);
    // 6 + 6 - 0.6 dissolve = 11.4s nominal
    expect(readiness.totalDurationSec).toBe(11.4);

    // Finalized timeline includes speech hold-frame extension -> 13.53s
    const finalizedTl = buildTimelineFor(workspace, ep.id);
    finalizedTl.totalDurationSec = 13.53;
    vi.spyOn(client, "preflightExportEpisode").mockResolvedValue({
      ok: true, blockingIssues: [], warnings: [], shortClips: [], freeSpaceMb: 4096,
    });
    vi.spyOn(client, "getEpisodePreviewTimeline").mockResolvedValue({ ok: true, timeline: finalizedTl });

    await act(async () => {
      useStudioStore.setState({ workspace, activeEpisodeId: ep.id, exportModalOpen: true });
      root.render(React.createElement(ExportModal, { readiness }));
    });

    const durationEl = document.body.querySelector('[data-testid="export-modal-duration"]');
    expect(durationEl?.textContent).toContain("13.53 秒");

    const cardsNominal = buildDeliveryEpisodeCards(workspace, [ep.id]);
    expect(cardsNominal[0]!.totalSec).toBe(11.4);
    const cardsFinalized = buildDeliveryEpisodeCards(workspace, [ep.id], new Map([[ep.id, 13.53]]));
    expect(cardsFinalized[0]!.totalSec).toBe(13.5);
  });

  it("#14: DirectorProposalModal scene cards apply shrink-0 to prevent vertical clipping", async () => {
    const { workspace, ep } = await makeEditorFixture();
    const proposal: DirectorProposal = {
      sourceMode: "offline_preview",
      providerSummary: "offline",
      targetProjectId: workspace.project.id,
      targetEpisodeId: ep.id,
      targetEpisodeTitle: ep.title,
      scenes: [
        {
          title: "第一场 · 晚照书店",
          summary: "雨夜入店",
          shots: [{ title: "镜 01", scale: "中景", cameraMove: "固定", durationSec: 4, visualPrompt: "雨夜书店", dialogue: "", speaker: "", subtitle: "", sourceExcerpt: "雨夜入店", characters: [] }],
        },
        {
          title: "第二场 · 临江茶楼",
          summary: "摊牌对话",
          shots: [{ title: "镜 02", scale: "特写", cameraMove: "缓推", durationSec: 4, visualPrompt: "青瓷茶杯", dialogue: "", speaker: "", subtitle: "", sourceExcerpt: "摊牌对话", characters: [] }],
        },
      ],
      assets: [],
    };

    await act(async () => {
      useStudioStore.setState({ workspace, activeEpisodeId: ep.id });
      useAiGenerationStore.setState({ directorProposal: proposal });
      root.render(React.createElement(DirectorProposalModal));
    });
    const sceneCards = Array.from(document.body.querySelectorAll("div")).filter((el) =>
      el.className.includes("shrink-0") && el.textContent?.includes("第一场 · 晚照书店"),
    );
    expect(sceneCards.length).toBeGreaterThan(0);
  });

  it("切换镜头后不显示上一镜迟到的视觉审片", async () => {
    const { workspace } = await makeEditorFixture();
    let finish!: (value: Awaited<ReturnType<typeof client.inspectShotVisuals>>) => void;
    const inspect = vi.spyOn(client, "inspectShotVisuals").mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    await act(async () => {
      useStudioStore.setState({ workspace });
      root.render(<ShotV3ActionsPanel workspace={workspace} shot={workspace.shots[0]!} />);
    });
    const review = [...host.querySelectorAll("button")].find((button) => button.textContent?.includes("本地视觉初筛"))!;
    await act(async () => { review.click(); });
    expect(inspect).toHaveBeenCalledWith(expect.objectContaining({ shotId: workspace.shots[0]!.id }));
    await act(async () => { root.render(<ShotV3ActionsPanel workspace={workspace} shot={workspace.shots[1]!} />); });
    await act(async () => { finish({ ok: true, message: "旧镜结果", score: 88, issues: [], noteText: "旧镜结果" }); });
    expect(host.textContent).not.toContain("旧镜结果");
  });

  it("音频对齐预览只作用本镜，确认可撤销", async () => {
    const { workspace } = await makeEditorFixture();
    const shot = workspace.shots[0]!, other = workspace.shots[1]!;
    const changed = { ...workspace, shots: workspace.shots.map((item) => item.id === shot.id ? { ...item, durationSec: 4, trimOutSec: 4 } : item) };
    const sync = vi.spyOn(client, "syncShotDurationsToSpeech").mockImplementation(async (req) => ({
      ok: true, updatedCount: 1, skippedUnvoicedCount: 0, message: "已对齐", workspace: req.dryRun ? workspace : changed,
      changes: [{ shotId: shot.id, title: shot.title, oldDurationSec: shot.durationSec, newDurationSec: 4, speechDurationSec: 3.65, speechTakeId: "voice", visualTakeId: shot.selectedVideoTakeId, visualDurationSec: 6 }],
    }));
    vi.spyOn(client, "updateShot").mockResolvedValue(shot);
    await act(async () => { useStudioStore.setState({ workspace }); root.render(<ShotV3ActionsPanel workspace={workspace} shot={shot} />); });
    const preview = [...host.querySelectorAll("button")].find((button) => button.textContent?.includes("预览本镜音频对齐"))!;
    await act(async () => { preview.click(); });
    expect(sync.mock.calls[0]![0]).toMatchObject({ shotId: shot.id, dryRun: true });
    expect(useStudioStore.getState().workspace?.shots.find((item) => item.id === shot.id)?.durationSec).toBe(shot.durationSec);
    await act(async () => { [...host.querySelectorAll("button")].find((button) => button.textContent?.includes("确认对齐本镜"))!.click(); });
    expect(useStudioStore.getState().workspace?.shots.find((item) => item.id === shot.id)?.durationSec).toBe(4);
    expect(useStudioStore.getState().workspace?.shots.find((item) => item.id === other.id)?.durationSec).toBe(other.durationSec);
    await act(async () => { expect(await useEditHistoryStore.getState().undo()).toBe(true); });
    expect(useStudioStore.getState().workspace?.shots.find((item) => item.id === shot.id)?.durationSec).toBe(shot.durationSec);
  });

  it("#15: StudioShell toast renders at bottom-10 above the bottom status bar", async () => {
    await act(async () => {
      useStudioStore.setState({ toast: "已完成回归测试提示" });
      root.render(React.createElement(StudioShell, null, React.createElement("div", null, "body")));
    });
    const toastEl = host.querySelector('[role="status"]');
    expect(toastEl?.className).toContain("bottom-10");
    expect(toastEl?.className).not.toContain("bottom-4");
  });

  it("#16: saveProvider strips raw Electron IPC invoke error prefix from toast and thrown error", async () => {
    vi.spyOn(client, "saveProviderConfig").mockRejectedValue(
      new Error("Error invoking remote method 'aivora:models:save-provider': Error: 当前系统未启用密钥保险库，无法加密保存 API Key。"),
    );
    let caughtMessage = "";
    try {
      await useStudioStore.getState().saveProvider({
        name: "Test", protocol: "openai-chat", baseUrl: "https://example.com/v1", models: ["gpt-4o"], apiKey: "sk-test", enabled: true,
      });
    } catch (err) {
      caughtMessage = err instanceof Error ? err.message : String(err);
    }
    expect(caughtMessage).not.toContain("Error invoking remote method");
    expect(caughtMessage).toContain("当前系统未启用密钥保险库");
    const toast = useStudioStore.getState().toast ?? "";
    expect(toast).not.toContain("Error invoking remote method");
    expect(toast).toContain("当前系统未启用密钥保险库");
  });

  it("#18: EditorTimelineTracks offsets right-side badges left of dissolve overlap zone", async () => {
    const { workspace, ep } = await makeEditorFixture();
    const tl = buildTimelineFor(workspace, ep.id);
    const segments: TimelineSegment[] = tl.windows.map(({ shotId, ...w }) => ({
      ...w,
      shot: workspace.shots.find((s) => s.id === shotId)!,
    }));
    const { layouts, pxPerSec } = computeSegmentLayouts(segments, 1);

    await act(async () => {
      root.render(React.createElement(EditorTimelineTracks, {
        projectId: workspace.project.id,
        segments,
        layouts,
        pxPerSec,
        activeVersionByShotId: new Map(),
        speechMediaByShotId: new Map(),
        activeIndex: 0,
        bgmAsset: null,
        bgmVolumeDb: -18,
        bgmCues: [],
        musicAssets: [],
        selectedCueId: null,
      }));
    });
    const clip0 = host.querySelector('[data-testid="timeline-video-clip-0"]')!;
    const badgeWrap = Array.from(clip0.querySelectorAll("div")).find((d) => d.textContent?.includes("⚡"));
    expect(badgeWrap).toBeTruthy();
    expect(parseInt(badgeWrap!.style.marginRight || "0", 10)).toBeGreaterThanOrEqual(28);
  });

  it("时间轴手柄可用键盘逐帧裁点和调整顺序", async () => {
    const { workspace, ep } = await makeEditorFixture();
    const segments: TimelineSegment[] = buildTimelineFor(workspace, ep.id).windows.map(({ shotId, ...window }) => ({ ...window, shot: workspace.shots.find((shot) => shot.id === shotId)! }));
    const { layouts, pxPerSec } = computeSegmentLayouts(segments, 1);
    const trim = vi.fn(), reorder = vi.fn();
    await act(async () => root.render(<EditorTimelineTracks projectId={workspace.project.id} segments={segments} layouts={layouts} pxPerSec={pxPerSec}
      activeVersionByShotId={new Map()} speechMediaByShotId={new Map()} activeIndex={0} bgmAsset={null} bgmVolumeDb={-18} bgmCues={[]} musicAssets={[]} selectedCueId={null}
      onTrimShot={trim} onReorderShots={reorder} />));
    const handle = host.querySelector<HTMLElement>('[data-testid="trim-handle-left-0"]')!;
    expect(handle.tabIndex).toBe(0);
    handle.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }));
    expect(trim).toHaveBeenCalledWith(segments[0]!.shot.id, 0.033, 6);
    const reorderHandle = host.querySelector<HTMLElement>('[data-testid="clip-reorder-handle-0"]')!;
    reorderHandle.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }));
    expect(reorder).toHaveBeenCalledWith([segments[1]!.shot.id, segments[0]!.shot.id]);
  });

  it("下载横幅失败保留并可切镜重试，只归入候选", async () => {
    const { workspace, ep } = await makeEditorFixture();
    let onDownload!: (event: ExternalDownloadEvent) => void;
    vi.spyOn(client, "onExternalDownloadDetected").mockImplementation((callback) => { onDownload = callback; return () => undefined; });
    const assign = vi.spyOn(client, "assignExternalInboxItem")
      .mockResolvedValueOnce({ ok: false, message: "导入失败" })
      .mockResolvedValueOnce({ ok: true, message: "已归入候选", workspace });
    const ordinary = vi.spyOn(client, "importShotTake");
    await act(async () => { useStudioStore.setState({ workspace, activeEpisodeId: ep.id, activeShotId: workspace.shots[0]!.id }); root.render(<StoryboardStage />); });
    const event: ExternalDownloadEvent = { inboxItemId: "entry1", filePath: "local.mp4", fileName: "local.mp4", sizeBytes: 1, mediaKind: "video", sha256: "abc", detectedAt: "now" };
    await act(async () => { onDownload(event); });
    const button = () => host.querySelector<HTMLButtonElement>('[data-testid="btn-adopt-detected-download"]')!;
    await act(async () => { button().click(); });
    expect(host.querySelector('[data-testid="detected-download-banner"]')).not.toBeNull();
    expect(assign.mock.calls[0]![0]).toMatchObject({ shotId: workspace.shots[0]!.id, adoptImmediately: false });
    await act(async () => { useStudioStore.setState({ activeShotId: workspace.shots[1]!.id }); });
    await act(async () => { button().click(); });
    expect(assign.mock.calls[1]![0]).toMatchObject({ shotId: workspace.shots[1]!.id, adoptImmediately: false });
    expect(host.querySelector('[data-testid="detected-download-banner"]')).toBeNull();
    expect(ordinary).not.toHaveBeenCalled();
    expect(useStudioStore.getState().workspace!.shots.map((s) => s.selectedVideoTakeId)).toEqual(workspace.shots.map((s) => s.selectedVideoTakeId));
  });

  it("McpControlModal binds the displayed project, limits access to it and previews edits before applying", async () => {
    const { workspace } = await makeEditorFixture();
    const projectId = workspace.project.id;
    const idle = await client.getMcpServerStatus();
    const change = {
      id: "change-1", objectId: workspace.shots[0]!.id, kind: "shot", createdAt: new Date().toISOString(),
      status: "pending", preview: [{ id: workspace.shots[0]!.id, fields: [{ field: "subtitle", before: "旧字幕", after: "改后字幕" }] }],
    };
    const running = { ...idle, running: true, projectId, token: "isolated-session", endpointUrl: "http://127.0.0.1:1234/mcp", changes: [change] };
    const getStatus = vi.spyOn(client, "getMcpServerStatus").mockResolvedValue(idle);
    const start = vi.spyOn(client, "startMcpServer").mockResolvedValue(running);
    const apply = vi.spyOn(client, "applyMcpChange").mockResolvedValue();
    const undo = vi.spyOn(client, "undoMcpChange").mockResolvedValue();
    const reject = vi.spyOn(client, "rejectMcpChange").mockResolvedValue();
    const toggle = () => document.querySelector<HTMLButtonElement>('[data-testid="btn-toggle-mcp-server"]')!;
    const action = (label: string) => Array.from(document.querySelectorAll("button")).find((button) => button.textContent === label);
    await act(async () => {
      useStudioStore.setState({ workspace: null });
      root.render(React.createElement(McpControlModal, { open: true, onClose: () => {} }));
    });
    expect(toggle().disabled).toBe(true);
    await act(async () => { useStudioStore.setState({ workspace }); });
    await act(async () => toggle().click());
    expect(start).toHaveBeenCalledWith({ projectId, allowSharedLibrary: false });
    expect(document.body.textContent).toContain("旧字幕");
    expect(document.body.textContent).toContain("改后字幕");
    expect(document.body.textContent).not.toContain(running.token);
    expect(apply).not.toHaveBeenCalled();
    await act(async () => {
      useStudioStore.setState({ workspace: { ...workspace, project: { ...workspace.project, id: "another-work" } } });
    });
    expect(action("确认采纳此变更")).toBeUndefined();
    expect(action("复制 Token")).toBeUndefined();
    expect(document.body.textContent).not.toContain("改后字幕");
    await act(async () => { useStudioStore.setState({ workspace }); });
    getStatus.mockResolvedValue({ ...running, changes: [{ ...change, status: "applied" }] });
    await act(async () => action("确认采纳此变更")!.click());
    expect(apply).toHaveBeenCalledWith({ projectId, changeId: change.id });
    getStatus.mockResolvedValue({ ...running, changes: [{ ...change, id: "change-2" }] });
    await act(async () => action("撤销此变更")!.click());
    expect(undo).toHaveBeenCalledWith({ projectId, changeId: change.id });
    getStatus.mockResolvedValue({ ...running, changes: [] });
    await act(async () => action("拒绝此提案")!.click());
    expect(reject).toHaveBeenCalledWith({ projectId, changeId: "change-2" });
    expect(action("确认采纳此变更")).toBeUndefined();
  });

  it("#19: McpControlModal auto-polls getMcpServerStatus while open and running", async () => {
    vi.useFakeTimers();
    const getStatusSpy = vi.spyOn(client, "getMcpServerStatus")
      .mockResolvedValueOnce({
        projectId: "editor-test", allowSharedLibrary: false, changes: [],
        running: true, host: "127.0.0.1", port: 4321, endpointUrl: "http://127.0.0.1:4321/mcp", token: "tok", message: "ok",
        allowedTools: ["list_projects"], auditLog: [],
      })
      .mockResolvedValue({
        projectId: "editor-test", allowSharedLibrary: false, changes: [],
        running: true, host: "127.0.0.1", port: 4321, endpointUrl: "http://127.0.0.1:4321/mcp", token: "tok", message: "ok",
        allowedTools: ["list_projects"],
        auditLog: [{ id: "1", timestamp: "2026-12-02T08:00:00Z", method: "tools/call", toolName: "list_projects", ok: true, summary: "2 projects" }],
      });

    await act(async () => {
      root.render(React.createElement(McpControlModal, { open: true, onClose: () => {} }));
    });
    expect(getStatusSpy).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1600);
    });
    expect(getStatusSpy.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(document.body.textContent).toContain("list_projects");
    vi.useRealTimers();
  });

  it("#20: Performance Sheet prevents + 加一拍 wrapping and 单镜表演单 header truncation", async () => {
    const { workspace, ep } = await makeEditorFixture();
    await act(async () => {
      useStudioStore.setState({ workspace, activeEpisodeId: ep.id });
      root.render(
        React.createElement("div", null,
          React.createElement(ShotPerformanceSheetBox, {
            currentShot: workspace.shots[0]!,
            open: true,
            onClose: () => {},
          }),
          React.createElement(ShotPerformanceSheetFields, {
            draft: {
              intent: "入店避雨",
              openingState: "人物站立",
              beats: [{ order: 1, timeRange: "0-2s", action: "推门" }],
              keepConstraints: ["保持机位稳定"],
              endingState: "回望镜头",
              sourceMode: "offline_draft",
              providerSummary: "offline",
              dependencyDigest: "d1",
              updatedAt: "2026-12-02T00:00:00Z",
            },
            onUpdateDraft: () => {},
            onUpdateBeat: () => {},
            onAddBeat: () => {},
            onRemoveBeat: () => {},
          }),
        ),
      );
    });
    const addBeatBtn = Array.from(host.querySelectorAll("button")).find((b) => b.textContent?.includes("加一拍"));
    expect(addBeatBtn?.className).toContain("whitespace-nowrap");
    expect(addBeatBtn?.className).toContain("shrink-0");

    const titleSpan = Array.from(host.querySelectorAll("span")).find((s) => s.textContent === "单镜表演单");
    expect(titleSpan?.className).toContain("whitespace-nowrap");
    expect(titleSpan?.className).not.toContain("truncate");
  });
});
