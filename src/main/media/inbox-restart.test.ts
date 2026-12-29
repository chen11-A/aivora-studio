import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { ProjectStore } from "../storage/project-store";
import { ExternalReturnInboxManager } from "./external-return-inbox";

vi.mock("./ffmpeg-locator", () => ({ probeFfmpegStatus: async () => ({ available: false }) }));
vi.mock("./perceptual-frame-hash", () => ({ computeMediaPerceptualSignature: async () => null }));
vi.mock("./motion-filters", () => ({ probeFileDurationSec: async () => 5 }));

it("restores 80 pending items, invalidates stale IDs and serializes claims across two clients", async () => {
  const dir = mkdtempSync(join(tmpdir(), "inbox-reopen-"));
  const file = join(dir, "external.db");
  const projects = new ProjectStore(join(dir, "projects"));
  let inbox = new ExternalReturnInboxManager(file);
  const other = new ExternalReturnInboxManager(file);
  try {
    const ws = projects.createProject({ name: "三联", aspectRatio: "16:9" });
    const projectId = ws.project.id, shot = ws.shots[0]!;
    const make = (i: number, version = 1) => {
      const fileName = `return-${i}.mp4`, filePath = join(dir, fileName), bytes = Buffer.from(`v${version}-${i}`);
      writeFileSync(filePath, bytes);
      return inbox.enqueueDetectedDownload({
        fileName, filePath, sha256: createHash("sha256").update(bytes).digest("hex"),
        detectedAt: new Date().toISOString(), mediaKind: "video", sizeBytes: bytes.length,
      }, projectId);
    };
    const ids = Array.from({ length: 80 }, (_, i) => make(i));
    inbox.close();
    inbox = new ExternalReturnInboxManager(file);
    const list = () => inbox.listWithRecommendations({ workspace: projects.openProject(projectId),
      episodeId: shot.episodeId, watchEnabled: false, watchFolderDir: dir });
    expect((await list()).items.map(item => item.id)).toEqual(ids.slice().reverse());
    const key = { projects, projectId, episodeId: shot.episodeId, shotId: shot.id };
    const itemId = make(0, 2);
    expect(itemId).not.toBe(ids[0]);
    expect((await other.assignItemToShot({ ...key, itemId: ids[0]! })).ok).toBe(false);
    expect((await list()).items).toHaveLength(80);

    projects.withProjectDb(projectId, db => db.exec(`CREATE TRIGGER refuse BEFORE INSERT ON takes
       BEGIN SELECT RAISE(ABORT,'simulated failure'); END;`));
    const failed = await inbox.assignItemToShot({ ...key, itemId });
    expect(failed.message).toContain("simulated failure");
    expect(other.size()).toBe(80);
    projects.withProjectDb(projectId, db => db.exec("DROP TRIGGER refuse"));
    const claims = await Promise.all([inbox, other].map(manager => manager.assignItemToShot({ ...key, itemId })));
    expect(claims.filter(c => c.ok)).toHaveLength(1);
    expect(inbox.size()).toBe(79);
    expect(other.size()).toBe(79);
    expect(projects.openProject(projectId).takes).toHaveLength(ws.takes.length + 1);
    expect(projects.openProject(projectId).shots[0]!.selectedVideoTakeId).toEqual(shot.selectedVideoTakeId);
    other.dismiss(ids[1]!);
    inbox.close();
    inbox = new ExternalReturnInboxManager(file);
    expect((await list()).items).toHaveLength(78);
  } finally {
    inbox.close();
    other.close();
    projects.closeAll();
    rmSync(dir, { recursive: true, force: true });
  }
});
