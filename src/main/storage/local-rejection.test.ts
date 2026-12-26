import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { previewTimelineSnapshotKey } from "../../shared/preview-timeline";
import { updateTakeMetaInProject } from "../media/external-return-inbox";
import { runFeedbackCommand } from "../skills/feedback-candidate";
import { ProjectStore } from "./project-store";
import { linkedShotFeedbackContext, listShotFeedbackBundle, saveShotFeedback } from "./shot-feedback";

let root: string, projects: ProjectStore, projectId: string, shotId: string, episodeId: string;
let currentId: string, takeId: string;
const workspace = () => projects.openProject(projectId);
const scope = () => ({ shotId, episodeId, expectedTimeline: previewTimelineSnapshotKey(workspace(), episodeId) });
const decide = (rejected: boolean, decision = scope()) => updateTakeMetaInProject(projects, {
  projectId, takeId, decision, rejected,
});

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "local-rejection-"));
  projects = new ProjectStore(join(root, "projects"));
  const ws = projects.createProject({ name: "双版本", aspectRatio: "9:16" });
  projectId = ws.project.id;
  shotId = ws.shots[0]!.id;
  episodeId = ws.shots[0]!.episodeId;
  for (const file of ["A.mp4", "B.mp4"]) {
    const sourceFilePath = join(root, file);
    writeFileSync(sourceFilePath, file);
    projects.importShotTakeFromPath({ projectId, shotId, sourceFilePath, durationSec: 4, kind: "video",
      preserveExistingSelection: file === "B.mp4" });
  }
  currentId = workspace().shots[0]!.selectedVideoTakeId!;
  takeId = workspace().takes.find(t => t.kind === "video" && t.id !== currentId)!.id;
});
afterEach(() => {
  projects.closeAll();
  rmSync(root, { recursive: true, force: true });
});

it("restores only the local rejection after reopen and never selects the candidate", () => {
  const before = scope();
  expect(decide(true, { ...before, episodeId: "wrong" }).ok).toBe(false);
  expect(decide(true).ok).toBe(true);
  expect(decide(false, before).ok).toBe(false);
  expect(updateTakeMetaInProject(projects, { projectId, takeId, favorite: true }).ok).toBe(true);
  projects.closeAll();
  projects = new ProjectStore(join(root, "projects"));
  expect(workspace().takes.find(t => t.id === takeId)?.rejected).toBe(true);
  expect(() => projects.updateShot({ projectId, shotId, selectedVideoTakeId: takeId })).toThrow();
  expect(decide(false).ok).toBe(true);
  expect(workspace().takes.find(t => t.id === takeId)).toMatchObject({ favorite: true, rejected: false });
  expect(workspace().shots[0]!.selectedVideoTakeId).toBe(currentId);
});

it("protects an adopted version and never revives a later discard from another entry", () => {
  expect(updateTakeMetaInProject(projects, { projectId, takeId: currentId, rejected: true, decision: scope() }).ok).toBe(false);
  expect(decide(true).ok).toBe(true);
  projects.withProjectDb(projectId, db => db.run("UPDATE takes SET rejected=1 WHERE id=?", takeId));
  expect(decide(false).ok).toBe(false);
  expect(workspace().takes.find(t => t.id === takeId)?.rejected).toBe(true);
});

it("refuses an obsolete comparison before preparing media and never grants adoption through a direct preview", async () => {
  const input = { projectId, shotId, episodeId, turnId: "", operation: "preview_candidate" as const, candidateId: takeId,
    expectedTimeline: scope().expectedTimeline };
  expect((await runFeedbackCommand(projects, { ...input, previewToken: "forged" })).ok).toBe(false);
  projects.updateShot({ projectId, shotId, title: "revision" });
  expect((await runFeedbackCommand(projects, input)).ok).toBe(false);
  expect(workspace().shots[0]!.selectedVideoTakeId).toBe(currentId);
});

it("keeps the timecodes of an unmarked frame and refuses to carry its text to a changed version", async () => {
  const note = await saveShotFeedback(projects, {
    projectId, shotId, expectedEpisodeDigest: scope().expectedTimeline,
    text: "夹住后平移", episodeTimeSec: 1.7, sourceTimeSec: 1.7, expectedTakeId: currentId,
  });
  const input = { feedbackId: note.id, question: note.text };
  const bound = listShotFeedbackBundle(projects, projectId, shotId).items[0]!;
  expect(bound.takeId).toBe(currentId);
  const text = linkedShotFeedbackContext(projects, workspace(), shotId, input);
  expect(JSON.parse(text).feedbackTimecode).toEqual({ episodeTimeSec: 1.7, sourceTimeSec: 1.7 });
  expect(() => linkedShotFeedbackContext(projects, workspace(), shotId, { ...input, candidateTakeId: takeId })).toThrow();
  projects.updateShot({ projectId, shotId, title: "new timeline" });
  expect(() => linkedShotFeedbackContext(projects, workspace(), shotId, input)).toThrow();
});
