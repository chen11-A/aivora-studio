import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { performanceContractConflict } from "../../shared/performance-sheet";
import { ProjectStore } from "../storage/project-store";
import { buildOfflinePerformanceSheet } from "./performance-sheet";

it("does not inject face acting into a hand-only micro closeup", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "aivora-hand-sheet-"));
  const store = new ProjectStore(dir);
  try {
    const ws = store.createProject({ name: "手与信", aspectRatio: "16:9" });
    const shot = {
      ...ws.shots[0]!,
      scale: "特写" as const,
      visualPrompt: "全程只拍手和书，不露脸。指尖揭开书页，先接触信角再夹起一部分，保留纸张遮挡，停住。",
    };
    const sheet = buildOfflinePerformanceSheet(ws, shot, "micro_closeup");
    expect(JSON.stringify(sheet)).not.toMatch(/眼神|眼睛|五官|肩颈|额发|双唇/);
    expect(JSON.stringify(sheet)).toMatch(/指尖|接触/);
    expect(performanceContractConflict(shot.visualPrompt, sheet)).toBeNull();
  } finally {
    store.closeAll();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("reports incompatible action and visible-subject directives without blocking explicit temporal changes", () => {
  expect(
    performanceContractConflict("指尖抽出信纸", {
      intent: "不抽信",
      openingState: "",
      beats: [],
      keepConstraints: [],
      endingState: "",
    }),
  ).toMatch(/抽/);
  expect(
    performanceContractConflict("人物推开门", {
      intent: "门不能打开",
      openingState: "",
      beats: [],
      keepConstraints: [],
      endingState: "",
    }),
  ).toMatch(/门|打开/);
  expect(
    performanceContractConflict("只拍手，不露脸", {
      intent: "眼神先动",
      openingState: "",
      beats: [],
      keepConstraints: [],
      endingState: "",
    }),
  ).toMatch(/脸|眼/);
  expect(performanceContractConflict("先不打开门，随后再打开门", null)).toBeNull();
  expect(performanceContractConflict("手不退出画面，夹出信纸", null)).toBeNull();
});
