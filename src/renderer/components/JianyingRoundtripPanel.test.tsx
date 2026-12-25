// @vitest-environment happy-dom
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Shot } from "../../shared/types/domain";
import type { JianyingInspectResult } from "../../shared/types/jianying-roundtrip";
import { getDesktopClient } from "../lib/desktop-client";
import {
  JianyingRoundtripPanel,
  resolveJianyingDegradationState,
} from "./JianyingRoundtripPanel";

const plaintextInspect: JianyingInspectResult = {
  ok: true,
  draftDir: "D:\\Drafts\\ep1-v5",
  versionKind: "plaintext_v5_or_earlier",
  encryptedDetected: false,
  fallbackSuggested: null,
  timelineRevision: "rev-5",
  matchedShots: 3,
  unmatchedSegments: 0,
  diffSummary: {
    timingChangedCount: 1,
    textChangedCount: 1,
    addedCount: 0,
    deletedCount: 0,
    reorderedCount: 0,
  },
  diffs: [
    {
      segmentId: "seg-1",
      shotId: "shot-1",
      trackType: "video",
      changeKind: "timing",
      beforeStartMs: 0,
      beforeDurationMs: 3000,
      afterStartMs: 0,
      afterDurationMs: 2600,
    },
  ],
  message: "检测到 <=5.9 明文草稿",
};

const encryptedInspect: JianyingInspectResult = {
  ok: false,
  draftDir: "D:\\Drafts\\ep1-v6",
  versionKind: "encrypted_v6_or_later",
  encryptedDetected: true,
  warningMessage: "剪映 6.0+ 草稿已加密，无法直接写回",
  fallbackSuggested: "fcpxml_srt",
  matchedShots: 0,
  unmatchedSegments: 0,
  diffSummary: {
    timingChangedCount: 0,
    textChangedCount: 0,
    addedCount: 0,
    deletedCount: 0,
    reorderedCount: 0,
  },
  diffs: [],
  message: "剪映 6.0+ 加密草稿",
};

const sampleShot: Shot = {
  id: "shot-1",
  sceneId: "scene-1",
  episodeId: "ep-1",
  orderIndex: 0,
  title: "开场雨水特写",
  scale: "特写",
  cameraMove: "固定",
  durationSec: 3,
  trimInSec: 0,
  trimOutSec: 0,
  visualPrompt: "",
  negativePrompt: "",
  dialogue: "",
  speaker: "",
  speakerAssetId: null,
  speakerStatus: "none",
  subtitle: "",
  sourceSpan: null,
  keyBeat: false,
  keyBeatReason: "",
  videoPlanMode: "paid_video",
  characterAssetIds: [],
  selectedImageTakeId: null,
  selectedVideoTakeId: null,
  selectedSpeechTakeId: null,
  updatedAt: "now",
};

describe("JianyingRoundtripPanel degradation helper", () => {
  it("blocks direct apply and activates FCPXML+SRT fallback on >=6.0 encrypted drafts", () => {
    const enc = resolveJianyingDegradationState(encryptedInspect);
    expect(enc.encryptedBlocked).toBe(true);
    expect(enc.canApplyPlaintext).toBe(false);
    expect(enc.showFcpxmlFallback).toBe(true);
    expect(enc.bannerTone).toBe("warning");

    const plain = resolveJianyingDegradationState(plaintextInspect);
    expect(plain.encryptedBlocked).toBe(false);
    expect(plain.canApplyPlaintext).toBe(true);
    expect(plain.showFcpxmlFallback).toBe(false);
  });
});

