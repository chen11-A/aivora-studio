import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { computePerformanceSheetDependencyDigest } from "../../shared/performance-sheet";
import { ProjectWorkspaceSchema, ShotSchema, TakeSchema } from "../../shared/types/domain";
import { ShotPerformanceSheetSchema } from "../../shared/types/performance-sheet";
import type { GenerationPlan } from "../../shared/types/jobs";
import { captureSeamSource } from "./seam-source";
import { detectGenerationPlanDrift } from "./plan-drift";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixture() {
  const dirPath = mkdtempSync(join(tmpdir(), "seam-source-"));
  dirs.push(dirPath);
  mkdirSync(join(dirPath, "assets"));
  const shots = ["a", "b"].map((id, orderIndex) => ShotSchema.parse({
    id, orderIndex, title: id, episodeId: "e", sceneId: "s", updatedAt: "", selectedVideoTakeId: id,
  }));
  const takes = shots.map(({ id }) => {
    const mediaPath = `assets/${id}.mp4`;
    writeFileSync(join(dirPath, mediaPath), id);
    return TakeSchema.parse({ id, shotId: id, versionNumber: 1, mediaPath, kind: "video", createdAt: "" });
  });
  const ws = ProjectWorkspaceSchema.parse({
    dirPath, shots, takes, project: { id: "p", name: "接缝", createdAt: "", updatedAt: "" },
    episodes: [{ id: "e", projectId: "p", title: "第一集", orderIndex: 0, scriptText: "", updatedAt: "" }],
    scenes: [], assets: [], jobs: [],
  });
  const prev = ws.shots[0]!;
  const next = ws.shots[1]!;
  next.performanceSheet = ShotPerformanceSheetSchema.parse({
    dependencyDigest: computePerformanceSheetDependencyDigest(ws, next), beats: [{ order: 1, action: "回头" }],
  });
  writeFileSync(join(dirPath, "assets/frame.png"), "derived");
  const plan = { projectId: "p", kind: "video", shotId: "b", protocol: "seedance-video",
    lockedInput: { seamContinuationOverride: true, aspectRatio: "16:9", nativeAudioEnabled: true,
      durationSec: 3, negativePrompt: "", firstFrameMediaPath: "assets/frame.png",
      firstFrameMediaSha256: createHash("sha256").update("derived").digest("hex"),
      seamSource: captureSeamSource(ws, { episodeId: "e", prevShotId: "a", nextShotId: "b", placement: "replace_next" }),
    } } as GenerationPlan;
  const check = () => detectGenerationPlanDrift(ws, plan);
  expect(check().reasons).toEqual([]);
  return { ws, prev, next, plan, check };
}

it.each(["换版", "裁点", "原片替换", "后镜替换", "插镜", "跨集", "表演动作", "撤销表演单", "审批过期", "旧计划", "换目标", "拒绝原片"])(
  "派生帧未变，%s 仍须重新准备", (change) => {
    const { ws, prev, next, plan, check } = fixture();
    switch (change) {
      case "换版":
        ws.takes.push({ ...ws.takes[0]!, id: "other" });
        prev.selectedVideoTakeId = "other";
        break;
      case "裁点": prev.trimOutSec = 2; break;
      case "原片替换": writeFileSync(join(ws.dirPath, "assets/a.mp4"), "new"); break;
      case "后镜替换": writeFileSync(join(ws.dirPath, "assets/b.mp4"), "new"); break;
      case "插镜": ws.shots.push({ ...prev, id: "middle", orderIndex: 1 }); next.orderIndex = 2; break;
      case "跨集": prev.episodeId = "other"; break;
      case "表演动作": next.performanceSheet!.beats[0]!.action = "低头"; break;
      case "撤销表演单": next.performanceSheet = null; break;
      case "审批过期": next.visualPrompt = "雨夜"; break;
      case "旧计划": delete plan.lockedInput.seamSource; break;
      case "换目标": plan.shotId = "a"; break;
      case "拒绝原片": ws.takes[0]!.rejected = true; break;
    }
    expect(check().reasons.join()).toContain("重新准备");
  },
);
