// @vitest-environment happy-dom
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EpisodeFinOpsSandbox } from "../../shared/types/budget";
import type { UnknownTextLedgerReview } from "../../shared/types/budget-manual-review";
import { getDesktopClient } from "../lib/desktop-client";
import { useStudioStore } from "../store/useStudioStore";
import {
  collectComplianceWarnings,
  FinOpsBudgetSandboxPanel,
  summarizeFinOpsSandbox,
  validateUnknownTextReviewForm,
} from "./FinOpsBudgetSandboxPanel";

const sampleSandbox: EpisodeFinOpsSandbox = {
  projectId: "proj-1",
  episodeId: "ep-1",
  totalShots: 10,
  tiers: [
    { tier: "S", count: 2, estimatedCents: 240, label: "S 级精选高精视频" },
    { tier: "A", count: 5, estimatedCents: 200, label: "A 级常规视频生成" },
    { tier: "B", count: 3, estimatedCents: 30, label: "B 级极速本地动态预览" },
  ],
  estimatedLowCents: 320,
  estimatedMidCents: 470,
  estimatedHighCents: 750,
  maxBudgetCents: 0,
  hardFreeze: false,
  remainingCents: null,
  overBudget: false,
};

describe("FinOpsBudgetSandboxPanel pure helpers", () => {
  it("distinguishes maxBudgetCents === 0 unlimited from hardFreeze === true", () => {
    const unlimited = summarizeFinOpsSandbox(sampleSandbox);
    expect(unlimited.budgetMode).toBe("unlimited");
    expect(unlimited.totalTierShots).toBe(10);
    expect(unlimited.totalTierCents).toBe(470);
    expect(unlimited.tiers.map((t) => t.sharePct)).toEqual([20, 50, 30]);

    const frozen = summarizeFinOpsSandbox({ ...sampleSandbox, hardFreeze: true });
    expect(frozen.budgetMode).toBe("hard_freeze");

    const over = summarizeFinOpsSandbox({ ...sampleSandbox, maxBudgetCents: 400, overBudget: true });
    expect(over.budgetMode).toBe("over_budget");
  });

  it("collects non-commercial compliance warnings for F5-TTS, Fish-Speech, and HunyuanVideo", () => {
    const notices = collectComplianceWarnings([
      "wan2.1-vace",
      "f5-tts",
      "fish-speech",
      "hunyuan-video",
      "F5-TTS",
    ]);
    const warnings = notices.filter((n) => n.severity === "warning");
    expect(warnings.map((w) => w.modelKey)).toEqual([
      "f5-tts",
      "fish-speech",
      "hunyuan-video",
    ]);
    expect(warnings.every((w) => !w.commercialSafe)).toBe(true);
  });

  it("validates manual unknown text ledger verification form", () => {
    expect(
      validateUnknownTextReviewForm({
        declaredUsd: "abc",
        evidenceNote: "账单 #12",
        providerReviewed: true,
        amountDeclared: true,
        understandsRetryRisk: true,
      }).ok,
    ).toBe(false);

    expect(
      validateUnknownTextReviewForm({
        declaredUsd: "0.42",
        evidenceNote: "ok",
        providerReviewed: true,
        amountDeclared: true,
        understandsRetryRisk: true,
      }).ok,
    ).toBe(false);

    expect(
      validateUnknownTextReviewForm({
        declaredUsd: "0.42",
        evidenceNote: "服务商控制台已确认扣费 $0.42",
        providerReviewed: true,
        amountDeclared: true,
        understandsRetryRisk: true,
      }),
    ).toEqual({
      ok: true,
      declaredCents: 42,
      evidenceNote: "服务商控制台已确认扣费 $0.42",
    });
  });
});

