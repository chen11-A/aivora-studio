// @vitest-environment happy-dom
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { evaluateEpisodeExportReadiness } from "@shared/media-selection";
import { computeEpisodeExportSnapshotDigest } from "@shared/studio-truth";
import { getDesktopClient } from "../../lib/desktop-client";
import { useStudioStore } from "../../store/useStudioStore";
import { ExportModal } from "./ExportModal";

let root: Root;
let host: HTMLDivElement;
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
  useStudioStore.setState({ workspace: null, activeEpisodeId: null, exportModalOpen: false, toast: null });
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function makeTwoShotWorkspace(options: {
  unvoicedCount: number;
  unconfirmedSpeaker?: boolean;
}) {
  const ws = await client.openDemoProject();
  const ep = ws.episodes[0]!;
  ws.shots = ws.shots.filter((s) => s.episodeId === ep.id).slice(0, 2);
  ws.shots.forEach((s, idx) => {
    const visual = ws.takes.find((t) => t.shotId === s.id)!;
    visual.kind = "video";
    visual.mediaPath = `assets/shot-${idx}.mp4`;
    s.selectedVideoTakeId = visual.id;
    s.selectedSpeechTakeId = null;
    s.dialogue = idx < options.unvoicedCount ? `测试对白第 ${idx + 1} 句` : "";
    s.subtitle = s.dialogue;
    s.speaker = idx < options.unvoicedCount ? "林晚" : "";
    s.speakerStatus =
      idx < options.unvoicedCount
        ? options.unconfirmedSpeaker
          ? "unconfirmed"
          : "confirmed"
        : "none";
    s.subtitleAlignmentStatus = "aligned";
  });
  return { ws, ep };
}

