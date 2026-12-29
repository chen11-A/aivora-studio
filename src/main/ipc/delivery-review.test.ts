import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { reviewContext } from "../../shared/candidate-review-context";
import { deliverySelectionIssue } from "../../shared/delivery-selection";
import { evaluateEpisodeExportReadiness } from "../../shared/media-selection";
import { IPC_CHANNELS } from "../../shared/ipc-contract";
import { computeEpisodeExportSnapshotDigest, deriveEpisodeDeliveryEligibility } from "../../shared/studio-truth";
import { runEpisodeContentAndSubtitleQc } from "../media/content-qc";
import { exportStandardFinishingPack } from "../media/finishing-pack";
import { publishFinishingPack } from "../media/finishing-pack-publish";
import { exportJianyingDraftBundle } from "../media/jianying-exporter";
import { runOrResumeMultiEpisodeExport } from "../media/multi-episode-exporter";
import { verifyDeliveryStatus } from "../media/verify-delivery";
import { ProjectStore } from "../storage/project-store";
import { saveCandidateReview } from "../storage/save-candidate-review";
import { registerDeliveryIpcHandlers } from "./register-delivery-ipc";

const handlers = vi.hoisted(() => new Map<string, (input: unknown) => Promise<{ ok: boolean; message: string }>>());
vi.mock("./ipc-helpers", () => ({ createAuthorizedIpcRegistrar: () => handlers.set.bind(handlers) }));

let root: string, store: ProjectStore, projectId: string, episodeId: string, shotId: string, takeId: string;
const load = () => store.openProject(projectId);
const issue = (formal: boolean) => deliverySelectionIssue(load(), load().shots[0]!, formal);
function mark(id: string, failed: boolean) {
  const workspace = load();
  const take = workspace.takes.find(t => t.id === id)!;
  const ctx = reviewContext({ projectId, shot: workspace.shots[0]!, take });
  saveCandidateReview(store, { projectId, episodeId, shotId, takeId: id, mediaSha256: take.mediaSha256!,
    expectedRevision: take.candidateReview?.revision ?? 0, stamp: ctx.stamp,
    marks: ctx.beats.map(() => failed ? "fail" : "pass"), note: "核对抽信动作", screening: "" });
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "delivery-recheck-"));
  store = new ProjectStore(join(root, "work"));
  const ws = store.createProject({ name: "交付复审", aspectRatio: "9:16" });
  projectId = ws.project.id;
  episodeId = ws.shots[0]!.episodeId;
  shotId = ws.shots[0]!.id;
  const sourceFilePath = join(root, "clip.mp4");
  writeFileSync(sourceFilePath, "candidate bytes");
  const selected = store.importShotTakeFromPath({ projectId, shotId, kind: "video", durationSec: 4, sourceFilePath });
  takeId = selected.shots[0]!.selectedVideoTakeId!;
  registerDeliveryIpcHandlers({ projects: store, allowedRevealPaths: new Set(), assertAuthorized: () => undefined });
});
afterEach(() => {
  store.closeAll();
  rmSync(root, { recursive: true, force: true });
});

it("allows comparison but blocks signatures, release, previous receipts and both handoffs after a failed review", async () => {
  const previous = computeEpisodeExportSnapshotDigest(load(), episodeId);
  mark(takeId, true);
  store.closeAll();
  const workspace = load();
  const digest = computeEpisodeExportSnapshotDigest(workspace, episodeId);
  expect(digest).not.toBe(previous);
  expect(workspace.shots[0]!.selectedVideoTakeId).toBe(takeId);
  expect(issue(false)).toBeNull();
  expect(issue(true)).toContain("返修");
  expect(evaluateEpisodeExportReadiness(workspace, episodeId)).toMatchObject({ canExport: true, canFormalExport: false });
  expect(deriveEpisodeDeliveryEligibility({ workspace, episodeId })).toMatchObject({
    canPreviewExport: true, canFormalDeliver: false, formallyDelivered: false,
  });
  const report = runEpisodeContentAndSubtitleQc({ workspace, episodeId });
  expect(report.issues.some(i => i.category === "failed_video_review")).toBe(true);
  expect(verifyDeliveryStatus(store, workspace, report, new Set())).toMatchObject({ formal: false, delivered: false });
  const sign = handlers.get(IPC_CHANNELS.DELIVERY_SIGN_OFF_EPISODE)!;
  expect(await sign({ projectId, episodeId, expectedSnapshotDigest: digest, heardShotIds: [] }))
    .toMatchObject({ ok: false, message: expect.stringContaining("返修") });
  const batch = handlers.get(IPC_CHANNELS.DELIVERY_RUN_MULTI_EPISODE)!;
  expect(await batch({ projectId, episodeIds: [episodeId], mergeAll: false, exportMode: "formal" }))
    .toMatchObject({ ok: false, message: expect.stringContaining("返修") });
  const targetDir = join(root, "delivery");
  expect(() => exportJianyingDraftBundle({ workspace, episodeId, outputDir: targetDir })).toThrow("返修");
  await expect(exportStandardFinishingPack({ workspace, projects: store, projectDir: workspace.dirPath, episodeId, targetDir }))
    .rejects.toThrow("返修");
  expect(existsSync(targetDir)).toBe(false);
  mark(takeId, false);
  expect(issue(true)).toBeNull();
});

it("does not publish staged clips if the selected version fails while rendering", async () => {
  const workspace = load(), targetDir = join(root, "pack");
  await expect(publishFinishingPack({ workspace, projectDir: workspace.dirPath, episodeId, targetDir }, store,
    async stage => {
      writeFileSync(join(stage, "clip.mp4"), "staged");
      mark(takeId, true);
      return { ok: true } as import("../media/finishing-pack").FinishingPackResult;
    })).rejects.toThrow("返修");
  expect(existsSync(targetDir)).toBe(false);
});

it("keeps a failed alternate out of the active decision, and rejects stale formal retries", async () => {
  const sourceFilePath = join(root, "other.mp4");
  writeFileSync(sourceFilePath, "alternate");
  const ws = store.importShotTakeFromPath({ projectId, shotId, kind: "video", durationSec: 4,
    sourceFilePath, preserveExistingSelection: true });
  const alt = ws.takes.find(t => t.kind === "video" && t.id !== takeId)!;
  mark(alt.id, true);
  expect(issue(true)).toBeNull();
  const exporter = vi.fn(async () => ({ ok: false, message: "暂停" }));
  const opts = { projects: store, projectId, episodeIds: [episodeId], outputDir: join(root, "batch"),
    exportMode: "formal" as const, exporter };
  const first = await runOrResumeMultiEpisodeExport(opts);
  expect(exporter).toHaveBeenCalledOnce();
  mark(takeId, true);
  const retry = await runOrResumeMultiEpisodeExport({ ...opts, queueId: first.queue.queueId });
  expect(retry.queue.items[0]?.errorMessage).toContain("返修");
  expect(retry.skippedVerifiedCount).toBe(0);
  expect(exporter).toHaveBeenCalledOnce();
});
