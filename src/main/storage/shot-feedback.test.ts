import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { resolvePreviewVisualTake } from "../../shared/media-selection";
import { previewTimelineSnapshotKey } from "../../shared/preview-timeline";
import { ProjectStore } from "./project-store";
import {
  acknowledgeFeedbackAttemptNoCharge,
  beginFeedbackAttempt,
  finishFeedbackAttempt,
  listFeedbackAttempts,
  listShotFeedback,
  listShotFeedbackAiTurns,
  listShotFeedbackBundle,
  markFeedbackAttemptDispatched,
  saveShotFeedback,
  saveShotFeedbackAiTurn,
} from "./shot-feedback";

it("persists feedback, AI turns, and attempt state through reopen and isolated archive restore", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "aivora-feedback-"));
  const store = new ProjectStore(path.join(root, "projects"));
  try {
    const ws = store.createProject({ name: "letter", aspectRatio: "9:16" });
    const first = ws.shots[0]!;
    const next = store.createShot({
      projectId: ws.project.id,
      episodeId: first.episodeId,
      sceneId: first.sceneId,
    });
    const current = store.openProject(ws.project.id);
    const digest = previewTimelineSnapshotKey(current, first.episodeId);
    const selectedTakeId =
      resolvePreviewVisualTake(
        current.shots.find((shot) => shot.id === first.id)!,
        current.takes,
      )?.id ?? null;

    const item = await saveShotFeedback(store, {
      expectedEpisodeDigest: digest,
      expectedTakeId: selectedTakeId,
      projectId: ws.project.id,
      shotId: first.id,
      text: "信从哪里来？",
      episodeTimeSec: 18.4,
      sourceTimeSec: 2,
    });
    expect(item).toMatchObject({
      text: "信从哪里来？",
      nextShotId: next.id,
      takeId: selectedTakeId,
      episodeTimeSec: 18.4,
      sourceTimeSec: 2,
    });
    expect(item.episodeDigest).toBeTruthy();

    // Test AI attempts lifecycle + duplicate block
    const attemptId = beginFeedbackAttempt(store, ws.project.id, first.id, {
      feedback: item.text,
      route: "local",
    });
    markFeedbackAttemptDispatched(store, ws.project.id, attemptId);
    expect(() =>
      beginFeedbackAttempt(store, ws.project.id, first.id, {
        feedback: item.text,
        route: "local",
      }),
    ).toThrow(/正在处理/);
    finishFeedbackAttempt(store, ws.project.id, attemptId, null);
    acknowledgeFeedbackAttemptNoCharge(store, {
      projectId: ws.project.id,
      shotId: first.id,
      attemptId,
    });
    expect(listFeedbackAttempts(store, ws.project.id, first.id)[0]!.status).toBe(
      "user_declared_no_charge",
    );

    const turn = saveShotFeedbackAiTurn(store, {
      projectId: ws.project.id,
      shotId: first.id,
      parentId: null,
      feedbackId: item.id,
      question: item.text,
      approvedContext: "{}",
      approvedConnection: "{}",
      approvedRoute: { source: "provider", sourceId: "p1", modelId: "m1" },
      proposal: null,
      answer: "可增加信封特写镜头",
      rawResponse: "可增加信封特写镜头",
      ledgerId: null,
      costStatus: "unknown",
    });
    expect(listShotFeedbackAiTurns(store, ws.project.id, first.id)).toHaveLength(1);
    const bundle = listShotFeedbackBundle(store, ws.project.id, first.id);
    expect(bundle.items[0]!.note).toBe("信从哪里来？");
    expect(bundle.aiTurns[0]!.id).toBe(turn.id);

    store.updateShot({ projectId: ws.project.id, shotId: first.id, title: "changed" });
    await expect(
      saveShotFeedback(store, {
        expectedEpisodeDigest: digest,
        expectedTakeId: selectedTakeId,
        projectId: ws.project.id,
        shotId: first.id,
        text: "stale",
        episodeTimeSec: 18.4,
        sourceTimeSec: 2,
      }),
    ).rejects.toThrow("版本已变化");

    store.closeAll();
    expect(listShotFeedback(store, ws.project.id, first.id)).toEqual([item]);
    const archive = path.join(root, "project.zip");
    await store.exportArchiveToPath(ws.project.id, archive);
    const restored = await store.importArchiveFromPath(archive);
    expect(listShotFeedback(store, restored.project.id, first.id)).toEqual([
      { ...item, projectId: restored.project.id },
    ]);
  } finally {
    store.closeAll();
    rmSync(root, { recursive: true, force: true });
  }
});
