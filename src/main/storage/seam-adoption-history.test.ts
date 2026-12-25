import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { recordSuccessfulTakeInDb } from "../jobs/job-persistence";
import { sha256FileSyncChunked } from "./cas-file";
import { ProjectStore } from "./project-store";
import {
  recordSeamAdoption,
  snapshotSeamEpisode,
  undoSeamAdoption,
} from "./seam-adoption-history";

it("records and undoes an unchanged seam adoption while blocking undo after subsequent edits", () => {
  const root = mkdtempSync(path.join(tmpdir(), "aivora-seam-history-"));
  const store = new ProjectStore(path.join(root, "projects"));
  try {
    const ws0 = store.createProject({ name: "接缝撤销记录", aspectRatio: "16:9" });
    const projectId = ws0.project.id;
    const episodeId = ws0.episodes[0]!.id;
    const prev = ws0.shots[0]!;
    const next = store.createShot({ projectId, episodeId, sceneId: prev.sceneId });
    store.updateShot({ projectId, shotId: next.id, durationSec: 2, trimInSec: 0, trimOutSec: 2 });
    const projDir = store.resolveProjectDir(projectId)!;
    mkdirSync(path.join(projDir, "assets"), { recursive: true });
    writeFileSync(path.join(projDir, "assets", "a.mp4"), Buffer.from("a"));
    writeFileSync(path.join(projDir, "assets", "b.mp4"), Buffer.from("b"));

    const takeA = recordSuccessfulTakeInDb(store, {
      projectId,
      shotId: next.id,
      kind: "video",
      media: {
        mediaPath: "assets/a.mp4",
        mediaSha256: sha256FileSyncChunked(path.join(projDir, "assets", "a.mp4")),
      },
      promptSnapshot: "a",
      providerInfo: "Seedance",
      durationSec: 2,
    });
    const takeB = recordSuccessfulTakeInDb(store, {
      projectId,
      shotId: next.id,
      kind: "video",
      media: {
        mediaPath: "assets/b.mp4",
        mediaSha256: sha256FileSyncChunked(path.join(projDir, "assets", "b.mp4")),
      },
      promptSnapshot: "b",
      providerInfo: "Seedance",
      durationSec: 2,
    });
    store.selectTake({ projectId, shotId: next.id, takeId: takeA.takeId, kind: "video" });

    const before = snapshotSeamEpisode(store, projectId, episodeId);
    store.selectTake({ projectId, shotId: next.id, takeId: takeB.takeId, kind: "video" });
    recordSeamAdoption(store, { projectId, episodeId, candidateId: "cand_1", before });

    expect(store.openProject(projectId).shots.find((s) => s.id === next.id)!.selectedVideoTakeId).toBe(
      takeB.takeId,
    );

    const undone = undoSeamAdoption(store, { projectId, episodeId, candidateId: "cand_1" });
    expect(undone.ok).toBe(true);
    expect(
      undone.workspace.shots.find((s) => s.id === next.id)!.selectedVideoTakeId,
    ).toBe(takeA.takeId);

    // Re-adopt and make subsequent edit -> undo MUST block
    const before2 = snapshotSeamEpisode(store, projectId, episodeId);
    store.selectTake({ projectId, shotId: next.id, takeId: takeB.takeId, kind: "video" });
    recordSeamAdoption(store, { projectId, episodeId, candidateId: "cand_2", before: before2 });
    store.updateShot({ projectId, shotId: prev.id, title: "后续新工作" });
    expect(() =>
      undoSeamAdoption(store, { projectId, episodeId, candidateId: "cand_2" }),
    ).toThrow(/新工作/);
  } finally {
    store.closeAll();
    rmSync(root, { recursive: true, force: true });
  }
});
