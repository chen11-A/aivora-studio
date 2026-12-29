// @vitest-environment happy-dom
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { InterruptedDirectorScene } from "../../shared/types/director-recovery";
import { getDesktopClient } from "../lib/desktop-client";
import {
  createDefaultDirectorRecoveryForm,
  DirectorRecoveryModal,
  validateAndBuildDirectorResolution,
} from "./DirectorRecoveryModal";

const activeScene: InterruptedDirectorScene = {
  inputDigest: "digest-scene-1",
  sceneLabel: "第1场 · 雨夜书店",
  modelLabel: "gpt-4.1",
  createdAt: "2026-12-25T11:00:00Z",
  ledgerId: "led-dir-1",
  ledgerStatus: "reserved",
  dispatched: true,
  reservedCents: 20,
  quotedCents: 18,
  settledCents: null,
  declaredCents: null,
  ledgerSnapshot: "snap-dir-1",
  active: true,
};

describe("DirectorRecoveryModal validation", () => {
  it("requires provider review, retry risk, and outcome-specific confirmation", () => {
    const base = createDefaultDirectorRecoveryForm();
    expect(
      validateAndBuildDirectorResolution({
        projectId: "proj-1",
        episodeId: "ep-1",
        scene: activeScene,
        form: base,
      }).ok,
    ).toBe(false);

    const paidValid = validateAndBuildDirectorResolution({
      projectId: "proj-1",
      episodeId: "ep-1",
      scene: activeScene,
      form: {
        chargeOutcome: "paid",
        providerReviewed: true,
        confirmedNoCharge: false,
        confirmedAdditionalCharge: true,
        understandsRetryRisk: true,
      },
    });
    expect(paidValid).toEqual({
      ok: true,
      payload: {
        projectId: "proj-1",
        episodeId: "ep-1",
        inputDigest: "digest-scene-1",
        expectedCreatedAt: "2026-12-25T11:00:00Z",
        providerReviewed: true,
        confirmedNoCharge: false,
        understandsRetryRisk: true,
        chargeOutcome: "paid",
        confirmedAdditionalCharge: true,
        expectedLedgerSnapshot: "snap-dir-1",
      },
    });

    expect(
      validateAndBuildDirectorResolution({
        projectId: "proj-1",
        episodeId: "ep-1",
        scene: { ...activeScene, active: false },
        form: {
          chargeOutcome: "no_charge",
          providerReviewed: true,
          confirmedNoCharge: true,
          confirmedAdditionalCharge: false,
          understandsRetryRisk: true,
        },
      }).ok,
    ).toBe(false);
  });
});

describe("DirectorRecoveryModal component", () => {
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

  it("loads interrupted director scenes and resolves safely after confirmations", async () => {
    const listSpy = vi
      .spyOn(client, "listInterruptedDirectorScenes")
      .mockResolvedValueOnce([activeScene])
      .mockResolvedValueOnce([]);
    const resolveSpy = vi
      .spyOn(client, "resolveInterruptedDirectorScene")
      .mockResolvedValue({ ok: true, message: "已安全恢复导演分场" });

    await act(async () => {
      root.render(
        <DirectorRecoveryModal
          open={true}
          onClose={vi.fn()}
          projectId="proj-1"
          episodeId="ep-1"
        />,
      );
    });
    await act(async () => {});

    expect(listSpy).toHaveBeenCalledWith({ projectId: "proj-1", episodeId: "ep-1" });
    expect(host.textContent).toContain("第1场 · 雨夜书店");

    const btn = host.querySelector(
      '[data-testid="resolve-scene-btn-digest-scene-1"]',
    ) as HTMLButtonElement;
    expect(btn.disabled).toBe(true);

    await act(async () => {
      (host.querySelector('[data-testid="check-provider-digest-scene-1"]') as HTMLInputElement).click();
      (host.querySelector('[data-testid="check-no-charge-digest-scene-1"]') as HTMLInputElement).click();
      (host.querySelector('[data-testid="check-retry-risk-digest-scene-1"]') as HTMLInputElement).click();
    });
    expect(btn.disabled).toBe(false);

    await act(async () => {
      btn.click();
    });

    expect(resolveSpy).toHaveBeenCalledWith({
      projectId: "proj-1",
      episodeId: "ep-1",
      inputDigest: "digest-scene-1",
      expectedCreatedAt: "2026-12-25T11:00:00Z",
      providerReviewed: true,
      confirmedNoCharge: true,
      understandsRetryRisk: true,
      chargeOutcome: "no_charge",
      confirmedAdditionalCharge: false,
      expectedLedgerSnapshot: "snap-dir-1",
    });
  });
});
