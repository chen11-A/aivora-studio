import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { SeamContinuationCandidateSchema } from "../../shared/types/seam-continuation";
import { upsertSeamCandidateOnNextShot } from "../media/seam-continuation-analysis";
import { rejectSeamCandidate } from "../media/seam-continuation-service";
import { sha256FileSyncChunked } from "./cas-file";
import { ProjectStore } from "./project-store";

it("rejects only verified returns, preserves selected duplicates in other episodes and rolls back on write failure", () => {
  const root = mkdtempSync(path.join(tmpdir(), "seam-reject-"));
  const projects = new ProjectStore(path.join(root, "projects"));
  try {
    const ws = projects.createProject({ name: "退回候选", aspectRatio: "16:9" });
    const projectId = ws.project.id, episodeId = ws.episodes[0]!.id, prev = ws.shots[0]!;
    const next = projects.createShot({ projectId, episodeId, sceneId: prev.sceneId });
    const other = projects.createEpisode(projectId);
    const sceneId = projects.openProject(projectId).scenes.find(s => s.episodeId === other.id)!.id;
    const otherShot = projects.createShot({ projectId, episodeId: other.id, sceneId });
    const mediaPath = "assets/candidate.mp4", file = path.join(ws.dirPath, mediaPath);
    writeFileSync(file, "original");
    const mediaSha256 = sha256FileSyncChunked(file);
    const now = new Date().toISOString();
    const cand = SeamContinuationCandidateSchema.parse({
      id: "candidate", prevShotId: prev.id, nextShotId: next.id, strategy: "new_angle", placement: "replace_next",
      handoffTarget: "flow_frames", status: "returned_candidate", mediaPath, mediaSha256, candidateTakeId: "a",
      createdAt: now, updatedAt: now,
    });
    projects.withProjectDb(projectId, db => {
      for (const [id, shotId] of [["a", next.id], ["b", otherShot.id]] as const) {
        db.run("INSERT INTO takes(id, shot_id, kind, version_number, media_path, media_sha256, created_at) VALUES(?,?,'video',1,?,?,?)",
          id, shotId, mediaPath, mediaSha256, now);
      }
      db.run("UPDATE shots SET selected_video_take_id='b' WHERE id=?", otherShot.id);
    });
    const input = { projectId, episodeId, nextShotId: next.id, candidateId: cand.id };
    const reject = () => rejectSeamCandidate({ projects }, input);
    const read = () => projects.openProject(projectId);
    upsertSeamCandidateOnNextShot(projects, projectId, next.id, { ...cand, status: "adopted" });
    expect(reject().message).toContain("先撤销");
    upsertSeamCandidateOnNextShot(projects, projectId, next.id, cand);
    expect(rejectSeamCandidate({ projects }, { ...input, episodeId: other.id }).ok).toBe(false);
    expect(reject().message).toContain("正在使用");
    expect(read().takes.some(t => t.rejected)).toBe(false);
    expect(read().shots.find(s => s.id === otherShot.id)?.selectedVideoTakeId).toBe("b");
    projects.withProjectDb(projectId, db => {
      db.run("UPDATE shots SET selected_video_take_id=NULL WHERE id=?", otherShot.id);
      db.exec("CREATE TRIGGER fail_reject BEFORE UPDATE OF seam_state_json ON shots BEGIN SELECT RAISE(ABORT, 'injected'); END;");
    });
    expect(reject().message).toContain("injected");
    expect(read().takes.some(t => t.rejected)).toBe(false);
    projects.withProjectDb(projectId, db => db.exec("DROP TRIGGER fail_reject"));
    writeFileSync(file, "changed");
    expect(reject().message).toContain("文件已变化");
    writeFileSync(file, "original");
    expect(reject().ok).toBe(true);
    projects.closeAll();
    expect(read().takes.filter(t => t.rejected)).toHaveLength(2);
    expect(read().shots.find(s => s.id === next.id)?.seamState?.seamContinuations?.[0]?.status).toBe("discarded");
    expect(readFileSync(file, "utf8")).toBe("original");
    expect(() => projects.selectTake({ projectId, shotId: next.id, takeId: "a", kind: "video" })).toThrow(/拒绝/);
  } finally { projects.closeAll(); rmSync(root, { recursive: true, force: true }); }
});
