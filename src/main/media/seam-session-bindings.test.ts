import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { bindSessionSeamDrop, isSessionSeamDrop } from "./seam-session-bindings";
import { importSeamContinuationCandidate } from "./seam-continuation-service";
import type { ProjectStore } from "../storage/project-store";

it("freezes old or other-project inboxes before scanning, while accepting this session's binding", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "seam-bind-"));
  try {
    const old = path.join(root, "old");
    mkdirSync(old);
    writeFileSync(path.join(old, "sentinel"), "intact");
    const owner = { projectId: "new", episodeId: "episode", prevShotId: "prev", nextShotId: "next" };
    const projects = { openProject: () => ({ shots: [{ id: "prev" }, { id: "next" }] }) } as unknown as ProjectStore;
    const result = await importSeamContinuationCandidate({ projects }, { ...owner, strategy: "new_angle", placement: "replace_next", handoffTarget: "flow_frames", scanDropDir: old });
    expect(result.ok).toBe(false);
    expect(result.message).toContain("未在当前作品会话中绑定");
    expect(readFileSync(path.join(old, "sentinel"), "utf8")).toBe("intact");
    bindSessionSeamDrop(old, { ...owner, projectId: "original" });
    expect(isSessionSeamDrop(old, owner)).toBe(false);
    bindSessionSeamDrop(old, owner);
    expect(isSessionSeamDrop(old, owner)).toBe(true);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