describe("ExportModal formal preflight status consistency (unvoiced native-audio vs hard blockers)", () => {
  it("shows amber 待修 2 项 (never green 已就绪) when 2 shots are unvoiced, while preserving native-audio sign-off & formal export", async () => {
    const { ws, ep } = await makeTwoShotWorkspace({ unvoicedCount: 2 });
    const readiness = evaluateEpisodeExportReadiness(ws, ep.id);
    expect(readiness.canExport).toBe(true);
    expect(readiness.canFormalExport).toBe(false);
    expect(readiness.formalBlockingIssues).toHaveLength(2);

    const digest = computeEpisodeExportSnapshotDigest(ws, ep.id);
    vi.spyOn(client, "preflightExportEpisode").mockResolvedValue({
      ok: true,
      blockingIssues: [],
      warnings: [],
      shortClips: [],
      freeSpaceMb: 4096,
    });
    vi.spyOn(client, "getEpisodePreviewTimeline").mockResolvedValue({
      ok: false,
      message: "skip",
    });
    const signOffSpy = vi.spyOn(client, "signOffEpisodeReview").mockImplementation(async () => ({
      ok: true,
      snapshotDigest: digest,
      workspace: {
        ...ws,
        signedOffEpisodeDigests: { ...(ws.signedOffEpisodeDigests ?? {}), [ep.id]: digest },
      },
      message: "已记录当前版本人工审片确认",
    }));

    await act(async () => {
      useStudioStore.setState({ workspace: ws, activeEpisodeId: ep.id, exportModalOpen: true });
      root.render(React.createElement(ExportModal, { readiness }));
    });

    // 1. Preflight badge MUST be amber "待修 2 项（未配音 · 保留原声可审片）", NEVER green "已就绪"
    const statusEl = document.body.querySelector('[data-testid="export-modal-preflight-status"]')!;
    expect(statusEl.getAttribute("data-tone")).toBe("amber");
    expect(statusEl.textContent).toContain("待修 2 项");
    expect(statusEl.textContent).toContain("保留原声");
    expect(statusEl.textContent).not.toBe("已就绪");

    // 2. Advisory box MUST be visible BEFORE sign-off and list both unvoiced shots
    const advisoryBox = document.body.querySelector('[data-testid="export-modal-advisory-box"]')!;
    expect(advisoryBox).toBeTruthy();
    expect(advisoryBox.textContent).toContain("第 1 镜");
    expect(advisoryBox.textContent).toContain("第 2 镜");

    // 3. Human sign-off requires listening to both shots.
    const signOffBtn = document.body.querySelector('[data-testid="export-modal-signoff-btn"]') as HTMLButtonElement;
    const exportBtn = document.body.querySelector('[data-testid="confirm-export-mp4"]') as HTMLButtonElement;
    expect(signOffBtn.disabled).toBe(true);
    const checks = document.querySelectorAll<HTMLInputElement>('[data-testid="heard-dialogue"]');
    expect(checks).toHaveLength(2);
    await act(async () => checks[0]!.click());
    expect(signOffBtn.disabled).toBe(true);
    await act(async () => checks[1]!.click());
    expect(signOffBtn.disabled).toBe(false);
    expect(document.body.textContent).toContain("环境声也可能通过");
    expect(document.body.textContent).toContain("核对说话人、台词和句尾");
    expect(signOffSpy).not.toHaveBeenCalled();
    expect(exportBtn.disabled).toBe(true); // still gated on human sign-off before click

    // 4. Clicking sign-off records confirmation and unlocks formal export while preserving advisory visibility
    await act(async () => {
      signOffBtn.click();
    });
    expect(signOffSpy).toHaveBeenCalledTimes(1);
    expect(signOffSpy.mock.calls[0]![0].expectedSnapshotDigest).toBe(digest);
    expect(document.body.querySelector('[data-testid="export-modal-signed-badge"]')).toBeTruthy();
    expect((document.body.querySelector('[data-testid="confirm-export-mp4"]') as HTMLButtonElement).disabled).toBe(false);
    expect(document.body.querySelector('[data-testid="export-modal-preflight-status"]')!.getAttribute("data-tone")).toBe("amber");
  });

  it("blocks formal sign-off & export in red when hard formal blockers (e.g. unconfirmed speaker) exist, while allowing preview mode", async () => {
    const { ws, ep } = await makeTwoShotWorkspace({ unvoicedCount: 1, unconfirmedSpeaker: true });
    const readiness = evaluateEpisodeExportReadiness(ws, ep.id);

    vi.spyOn(client, "preflightExportEpisode").mockResolvedValue({
      ok: true,
      blockingIssues: [],
      warnings: [],
      shortClips: [],
      freeSpaceMb: 4096,
    });
    vi.spyOn(client, "getEpisodePreviewTimeline").mockResolvedValue({
      ok: false,
      message: "skip",
    });

    await act(async () => {
      useStudioStore.setState({ workspace: ws, activeEpisodeId: ep.id, exportModalOpen: true });
      root.render(React.createElement(ExportModal, { readiness }));
    });

    const statusEl = document.body.querySelector('[data-testid="export-modal-preflight-status"]')!;
    expect(statusEl.getAttribute("data-tone")).toBe("danger");
    expect(statusEl.textContent).toContain("正式成片待修 1 项");
    expect((document.body.querySelector('[data-testid="export-modal-signoff-btn"]') as HTMLButtonElement).disabled).toBe(true);
    expect((document.body.querySelector('[data-testid="confirm-export-mp4"]') as HTMLButtonElement).disabled).toBe(true);

    // Switching to 快速试片 allows preview export cleanly
    const previewBtn = Array.from(document.body.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("快速试片"),
    )!;
    await act(async () => {
      previewBtn.click();
    });
    expect((document.body.querySelector('[data-testid="confirm-export-mp4"]') as HTMLButtonElement).disabled).toBe(false);
  });

  it("shows green 已就绪 only when zero blocking issues and zero unvoiced/preflight warnings exist", async () => {
    const { ws, ep } = await makeTwoShotWorkspace({ unvoicedCount: 0 });
    const readiness = evaluateEpisodeExportReadiness(ws, ep.id);

    vi.spyOn(client, "preflightExportEpisode").mockResolvedValue({
      ok: true,
      blockingIssues: [],
      warnings: [],
      shortClips: [],
      freeSpaceMb: 4096,
    });
    vi.spyOn(client, "getEpisodePreviewTimeline").mockResolvedValue({
      ok: false,
      message: "skip",
    });

    await act(async () => {
      useStudioStore.setState({ workspace: ws, activeEpisodeId: ep.id, exportModalOpen: true });
      root.render(React.createElement(ExportModal, { readiness }));
    });

    const statusEl = document.body.querySelector('[data-testid="export-modal-preflight-status"]')!;
    expect(statusEl.getAttribute("data-tone")).toBe("success");
    expect(statusEl.textContent).toBe("已就绪");
    expect(document.body.querySelector('[data-testid="export-modal-advisory-box"]')).toBeNull();
  });
});
