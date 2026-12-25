// @vitest-environment happy-dom
import * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { evaluateEpisodeExportReadiness } from "@shared/media-selection";
import { getDesktopClient } from "../../lib/desktop-client";
import { useStudioStore } from "../../store/useStudioStore";
import { ExportModal } from "../editor/ExportModal";
import { DeliveryOutputOptions } from "./DeliveryOutputOptions";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("R39 DeliveryOutputOptions & ExportModal display project export options revision", () => {
  it("shows the active project export options revision, short digest, and flags in DeliveryOutputOptions", async () => {
    vi.stubGlobal("React", React);
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const client = getDesktopClient();
    vi.spyOn(client, "getProjectExportOptions").mockResolvedValue({
      options: {
        aigcLabeling: true,
        aigcLabelText: "AIVORA测试标识",
        autoRoomTone: true,
        encoderPreference: "cpu_only",
      },
      revision: 3,
      contentSha256: "abcdef1234567890abcdef1234567890",
      updatedAt: "2026-12-25T10:00:00.000Z",
    });

    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(React.createElement(DeliveryOutputOptions, { projectId: "proj-1" }));
      });
      const versionBadge = host.querySelector('[data-testid="delivery-output-options-version"]');
      expect(versionBadge?.textContent).toContain("v3");
      expect(versionBadge?.textContent).toContain("abcdef12");
      expect(host.textContent).toContain("AIVORA测试标识");
      expect(host.textContent).toContain("环境底噪：开启");
      expect(host.textContent).toContain("编码：CPU");
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("shows project export options version in ExportModal and persists edited options before exporting", async () => {
    vi.stubGlobal("React", React);
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const client = getDesktopClient();
    const ws = await client.openDemoProject();
    const ep = ws.episodes[0]!;
    const readiness = evaluateEpisodeExportReadiness(ws, ep.id);

    vi.spyOn(client, "preflightExportEpisode").mockResolvedValue({
      ok: true,
      blockingIssues: [],
      warnings: [],
      shortClips: [],
      freeSpaceMb: 4096,
    });
    vi.spyOn(client, "getEpisodePreviewTimeline").mockResolvedValue({ ok: false, message: "skip" });
    vi.spyOn(client, "getProjectExportOptions").mockResolvedValue({
      options: {
        aigcLabeling: false,
        aigcLabelText: "AI生成",
        autoRoomTone: false,
        encoderPreference: "auto",
      },
      revision: 2,
      contentSha256: "99887766554433221100",
      updatedAt: "2026-12-25T10:00:00.000Z",
    });
    const saveSpy = vi.spyOn(client, "saveProjectExportOptions").mockResolvedValue({
      options: {
        aigcLabeling: false,
        aigcLabelText: "AI生成",
        autoRoomTone: false,
        encoderPreference: "cpu_only",
      },
      revision: 3,
      contentSha256: "11223344556677889900",
      updatedAt: "2026-12-25T10:05:00.000Z",
    });

    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const prev = useStudioStore.getState();
    try {
      await act(async () => {
        useStudioStore.setState({ workspace: ws, activeEpisodeId: ep.id, exportModalOpen: true });
        root.render(React.createElement(ExportModal, { readiness }));
      });
      const versionEl = document.body.querySelector('[data-testid="export-modal-options-version"]');
      expect(versionEl?.textContent).toContain("方案 v2");
      expect(versionEl?.textContent).toContain("99887766");

      // Switch encoder preference -> shows Save button and saves revision 2 -> 3
      const cpuBtn = document.body.querySelector('[data-testid="encoder-pref-cpu"]') as HTMLButtonElement;
      await act(async () => cpuBtn.click());
      const saveBtn = document.body.querySelector(
        '[data-testid="save-project-export-options-btn"]',
      ) as HTMLButtonElement;
      expect(saveBtn).toBeTruthy();
      await act(async () => saveBtn.click());
      expect(saveSpy).toHaveBeenCalledWith({
        projectId: ws.project.id,
        options: {
          aigcLabeling: false,
          aigcLabelText: "AI生成",
          autoRoomTone: false,
          encoderPreference: "cpu_only",
        },
        expectedRevision: 2,
      });
      expect(
        document.body.querySelector('[data-testid="export-modal-options-version"]')?.textContent,
      ).toContain("方案 v3");
    } finally {
      await act(async () => {
        root.unmount();
        useStudioStore.setState(prev);
      });
      host.remove();
    }
  });
});
