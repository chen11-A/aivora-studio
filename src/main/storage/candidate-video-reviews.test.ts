import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { reviewContext } from "../../shared/candidate-review-context";
import { takeSelectionSnapshot } from "../../shared/take-selection-history";
import type { SaveCandidateReview } from "../../shared/types/candidate-video-review";
import { ProjectStore } from "./project-store";
import { saveCandidateReview } from "./save-candidate-review";
import { restoreVideoSelectionSnapshot } from "./take-selection-history";

let root: string, store: ProjectStore, projectId: string, shotId: string, takeId: string;
const workspace = () => store.openProject(projectId);
const shot = () => workspace().shots.find(s => s.id === shotId)!;
const take = () => workspace().takes.find(t => t.id === takeId)!;
const adopt = () => store.selectTake({ projectId, shotId, takeId, kind: "video" });
const importVideo = (id: string, selected: boolean) => store.importShotTakeFromPath({
  projectId, shotId: id, kind: "video", durationSec: 4,
  sourceFilePath: join(root, "clip.mp4"), preserveExistingSelection: !selected,
});
function review(fail: boolean): SaveCandidateReview {
  const s = shot(), t = take();
  return { projectId, shotId, takeId, episodeId: s.episodeId, mediaSha256: t.mediaSha256!,
    stamp: reviewContext({ projectId, shot: s, take: t }).stamp, marks: [fail ? "fail" : "pass"],
    note: fail ? "纸角抬起" : "", screening: "", expectedRevision: t.candidateReview?.revision ?? 0 };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "candidate-review-"));
  store = new ProjectStore(join(root, "work"));
  const ws = store.createProject({ name: "候选审片", aspectRatio: "9:16" });
  projectId = ws.project.id;
  shotId = ws.shots[0]!.id;
  writeFileSync(join(root, "clip.mp4"), "fixed candidate bytes");
  takeId = importVideo(shotId, false).takes.find(t => t.kind === "video")!.id;
});
afterEach(() => {
  store.closeAll();
  rmSync(root, { recursive: true, force: true });
});

it("keeps timecoded observations on the reviewed version and does not turn unknowns into passes", () => {
  const entry = { at: 0, dimension: "声音", voice: "画外音", finding: "未知", detail: "未见说话人" } as const;
  expect(() => saveCandidateReview(store, { ...review(false), observations: [entry] })).toThrow(/待核/);
  expect(() => saveCandidateReview(store, { ...review(true), observations: [{...entry, at: 99}] })).toThrow(/区间/);
  saveCandidateReview(store, { ...review(true), observations: [entry] });
  store.closeAll();
  expect(take().candidateReview?.verdict?.observations).toEqual([entry]);
  expect(() => adopt()).toThrow();
});

it("persists failures across reopen, edits and all selection writes until explicit review", () => {
  const stale = review(false);
  saveCandidateReview(store, review(true));
  store.closeAll();
  store = new ProjectStore(join(root, "work"));
  expect(take().candidateReview?.verdict?.note).toBe("纸角抬起");
  expect(() => saveCandidateReview(store, stale)).toThrow("更新的意见");
  const next = review(false);
  store.updateShot({ projectId, shotId, visualPrompt: "新的动作" });
  expect(() => saveCandidateReview(store, next)).toThrow("节拍");
  expect(adopt).toThrow("返修");
  expect(() => store.updateShot({ projectId, shotId, selectedVideoTakeId: takeId })).toThrow("返修");
  const expected = takeSelectionSnapshot(shot());
  expect(() => restoreVideoSelectionSnapshot(store, {
    projectId, shotId, expected, target: { ...expected, selectedVideoTakeId: takeId },
  })).toThrow("返修");
  expect(() => store.withProjectDb(projectId, db =>
    db.run("UPDATE shots SET selected_video_take_id=? WHERE id=?", takeId, shotId))).toThrow("返修");
  expect(shot().selectedVideoTakeId).toBeNull();
  expect(take().isSelected).toBe(false);
  saveCandidateReview(store, review(false));
  adopt();
  saveCandidateReview(store, review(true));
  store.updateShot({ projectId, shotId, title: "修改标题" });
  expect(shot().selectedVideoTakeId).toBe(takeId);
  store.updateShot({ projectId, shotId, selectedVideoTakeId: null });
  expect(adopt).toThrow("返修");
});

it("does not allow reimport to bypass failure and scopes the decision to the original shot", () => {
  saveCandidateReview(store, review(true));
  expect(() => importVideo(shotId, true)).toThrow("返修");
  const duplicate = importVideo(shotId, false).takes.find(t => t.kind === "video" && t.id !== takeId)!;
  expect(duplicate.candidateReview?.blocked).toBe(true);
  expect(duplicate.candidateReview?.verdict).toBeUndefined();
  const second = store.createShot({ projectId, episodeId: shot().episodeId, sceneId: shot().sceneId });
  expect(importVideo(second.id, true).shots.find(s => s.id === second.id)?.selectedVideoTakeId).toBeTruthy();
  expect(adopt).toThrow("返修");
});

it("does not bless old local passes or stale bytes, and refuses incomplete or misbound reviews", () => {
  const prior = review(false), legacyFailedAt = new Date().toISOString();
  const stamp = JSON.stringify((JSON.parse(prior.stamp) as unknown[]).slice(0, 7));
  expect(() => saveCandidateReview(store, { ...prior, stamp, legacyFailedAt })).toThrow("失败依据");
  expect(() => saveCandidateReview(store, { ...review(true), note: " " })).toThrow("意见");
  expect(() => saveCandidateReview(store, { ...prior, episodeId: "other" })).toThrow("候选视频");
  expect(() => saveCandidateReview(store, { ...prior, marks: ["pass", "pass"] })).toThrow("节拍");
  saveCandidateReview(store, { ...review(true), stamp, legacyFailedAt });
  expect(adopt).toThrow("返修");
  saveCandidateReview(store, review(false));
  writeFileSync(join(workspace().dirPath, take().mediaPath), "replaced");
  expect(() => saveCandidateReview(store, review(false))).toThrow("视频内容");
  expect(adopt).toThrow("视频内容");
});

it.each([true, false])("archive restore carries the review but no approval (failed=%s)", async failed => {
  saveCandidateReview(store, review(failed));
  const archive = join(root, "copy.zip");
  await store.exportArchiveToPath(projectId, archive);
  const restored = await store.importArchiveFromPath(archive);
  expect(restored.project.id).not.toBe(projectId);
  expect(restored.takes.find(t => t.id === takeId)?.candidateReview?.verdict?.marks).toEqual([failed ? "fail" : "pass"]);
  expect(() => store.selectTake({ projectId: restored.project.id, shotId, takeId, kind: "video" })).toThrow("返修");
  expect(take().candidateReview?.blocked).toBe(failed);
});
