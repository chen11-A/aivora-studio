import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { computePerformanceSheetDependencyDigest } from "../../shared/performance-sheet";
import { ShotPerformanceSheetSchema } from "../../shared/types/performance-sheet";
import { GlobalConfigStore } from "../storage/global-store";
import { ProjectStore } from "../storage/project-store";
import { analyzeSeamContinuationTask, exportSeamContinuationFlowPack } from "./seam-continuation-pack";
import * as reference from "./seam-reference-media";

function fixture(side = "next") {
  const root = mkdtempSync(join(tmpdir(), "seam-sheet-"));
  const projects = new ProjectStore(join(root, "ws"));
  const globalConfig = new GlobalConfigStore(join(root, "cfg"), {
    isAvailable: () => false, encryptToBase64: () => "", decryptFromBase64: () => "",
  });
  onTestFinished(() => {
    vi.restoreAllMocks();
    projects.closeAll();
    globalConfig.close();
    rmSync(root, { recursive: true, force: true });
  });
  const created = projects.createProject({ name: "钥匙", aspectRatio: "16:9" });
  const projectId = created.project.id;
  const prev = created.shots[0]!;
  const episodeId = prev.episodeId;
  const next = projects.createShot({ projectId, episodeId, sceneId: prev.sceneId });
  const asset = projects.createAsset({ projectId, kind: "prop", name: "钥匙" });
  const png = join(root, "ref.png");
  writeFileSync(png, Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64"));
  projects.importAssetImageFromPath({ projectId, assetId: asset.id, sourceFilePath: png });
  projects.toggleAssetLock(projectId, asset.id);
  projects.updateShot({ projectId, shotId: next.id, visualPrompt: "手握钥匙", propAssetIds: [asset.id] });
  const shotId = side === "next" ? next.id : prev.id;
  const ws = projects.openProject(projectId);
  const shot = ws.shots.find((s) => s.id === shotId)!;
  const performanceSheet = ShotPerformanceSheetSchema.parse({
    dependencyDigest: computePerformanceSheetDependencyDigest(ws, shot),
    beats: [{ order: 1, action: "转动钥匙" }],
    allowedChanges: [{ kind: "prop_transfer", summary: "转动钥匙" }],
  });
  projects.updateShot({ projectId, shotId, performanceSheet });
  const input = { projectId, episodeId, prevShotId: prev.id, nextShotId: next.id,
    strategy: "new_angle", placement: "replace_next", handoffTarget: "flow_ingredients",
    targetDir: join(root, "packs") } as const;
  const invalidate = () => projects.updateShot({ projectId, shotId, visualPrompt: "静止不动" });
  return { deps: { projects, globalConfig }, input, invalidate };
}

it("有效表演单的动作能进入实际导出提示词", async () => {
  const { deps, input } = fixture();
  expect((await analyzeSeamContinuationTask(deps, input)).defaultActionBeat).toBe("转动钥匙");
  const result = await exportSeamContinuationFlowPack(deps, input);
  expect(result.ok, result.message).toBe(true);
  expect(readFileSync(result.promptFilePath!, "utf8")).toContain("转动钥匙");
});

it.each(["prev", "next"])("%s 待复核时停止分析，手填或允许冲突均不能导出", async (side) => {
  const { deps, input, invalidate } = fixture(side);
  invalidate();
  await expect(analyzeSeamContinuationTask(deps, input)).rejects.toThrow(/表演单待复核/);
  await expect(exportSeamContinuationFlowPack(deps, {
    ...input, promptOverride: "转动钥匙", allowContradictionOverride: true,
  })).resolves.toMatchObject({ ok: false, message: expect.stringContaining("表演单待复核") });
  expect(existsSync(input.targetDir)).toBe(false);
});

it("异步取材期间表演单过期，不落盘旧动作", async () => {
  const { deps, input, invalidate } = fixture();
  const extract = reference.extractSeamReferenceMedia;
  vi.spyOn(reference, "extractSeamReferenceMedia").mockImplementationOnce(async (params) => {
    const media = await extract(params);
    invalidate();
    return media;
  });
  await expect(exportSeamContinuationFlowPack(deps, input)).resolves.toMatchObject({
    ok: false, message: expect.stringContaining("表演单待复核"),
  });
  expect(existsSync(input.targetDir)).toBe(false);
});
