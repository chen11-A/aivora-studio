// @vitest-environment happy-dom
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { previewTimelineSnapshotKey } from "@shared/preview-timeline";
import type { SeamAnalysisResult } from "@shared/types/seam-continuation";
import { getDesktopClient } from "../../lib/desktop-client";
import { useStudioStore } from "../../store/useStudioStore";
import { SeamCandidateComparePanel } from "./SeamCandidateComparePanel";
import { EditorStage } from "./EditorStage";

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
  useStudioStore.setState({ workspace: null, activeEpisodeId: null, exportModalOpen: false, lastExportResult: null, toast: null });
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function flushUi(ms = 20) {
  await act(async () => { await new Promise((r) => setTimeout(r, ms)); });
}

describe("SeamContinuationModal inside Editor 看接缝", () => {
  it("opens from ShotSeamContinuityCard, renders zero-cost banner, Flow honest pack, A/B compare, and insert_between shift gate", async () => {
    const ws = await client.openDemoProject();
    const ep = ws.episodes[0]!;
    ws.shots = ws.shots.filter((s) => s.episodeId === ep.id).slice(0, 2);
    ws.project.bgmAssetId = null;
    ep.bgmCues = [];
    const s1 = ws.shots[0]!;
    const s2 = ws.shots[1]!;
    Object.assign(s1, { durationSec: 3, trimInSec: 0, trimOutSec: 3 });
    Object.assign(s2, { durationSec: 4, trimInSec: 0, trimOutSec: 4 });
    const t1 = ws.takes.find((t) => t.shotId === s1.id)!; t1.kind = "video"; t1.mediaPath = "assets/s1.mp4"; s1.selectedVideoTakeId = t1.id;
    const t2 = ws.takes.find((t) => t.shotId === s2.id)!; t2.kind = "video"; t2.mediaPath = "assets/s2.mp4"; s2.selectedVideoTakeId = t2.id;

    let candidatesState: SeamAnalysisResult["candidates"] = [];
    const buildAnalysis = (): SeamAnalysisResult => ({
      ok: true, projectId: ws.project.id, episodeId: ep.id,
      prevShotId: s1.id, nextShotId: s2.id, prevShotIndex: 1, nextShotIndex: 2,
      prevShotTitle: s1.title, nextShotTitle: s2.title,
      prevAdoptedTakeId: t1.id, prevAdoptedVersion: 1, nextAdoptedTakeId: t2.id, nextAdoptedVersion: 1,
      prevTrimInSec: 0, prevTrimOutSec: 3, nextTrimInSec: 0, nextTrimOutSec: 4,
      prevSourceDurationSec: 4.5, nextSourceDurationSec: 4, sparePrevTailSec: 1.5, spareNextHeadSec: 0,
      prevAlternateTakeCount: 0, nextAlternateTakeCount: 0,
      canFixWithoutGeneration: true, noGenReasons: ["前镜实际采用出点后尚有 1.5s 未用完的源视频余量，可先拉长出点微调"],
      sameZone: true, targetZoneLabel: "露天码头", excludedZoneLabels: ["雨棚"],
      recommendedStrategy: "insert_bridge", recommendedPlacement: "insert_between", recommendedHandoffTarget: "flow_ingredients",
      strategyReasons: ["检测到关键交接动作缺口（林晚右手将铜钥匙递出，沈叔左手接稳铜钥匙）"],
      defaultActionBeat: "林晚右手递出铜钥匙，沈叔左掌接稳",
      compiledPrompt: "空间与场景锁定：露天码头，严格不回雨棚。", promptContradictions: [],
      groundedRefs: [{ assetId: "ast_shop", name: "露天码头", kind: "scene", mediaPath: "assets/dock.png" }],
      timelineImpactByPlacement: {
        replace_next: { placement: "replace_next", cutTimeSec: 3, downstreamShotCount: 0, affectedSubtitleCueCount: 0, affectedBgmCueCount: 0, willShiftTimeline: false, summary: "零挪动替换后镜" },
        replace_prev: { placement: "replace_prev", cutTimeSec: 3, downstreamShotCount: 0, affectedSubtitleCueCount: 0, affectedBgmCueCount: 0, willShiftTimeline: false, summary: "零挪动替换前镜" },
        insert_between: { placement: "insert_between", cutTimeSec: 3, downstreamShotCount: 1, affectedSubtitleCueCount: 2, affectedBgmCueCount: 1, willShiftTimeline: true, summary: "将在第 1 镜后插入 3.0s 过渡镜：顺移 1 镜、2 条字幕、1 段配乐" },
      },
      apiProviderConfigured: false, apiProviderLabel: "未配置视频模型", apiProtocol: "none", apiModelId: "",
      compatibilityByTarget: {
        api: { handoffTarget: "api", effectiveVideoGenMode: "first_frame", includeTailClip: false, includePrevTailFrame: false, includeNextHeadFrame: false, includeLockedRefs: false, warnings: [], blockingReason: "未配置模型" },
        flow_extend: { handoffTarget: "flow_extend", effectiveVideoGenMode: "first_frame", includeTailClip: true, includePrevTailFrame: false, includeNextHeadFrame: false, includeLockedRefs: false, warnings: [], blockingReason: null },
        flow_frames: { handoffTarget: "flow_frames", effectiveVideoGenMode: "first_frame", includeTailClip: false, includePrevTailFrame: true, includeNextHeadFrame: false, includeLockedRefs: false, warnings: [], blockingReason: null },
        flow_ingredients: { handoffTarget: "flow_ingredients", effectiveVideoGenMode: "multimodal_ref", includeTailClip: false, includePrevTailFrame: false, includeNextHeadFrame: false, includeLockedRefs: true, warnings: [], blockingReason: null },
      },
      candidates: candidatesState,
    });

    vi.spyOn(client, "getEpisodePreviewTimeline").mockResolvedValue({
      ok: true,
      timeline: {
        projectId: ws.project.id, episodeId: ep.id,
        snapshotKey: previewTimelineSnapshotKey(ws, ep.id), totalDurationSec: 7,
        windows: [
          { shotId: s1.id, index: 0, startSec: 0, endSec: 3, durationSec: 3, trimInSec: 0, trimOutSec: 3, playbackRate: 1, activePlaybackSec: 3, lastIncludedVideoTimeSec: 2.96, freezeTailSec: 0, visualTakeId: t1.id, speechTakeId: null, speechOffsetSec: 0, spokenDurationSec: null, outgoingTransition: null },
          { shotId: s2.id, index: 1, startSec: 3, endSec: 7, durationSec: 4, trimInSec: 0, trimOutSec: 4, playbackRate: 1, activePlaybackSec: 4, lastIncludedVideoTimeSec: 3.96, freezeTailSec: 0, visualTakeId: t2.id, speechTakeId: null, speechOffsetSec: 0, spokenDurationSec: null, outgoingTransition: null },
        ],
        cues: [],
      },
    });
    vi.spyOn(client, "analyzeSeamContinuation").mockImplementation(async (input) => ({ ...buildAnalysis(), ...(input.previewFrames ? { framePreviews: { first: { mediaPath: "assets/first.png", mediaSha256: "first" }, next: { mediaPath: "assets/old.png", mediaSha256: "old" } } } : {}) }));
    vi.spyOn(client, "exportSeamFlowPack").mockImplementation(async () => {
      const cand = {
        id: "scand_1", prevShotId: s1.id, nextShotId: s2.id, strategy: "insert_bridge" as const,
        placement: "insert_between" as const, handoffTarget: "flow_ingredients" as const,
        status: "packed_awaiting_manual_flow" as const, prompt: "露天码头递钥匙", actionBeat: "林晚递钥匙给沈叔",
        referenceLabels: ["露天码头"], excludedZoneLabels: ["雨棚"], sourcePrevTakeId: t1.id,
        sourcePrevTrimInSec: 0, sourcePrevTrimOutSec: 3, packDir: "/tmp/pack", dropDir: "/tmp/pack/回流放入这里",
        flowUrl: "https://flow.google.com/", candidateTakeId: null, mediaPath: null, mediaSha256: null, durationSec: null,
        jobId: null, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
      };
      candidatesState = [cand];
      return { ok: true, message: "已打包，待你在 Flow 点击生成", candidate: cand, outputDir: "/tmp/pack", dropDir: "/tmp/pack/回流放入这里" };
    });
    vi.spyOn(client, "importSeamCandidate").mockImplementation(async () => {
      const cand = { ...candidatesState[0]!, status: "returned_candidate" as const, mediaPath: "assets/seam_cand.mp4", mediaSha256: "sha_cand", durationSec: 2.5 };
      candidatesState = [cand];
      return { ok: true, message: "回片已挂为候选", candidate: cand };
    });
    vi.spyOn(client, "previewSeamCandidate").mockResolvedValue({
      ok: true, originalMediaPath: "exports/.seam-previews/orig.mp4", originalDurationSec: 3,
      candidateMediaPath: "exports/.seam-previews/cand.mp4", candidateDurationSec: 3.5, message: "ok",
    });
    const adoptSpy = vi.spyOn(client, "adoptSeamCandidate").mockResolvedValue({ ok: true, insertedShotId: "sh_bridge", message: "已插入 2.5s 过渡镜" });
    vi.spyOn(client, "updateShot").mockImplementation(async (inp) => ({ ...s1, ...inp }) as typeof s1);

    useStudioStore.setState({ workspace: ws, activeEpisodeId: ep.id });
    await act(async () => { root.render(React.createElement(EditorStage)); });
    await flushUi();

    const openBtn = host.querySelector<HTMLButtonElement>('[data-testid="btn-seam-generate-continuation"]');
    expect(openBtn).not.toBeNull();
    await act(async () => { openBtn!.click(); });
    await flushUi();

    expect(host.querySelector('[data-testid="seam-continuation-modal"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="seam-zero-cost-banner"]')?.textContent).toContain("1.5s");

    // Pack Flow -> verify honest manual status
    await act(async () => { host.querySelector<HTMLButtonElement>('[data-testid="btn-export-flow-seam-pack"]')!.click(); });
    await flushUi();
    expect(host.querySelector('[data-testid="seam-candidate-status-scand_1"]')?.textContent).toContain("待你在 Flow 点击生成");

    // Import return MP4 -> compare A/B -> adopt requires shift confirmation
    await act(async () => { host.querySelector<HTMLButtonElement>('[data-testid="btn-import-seam-mp4"]')!.click(); });
    await flushUi();
    await act(async () => { host.querySelector<HTMLButtonElement>('[data-testid="btn-compare-seam-candidate-scand_1"]')!.click(); });
    await flushUi();
    expect(host.querySelector('[data-testid="seam-ab-players-scand_1"]')).not.toBeNull();

    await act(async () => { host.querySelector<HTMLButtonElement>('[data-testid="btn-adopt-seam-candidate-scand_1"]')!.click(); });
    await flushUi();
    expect(adoptSpy).not.toHaveBeenCalled();
    const confirmBox = host.querySelector('[data-testid="insert-shift-confirm-box"]');
    expect(confirmBox?.textContent).toContain("顺移 1 镜");

    expect(host.querySelector<HTMLInputElement>('[data-testid="checkbox-shift-episode-subtitles"]')?.checked).toBe(false);
    await act(async () => { host.querySelector<HTMLButtonElement>('[data-testid="btn-confirm-insert-shift"]')!.click(); });
    await flushUi();
    expect(adoptSpy).toHaveBeenCalledWith(expect.objectContaining({ candidateId: "scand_1", confirmTimelineShift: true, shiftEpisodeSubtitles: false }));

    // Frames require visible image loading, an explicit target decision, and a fresh confirmation.
    const buttons = () => [...host.querySelectorAll<HTMLButtonElement>("button")];
    await act(async () => { buttons().find((button) => button.textContent?.includes("同机位尾段续拍"))!.click(); });
    const packButton = host.querySelector<HTMLButtonElement>('[data-testid="btn-export-flow-seam-pack"]')!;
    expect(packButton.disabled).toBe(true);
    await act(async () => { buttons().find((button) => button.textContent === "提取并查看接缝帧")!.click(); });
    await flushUi();
    await act(async () => { host.querySelector<HTMLImageElement>('img[alt="待确认起帧"]')!.dispatchEvent(new Event("load")); });
    const select = host.querySelector<HTMLSelectElement>('[data-testid="seam-frame-review"] select')!;
    await act(async () => { select.value = "none"; select.dispatchEvent(new Event("change", { bubbles: true })); });
    await act(async () => { buttons().find((button) => button.textContent === "我已核对起帧及目标选择")!.click(); });
    expect(host.querySelector<HTMLButtonElement>('[data-testid="btn-export-flow-seam-pack"]')!.disabled).toBe(false);
    await act(async () => { host.querySelector<HTMLButtonElement>('[data-testid="btn-export-flow-seam-pack"]')!.click(); });
    expect(client.exportSeamFlowPack).toHaveBeenLastCalledWith(expect.objectContaining({ frameReview: expect.objectContaining({ targetChoice: "none", targetSha256: null, firstSha256: "first", placement: "replace_next" }) }));

    const undo = vi.spyOn(client, "undoSeamAdoption").mockResolvedValue({ ok: true, workspace: ws, message: "撤销成功" });
    const updated = vi.fn();
    await act(async () => root.render(React.createElement(SeamCandidateComparePanel, {
      projectId: ws.project.id, episodeId: ep.id, prevShotId: s1.id, nextShotId: s2.id,
      candidates: [{ ...candidatesState[0]!, status: "adopted" }],
      timelineImpactByPlacement: buildAnalysis().timelineImpactByPlacement,
      onWorkspaceUpdated: updated, onScanPackDropDir: vi.fn(),
    })));
    await act(async () => { host.querySelector<HTMLButtonElement>('[data-testid="btn-undo-seam-scand_1"]')!.click(); });
    await flushUi();
    expect(undo).toHaveBeenCalledWith({ projectId: ws.project.id, episodeId: ep.id, candidateId: "scand_1" });
    expect(updated).toHaveBeenCalledWith(ws, "撤销成功");
    expect(host.querySelector('[data-testid="btn-reject-seam-scand_1"]')).toBeNull();

    const reject = vi.spyOn(client, "rejectSeamCandidate").mockResolvedValue({ ok: true, workspace: ws, message: "拒绝成功" });
    vi.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValueOnce(true);
    await act(async () => root.render(React.createElement(SeamCandidateComparePanel, {
      projectId: ws.project.id, episodeId: ep.id, prevShotId: s1.id, nextShotId: s2.id,
      candidates: [{ ...candidatesState[0]!, status: "returned_candidate", mediaPath: "assets/seam_cand.mp4", mediaSha256: "sha_cand" }],
      timelineImpactByPlacement: buildAnalysis().timelineImpactByPlacement,
      onWorkspaceUpdated: updated, onScanPackDropDir: vi.fn(),
    })));
    const rejectButton = host.querySelector<HTMLButtonElement>('[data-testid="btn-reject-seam-scand_1"]')!;
    await act(async () => { rejectButton.click(); });
    expect(reject).not.toHaveBeenCalled();
    await act(async () => { rejectButton.click(); });
    await flushUi();
    expect(reject).toHaveBeenCalledWith({ projectId: ws.project.id, episodeId: ep.id, nextShotId: s2.id, candidateId: "scand_1" });
    expect(updated).toHaveBeenLastCalledWith(ws, "拒绝成功");
  });
});
