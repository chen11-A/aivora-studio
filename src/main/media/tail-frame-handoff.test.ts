import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { reviewContext } from "../../shared/candidate-review-context";
import { computeEpisodeExportSnapshotDigest } from "../../shared/studio-truth";
import { ProjectStore } from "../storage/project-store";
import { saveCandidateReview } from "../storage/save-candidate-review";
import { saveContentAddressedBytes } from "../storage/cas-file";
import { recordEpisodeReviewSignOff } from "./delivery-journal";
import { extractVideoLastFrame } from "./frame-extractor";
import { extractPreviousShotTailFrame } from "./tail-frame-handoff";

vi.mock("./frame-extractor", () => ({ extractVideoLastFrame: vi.fn() }));

let projects: ProjectStore, root: string, projectId: string, shotId: string, previousId: string;
let intervene: (() => void) | undefined;
const workspace = () => projects.openProject(projectId);
const previous = () => workspace().shots.find(s => s.id === previousId)!;
const video = () => workspace().takes.find(t => t.id === previous().selectedVideoTakeId)!;
const handoff = () => extractPreviousShotTailFrame({ projects, projectId, shotId });
const state = () => {
  const ws = workspace(), target = ws.shots.find(s => s.id === shotId)!;
  return [target.selectedImageTakeId, target.seamState, ws.takes.filter(t => t.shotId === shotId)];
};
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "handoff-safety-"));
  projects = new ProjectStore(join(root, "workspace"));
  const created = projects.createProject({ name: "交接", aspectRatio: "9:16" });
  projectId = created.project.id;
  previousId = created.shots[0]!.id;
  const { episodeId, sceneId } = previous();
  shotId = projects.createShot({ projectId, episodeId, sceneId }).id;
  const path = join(root, "original.mp4");
  writeFileSync(path, "original");
  projects.importShotTakeFromPath({ projectId, shotId: previousId, sourceFilePath: path, kind: "video" });
  projects.addSyntheticTake({ projectId, shotId, kind: "image", label: "历史首图" });
  intervene = undefined;
  vi.mocked(extractVideoLastFrame).mockReset().mockImplementation(async ({ projectDir, videoAbsPath }) => {
    intervene?.();
    expect(readFileSync(videoAbsPath, "utf8")).toBe("original");
    mkdirSync(join(projectDir, "assets"), { recursive: true });
    return saveContentAddressedBytes(projectDir, Buffer.from("frame"), ".png", "tail_");
  });
});
afterEach(() => {
  projects.closeAll();
  rmSync(root, { recursive: true, force: true });
});

function failReview() {
  const shot = previous(), take = video();
  const { stamp, beats } = reviewContext({ projectId, shot, take });
  saveCandidateReview(projects, { projectId, episodeId: shot.episodeId, shotId: shot.id,
    takeId: take.id, mediaSha256: take.mediaSha256!, expectedRevision: 0, stamp,
    marks: beats.map(() => "fail" as const), note: "夹持失败", screening: "" });
}
const changes = {
  lock: () => projects.updateShot({ projectId, shotId, locked: true }),
  freeze: () => {
    const id = previous().episodeId;
    const digest = computeEpisodeExportSnapshotDigest(workspace(), id);
    projects.withProjectDb(projectId, db => recordEpisodeReviewSignOff(db, id, digest));
  },
  failed: failReview,
  replaced: () => writeFileSync(join(workspace().dirPath, video().mediaPath), "replaced"),
};
it.each(Object.entries(changes))("blocks %s before decoding", async (_, change) => {
  change();
  const before = state();
  expect((await handoff()).ok).toBe(false);
  expect(extractVideoLastFrame).not.toHaveBeenCalled();
  expect(state()).toEqual(before);
});
it.each(Object.entries({ ...changes, trim: () => projects.updateShot({
  projectId, shotId: previousId, trimInSec: .1, trimOutSec: 2.5,
}) }))("rechecks %s in the final transaction", async (_, change) => {
  const before = state();
  intervene = change;
  expect((await handoff()).ok).toBe(false);
  expect(extractVideoLastFrame).toHaveBeenCalledOnce();
  expect(state()).toEqual(before);
});
it("retains the previous image and records the digest of the unchanged upstream choice", async () => {
  const before = workspace().takes.filter(t => t.shotId === shotId);
  const source = video();
  const result = await handoff();
  expect(result.ok, result.message).toBe(true);
  const ws = workspace(), next = ws.shots.find(s => s.id === shotId)!;
  expect(ws.takes.find(t => t.id === before[0]!.id)?.isSelected).toBe(false);
  expect(next.seamState?.upstreamSeam).toMatchObject({ sourceTakeSha256: source.mediaSha256,
    sourceTakeId: source.id, targetFrameTakeId: next.selectedImageTakeId });
  expect(video()).toEqual(source);
});
