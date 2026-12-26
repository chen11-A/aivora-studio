import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { IPC_INVOKE_SPEC } from "../../shared/ipc-bridge-spec";
import { seamVisualDigest } from "../../shared/seam-evidence";
import { computeEpisodeExportSnapshotDigest } from "../../shared/studio-truth";
import type { ProjectWorkspace, UpdateShotInput } from "../../shared/types/domain";

import { useEditHistoryStore } from "./useEditHistoryStore";
import { useStudioStore } from "./useStudioStore";

// Load main-process code only in Vitest. The renderer TypeScript project excludes it.
interface FixtureStore {
  createProject(input: { name: string; aspectRatio: "16:9" }): ProjectWorkspace;
  openProject(id: string): ProjectWorkspace;
  updateShot(patch: UpdateShotInput): void;
  closeAll(): void;
}
type Register = (handle: (channel: string, handler: (input: UpdateShotInput) => unknown) => void,
  deps: { projects: FixtureStore }, packs: object) => void;
const client = vi.hoisted(() => ({ updateShot: vi.fn() }));
vi.mock("../lib/desktop-client", () => ({ getDesktopClient: () => client }));
vi.mock("electron", () => ({ dialog: {}, ipcMain: {} }));
vi.mock("../../main/storage/project-write-lock", async (load) => {
  const locks = await load<{ acquireProjectWriteLock: (dir: string, lockDir: string) => () => void }>();
  return { ...locks, acquireProjectWriteLock: (dir: string) => locks.acquireProjectWriteLock(dir, path.join(dir, ".test-lock")) };
});

it.each(["native", "concurrent"] as const)("replays frame cadence through the registered shot IPC with %s state", async (mode) => {
  const { ProjectStore } = await vi.importActual<{ ProjectStore: new (dir: string) => FixtureStore }>("../../main/storage/project-store");
  const { registerImportHandlers } = await vi.importActual<{ registerImportHandlers: Register }>("../../main/ipc/register-import-ipc");
  const dir = mkdtempSync(path.join(tmpdir(), "edit-replay-"));
  const projects = new ProjectStore(dir);
  const history = useEditHistoryStore.getState();
  history.clear();
  try {
    registerImportHandlers((channel, fn) => {
      if (channel === IPC_INVOKE_SPEC.updateShot) client.updateShot.mockImplementation(fn);
    }, { projects }, {});
    const ws = projects.createProject({ name: "定格", aspectRatio: "16:9" });
    const prevShot = ws.shots[0]!;
    const projectId = ws.project.id, shotId = prevShot.id;
    const patch = { shotId, frameCadence: "stop_motion_12fps" as const, visibleTextConstraint: " 招牌 " };
    const read = () => projects.openProject(projectId);
    const digest = () => {
      const next = read();
      return [computeEpisodeExportSnapshotDigest(next, prevShot.episodeId), seamVisualDigest(next, prevShot, next.shots[0]!)];
    };
    const before = digest();
    await client.updateShot({ projectId, ...patch });
    projects.closeAll();
    const after = digest();
    expect(after[0]).not.toEqual(before[0]);
    expect(after[1]).not.toEqual(before[1]);
    useStudioStore.setState({ workspace: read(), activeEpisodeId: prevShot.episodeId, saveState: "saved" });
    history.recordShotPatch({ projectId, prevShot, patch });
    if (mode === "concurrent") {
      projects.updateShot({ projectId, shotId, frameCadence: "stop_motion_8fps" });
      expect(await history.undo()).toBe(false);
      expect(useEditHistoryStore.getState().undoStack).toHaveLength(1);
      expect(read().shots[0]!.frameCadence).toBe("stop_motion_8fps");
      return;
    }
    projects.updateShot({ projectId, shotId, title: "后续创作" });
    expect(await history.undo()).toBe(true);
    expect(read().shots[0]!.frameCadence).toBeUndefined();
    expect(read().shots[0]!.visibleTextConstraint).toBeUndefined();
    expect(read().shots[0]!.title).toBe("后续创作");
    expect(await history.redo()).toBe(true);
    expect(read().shots[0]!.frameCadence).toBe("stop_motion_12fps");
    expect(read().shots[0]!.visibleTextConstraint).toBe("招牌");
    expect(await history.undo()).toBe(true);
    projects.updateShot({ projectId, shotId, frameCadence: "stop_motion_8fps" });
    expect(await history.redo()).toBe(false);
    expect(read().shots[0]!.frameCadence).toBe("stop_motion_8fps");
  } finally {
    history.clear();
    projects.closeAll();
    rmSync(dir, { recursive: true, force: true });
  }
});