describe("JianyingRoundtripPanel component", () => {
  let host: HTMLDivElement;
  let root: Root;
  const client = getDesktopClient();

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

  it("handles v5.9 plaintext apply and v6.0+ encrypted auto-fallback to FCPXML+SRT", async () => {
    const inspectSpy = vi
      .spyOn(client, "inspectJianyingDraftDiff")
      .mockResolvedValueOnce(plaintextInspect)
      .mockResolvedValueOnce(encryptedInspect);
    const applySpy = vi.spyOn(client, "applyJianyingDraftDiff").mockResolvedValue({
      ok: true,
      updatedShotCount: 1,
      updatedSubtitleCount: 0,
      message: "已应用 1 镜修订",
    });
    const fallbackSpy = vi.spyOn(client, "exportFcpxmlSrtFallback").mockResolvedValue({
      ok: true,
      fcpxmlPath: "D:\\Exports\\ep1.fcpxml",
      srtPath: "D:\\Exports\\ep1.srt",
      message: "已导出 FCPXML + SRT 回退工程",
    });

    await act(async () => {
      root.render(
        <JianyingRoundtripPanel
          projectId="proj-1"
          episodeId="ep-1"
          shots={[sampleShot]}
          activeShotId="shot-1"
        />,
      );
    });

    const dirInput = host.querySelector('[data-testid="jianying-draft-dir-input"]') as HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;

    // 1. Inspect v5.9 plaintext draft & apply
    await act(async () => {
      setter.call(dirInput, "D:\\Drafts\\ep1-v5");
      dirInput.dispatchEvent(new Event("input", { bubbles: true }));
      dirInput.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await act(async () => {
      (host.querySelector('[data-testid="jianying-inspect-btn"]') as HTMLButtonElement).click();
    });
    expect(inspectSpy).toHaveBeenCalledTimes(1);
    expect(host.querySelector('[data-testid="jianying-plaintext-banner"]')).not.toBeNull();
    await act(async () => {
      (host.querySelector('[data-testid="jianying-apply-btn"]') as HTMLButtonElement).click();
    });
    expect(applySpy).toHaveBeenCalledWith({
      projectId: "proj-1",
      episodeId: "ep-1",
      draftDir: "D:\\Drafts\\ep1-v5",
      applyTiming: true,
      applySubtitles: true,
      expectedRevision: "rev-5",
    });

    // 2. Inspect v6.0+ encrypted draft -> blocks apply and triggers FCPXML+SRT fallback
    await act(async () => {
      setter.call(dirInput, "D:\\Drafts\\ep1-v6");
      dirInput.dispatchEvent(new Event("input", { bubbles: true }));
      dirInput.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await act(async () => {
      (host.querySelector('[data-testid="jianying-inspect-btn"]') as HTMLButtonElement).click();
    });
    expect(host.querySelector('[data-testid="jianying-encrypted-warning"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="jianying-apply-btn"]')).toBeNull();

    await act(async () => {
      (host.querySelector('[data-testid="jianying-fcpxml-fallback-btn"]') as HTMLButtonElement).click();
    });
    expect(fallbackSpy).toHaveBeenCalledWith({ projectId: "proj-1", episodeId: "ep-1" });
    expect(host.querySelector('[data-testid="fcpxml-fallback-result"]')?.textContent).toContain(
      "ep1.fcpxml",
    );
  });

  it("runs overseas QC, saves export compliance options, and saves shot feedback", async () => {
    const qcSpy = vi.spyOn(client, "runEpisodeOverseasQc").mockResolvedValue({
      ok: true,
      projectId: "proj-1",
      episodeId: "ep-1",
      generatedAt: "now",
      passCount: 4,
      warningCount: 1,
      failCount: 0,
      items: [
        {
          code: "SAFE_ZONE_WARN",
          category: "safe_zone",
          severity: "warning",
          shotId: "shot-1",
          shotTitle: "开场雨水特写",
          summary: "字幕略贴近底部避让区",
        },
      ],
      message: "出海预检完成",
    });
    vi.spyOn(client, "getProjectExportOptions").mockResolvedValue({
      options: {
        aigcLabeling: false,
        aigcLabelText: "AI生成",
        autoRoomTone: false,
        encoderPreference: "auto",
      },
      revision: 2,
      contentSha256: "abc",
      updatedAt: null,
    });
    const saveOptsSpy = vi.spyOn(client, "saveProjectExportOptions").mockResolvedValue({
      options: {
        aigcLabeling: true,
        aigcLabelText: "AI生成",
        autoRoomTone: true,
        encoderPreference: "cpu_only",
      },
      revision: 3,
      contentSha256: "def",
      updatedAt: "now",
    });
    vi.spyOn(client, "listShotFeedback").mockResolvedValue({ items: [], aiTurns: [] });
    const saveFeedbackSpy = vi
      .spyOn(client, "saveShotFeedback")
      .mockResolvedValue({ ok: true, id: "fb-1" });

    await act(async () => {
      root.render(
        <JianyingRoundtripPanel
          projectId="proj-1"
          episodeId="ep-1"
          shots={[sampleShot]}
          activeShotId="shot-1"
          initialTab="qc_export"
        />,
      );
    });

    await act(async () => {
      (host.querySelector('[data-testid="run-overseas-qc-btn"]') as HTMLButtonElement).click();
    });
    expect(qcSpy).toHaveBeenCalledWith({ projectId: "proj-1", episodeId: "ep-1" });
    expect(host.querySelector('[data-testid="overseas-qc-report"]')?.textContent).toContain(
      "字幕略贴近底部避让区",
    );

    await act(async () => {
      (host.querySelector('[data-testid="export-opt-aigc-toggle"]') as HTMLInputElement).click();
      (host.querySelector('[data-testid="export-opt-roomtone-toggle"]') as HTMLInputElement).click();
      const sel = host.querySelector('[data-testid="export-opt-encoder-select"]') as HTMLSelectElement;
      sel.value = "cpu_only";
      sel.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await act(async () => {
      (host.querySelector('[data-testid="export-opt-save-btn"]') as HTMLButtonElement).click();
    });
    expect(saveOptsSpy).toHaveBeenCalledWith({
      projectId: "proj-1",
      options: {
        aigcLabeling: true,
        aigcLabelText: "AI生成",
        autoRoomTone: true,
        encoderPreference: "cpu_only",
      },
      expectedRevision: 2,
    });

    // Switch to feedback tab and submit note
    await act(async () => {
      (host.querySelector('[data-testid="roundtrip-tab-feedback"]') as HTMLButtonElement).click();
    });
    const noteArea = host.querySelector('[data-testid="feedback-note-input"]') as HTMLTextAreaElement;
    const textSetter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
    await act(async () => {
      textSetter.call(noteArea, "雨滴反光太暗，建议提亮 10%");
      noteArea.dispatchEvent(new Event("input", { bubbles: true }));
      noteArea.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await act(async () => {
      (host.querySelector('[data-testid="feedback-save-btn"]') as HTMLButtonElement).click();
    });
    expect(saveFeedbackSpy).toHaveBeenCalledWith({
      projectId: "proj-1",
      episodeId: "ep-1",
      shotId: "shot-1",
      note: "雨滴反光太暗，建议提亮 10%",
    });
  });
});
