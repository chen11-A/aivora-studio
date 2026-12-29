// @vitest-environment happy-dom
import * as React from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { ObservationHistory } from "./ObservationPanel";
import type { DesktopResponse, Snapshot } from "../app/contracts";
import type { ObservationManifest, ObservationRecord } from "../observations/contracts";

it("labels zero-finding and insufficient-evidence model results without claiming approval", async () => {
  const snapshot = { project: { id: "p" }, revision: 4 } as Snapshot;
  const manifest = { basis: { purpose: "take-review", revision: 4 }, evidenceDigest: "a".repeat(64) } as ObservationManifest;
  const base: ObservationRecord = {
    evidenceDigest: manifest.evidenceDigest, basisDigest: "b".repeat(64),
    recordId: "one", createdAt: "2026-12-29T00:00:00Z", status: "current", evidenceOnly: true,
    observer: { kind: "vlm", modelId: "fixture", modelVersion: "fixture-v1", responseId: "response" },
    findings: [],
  };
  const records = [
    { manifest, record: { ...base, outcome: "no-reportable-findings" as const } },
    { manifest, record: { ...base, recordId: "two", outcome: "insufficient-evidence" as const, status: "stale" as const } },
    { manifest, record: { ...base, recordId: "three", findings: [{ kind: "fact" as const, text: "历史模型观察", frameIds: ["frame-01"] }] } },
  ];
  const request = vi.fn(async (): Promise<DesktopResponse> => ({ kind: "observationHistory", projectId: "p", revision: 4, records }));
  window.aivoraV4 = { request };
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  vi.stubGlobal("React", React);
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  try {
    await React.act(async () => { root.render(React.createElement(ObservationHistory, { snapshot })); });
    await React.act(async () => { container.querySelector("button")!.click(); });
    const rows = container.querySelectorAll("article");
    expect(rows).toHaveLength(3);
    expect(rows[0]!.textContent).toContain("在已批准静帧中未报告问题，不代表审片通过");
    expect(rows[1]!.textContent).toContain("历史依据");
    expect(rows[1]!.textContent).toContain("证据不足，无法判断");
    expect(rows[2]!.textContent).toContain("历史模型观察");
    for (const row of rows) {
      expect(row.textContent).toContain("未人工确认");
      expect(row.textContent).toContain("不会自动采用或改稿");
      expect(row.textContent).not.toContain("修改建议：");
    }
    expect(request).toHaveBeenCalledTimes(1);
  } finally {
    await React.act(async () => root.unmount());
    container.remove();
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: false });
    vi.unstubAllGlobals();
  }
});
