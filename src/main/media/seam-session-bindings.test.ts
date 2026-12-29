import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { ProjectStore } from "../storage/project-store";
import { importSeamContinuationCandidate } from "./seam-continuation-service";
import { bindSessionSeamDrop, isSessionSeamDrop } from "./seam-session-bindings";

it("requires the live project connection, episode, both shots, pack ID and unchanged directory before scanning", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "seam-bind-"));
  const projects = new ProjectStore(path.join(root, "projects"));
  try {
    const ws = projects.createProject({ name: "回流", aspectRatio: "16:9" });
    const projectId = ws.project.id, episodeId = ws.episodes[0]!.id, prev = ws.shots[0]!;
    const next = projects.createShot({ projectId, episodeId, sceneId: prev.sceneId });
    const other = projects.createProject({ name: "另一作品", aspectRatio: "16:9" });
    const scanDropDir = path.join(root, "drop");
    mkdirSync(scanDropDir);
    writeFileSync(path.join(scanDropDir, "sentinel"), "intact");
    const owner = { projectId, episodeId, prevShotId: prev.id, nextShotId: next.id, candidateId: "pack" };
    const input = { ...owner, strategy: "new_angle", placement: "replace_next", handoffTarget: "flow_frames", scanDropDir } as const;
    const scan = () => importSeamContinuationCandidate({ projects }, input);
    expect((await scan()).message).toContain("手动选择回片");
    bindSessionSeamDrop(scanDropDir, owner, projects);
    expect(isSessionSeamDrop(scanDropDir, owner, projects)).toBe(true);
    for (const patch of [{ projectId: other.project.id }, { episodeId: "other" }, { prevShotId: "other" },
      { nextShotId: "other" }, { candidateId: "other" }, { candidateId: undefined }]) {
      expect(isSessionSeamDrop(scanDropDir, { ...owner, ...patch }, projects)).toBe(false);
    }
    projects.closeAll();
    expect((await scan()).message).toContain("手动选择回片");
    bindSessionSeamDrop(scanDropDir, owner, projects);
    const old = path.join(root, "original");
    renameSync(scanDropDir, old);
    mkdirSync(scanDropDir);
    expect(isSessionSeamDrop(scanDropDir, owner, projects)).toBe(false);
    expect((await scan()).message).toContain("未在当前作品会话中绑定");
    expect(readFileSync(path.join(old, "sentinel"), "utf8")).toBe("intact");
  } finally { projects.closeAll(); rmSync(root, { recursive: true, force: true }); }
});