describe("FinOpsBudgetSandboxPanel component", () => {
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
    useStudioStore.setState({ workspace: null, modelCenter: null });
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("renders S/A/B funnel, toggles Hard-Freeze, warns on non-commercial models, and unlocks unknown text ledger", async () => {
    const pendingReview: UnknownTextLedgerReview = {
      ledgerId: "led-text-1",
      snapshot: "snap-1",
      inputSha256: "sha-1",
      providerLabel: "OpenAI Proxy",
      modelId: "gpt-4.1",
      note: "网络超时，文本分镜扣费结果未知",
      createdAt: "2026-12-25T10:00:00Z",
      reservedCents: 35,
      remoteTaskId: null,
      active: true,
      unavailableReason: null,
    };

    const estSpy = vi
      .spyOn(client, "estimateEpisodeFinOpsSandbox")
      .mockResolvedValue(sampleSandbox);
    const listRevSpy = vi
      .spyOn(client, "listUnknownTextLedgerReviews")
      .mockResolvedValue([pendingReview]);
    const capSpy = vi.spyOn(client, "setProjectBudgetCap").mockResolvedValue({
      projectId: "proj-1",
      maxBudgetCents: 0,
      settledCents: 0,
      estimatedSettledCents: 0,
      reservedCents: 0,
      unknownHoldCents: 0,
      unknownHoldCount: 0,
      remainingCents: null,
      hardFreeze: true,
    });
    const confirmSpy = vi
      .spyOn(client, "confirmUnknownTextLedgerReview")
      .mockResolvedValue({ ok: true, message: "核销成功，已解锁" });

    await act(async () => {
      root.render(<FinOpsBudgetSandboxPanel projectId="proj-1" episodeId="ep-1" />);
    });
    await act(async () => {});

    expect(estSpy).toHaveBeenCalledWith({ projectId: "proj-1", episodeId: "ep-1" });
    expect(listRevSpy).toHaveBeenCalledWith({ projectId: "proj-1" });
    expect(host.querySelector('[data-testid="finops-budget-mode-badge"]')?.getAttribute("data-mode")).toBe(
      "unlimited",
    );
    expect(host.querySelector('[data-testid="finops-tier-S"]')?.textContent).toContain("2 镜");
    expect(host.querySelector('[data-testid="finops-est-mid"]')?.textContent).toBe("$4.70");

    // Non-commercial open-source model warnings
    expect(host.querySelector('[data-testid="compliance-warning-f5-tts"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="compliance-warning-fish-speech"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="compliance-warning-hunyuan-video"]')).not.toBeNull();

    // Toggle Hard-Freeze switch
    await act(async () => {
      (host.querySelector('[data-testid="finops-hard-freeze-toggle"]') as HTMLButtonElement).click();
    });
    expect(capSpy).toHaveBeenCalledWith({
      projectId: "proj-1",
      maxBudgetCents: 0,
      hardFreeze: true,
      freezeOnly: true,
    });

    // A live reservation must never be manually cleared, even with a valid receipt.
    expect(host.textContent).toContain("请求仍在处理中");
    expect(host.querySelector('[data-testid="review-unlock-btn-led-text-1"]')).toBeNull();
    expect(confirmSpy).not.toHaveBeenCalled();
    listRevSpy.mockResolvedValue([{ ...pendingReview, active: false }]);
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="finops-refresh-btn"]')!.click());

    // Fill & submit unknown text ledger review
    const noteInput = host.querySelector('[data-testid="review-evidence-note-led-text-1"]') as HTMLInputElement;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setter.call(noteInput, "控制台流水 #9981 实扣 $0.35");
      noteInput.dispatchEvent(new Event("input", { bubbles: true }));
      noteInput.dispatchEvent(new Event("change", { bubbles: true }));
      (host.querySelector('[data-testid="review-check-provider-led-text-1"]') as HTMLInputElement).click();
      (host.querySelector('[data-testid="review-check-amount-led-text-1"]') as HTMLInputElement).click();
      (host.querySelector('[data-testid="review-check-risk-led-text-1"]') as HTMLInputElement).click();
    });
    await act(async () => {
      (host.querySelector('[data-testid="review-unlock-btn-led-text-1"]') as HTMLButtonElement).click();
    });

    expect(confirmSpy).toHaveBeenCalledWith({
      projectId: "proj-1",
      ledgerId: "led-text-1",
      snapshot: "snap-1",
      declaredCents: 35,
      evidenceNote: "控制台流水 #9981 实扣 $0.35",
      providerReviewed: true,
      amountDeclared: true,
      understandsRetryRisk: true,
    });
  });
});
