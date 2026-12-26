import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { autoInferShotBlocking, computeSpatialBlockingDigest } from "../../shared/spatial-auto-blocking";
import { COMPOSITION_TRIAL_LABEL } from "../../shared/types/spatial-stage";
import { spatialBakeContextDigest } from "../providers/spatial-reference-guard";
import { ProjectStore } from "./project-store";

it("keeps spatial provenance after renaming and refuses stale or replaced composition trials", () => {
  const root = mkdtempSync(join(tmpdir(), "bake-origin-"));
  const projects = new ProjectStore(join(root, "ws"));
  try {
    const ws = projects.createProject({ name: "构图", aspectRatio: "16:9" });
    const shot = ws.shots[0]!;
    const ids = { projectId: ws.project.id, shotId: shot.id, kind: "image" as const };
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/rrsAAAAASUVORK5CYII=", "base64");
    const guide = "assets/guide.png";
    const source = join(ws.dirPath, guide);
    const renamed = join(root, "换名.png");
    writeFileSync(source, png);
    writeFileSync(renamed, png);
    projects.importShotTakeFromPath({ ...ids, sourceFilePath: source, providerInfoLabel: COMPOSITION_TRIAL_LABEL,
      preserveExistingSelection: true });
    const trial = projects.openProject(ids.projectId).takes.find(t => t.providerInfo === COMPOSITION_TRIAL_LABEL)!;
    const choose = (takeId: string) => projects.selectTake({ ...ids, takeId });
    expect(() => choose(trial.id)).toThrow(/解绑/);
    expect(() => projects.importShotTakeFromPath({ ...ids, sourceFilePath: renamed })).toThrow(/构图试验/);
    projects.importShotTakeFromPath({ ...ids, sourceFilePath: renamed, preserveExistingSelection: true });
    projects.closeAll();
    const current = projects.openProject(ids.projectId);
    const copy = current.takes.find(t => t.providerInfo.includes("同内容导入"))!;
    expect(copy.mediaSha256).toBe(trial.mediaSha256);
    expect(() => choose(copy.id)).toThrow(/解绑/);
    const base = { ...autoInferShotBlocking({ workspace: current, shot }), renderPass: "backdrop_composite" as const,
      bakedFirstFramePath: guide, compositionTrialSha256: trial.mediaSha256 };
    const spatialBlocking = { ...base, bakedDigest: computeSpatialBlockingDigest(base),
      bakedContextDigest: spatialBakeContextDigest(current, shot, base) };
    projects.updateShot({ projectId: ids.projectId, shotId: ids.shotId, spatialBlocking });
    expect(() => choose(copy.id)).toThrow(/构图试验/);
    expect(choose(trial.id).shots[0]!.selectedImageTakeId).toBe(trial.id);
    writeFileSync(join(ws.dirPath, trial.mediaPath), "changed");
    expect(() => choose(trial.id)).toThrow(/变化|匹配/);
  } finally {
    projects.closeAll();
    rmSync(root, { recursive: true, force: true });
  }
});
