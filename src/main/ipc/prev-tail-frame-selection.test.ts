import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { IPC_CHANNELS } from "../../shared/ipc-contract";
import type { ProjectWorkspace } from "../../shared/types/domain";
import { BASE_FFMPEG } from "../media/ffmpeg-presets";
import { probeFfmpegStatus, runMediaBinary } from "../media/ffmpeg-locator";
import { probeLastIncludedVideoTimeSec } from "../media/video-selection-frame";
import { ProjectStore } from "../storage/project-store";
import { registerContinuityIpcHandlers } from "./register-continuity-ipc";

type CommandResult = { ok: boolean; mediaPath?: string; workspace?: ProjectWorkspace; message: string };
const handlers = vi.hoisted(() => new Map<string, (event: unknown, input: { projectId: string; shotId: string }) => Promise<CommandResult>>());
// Only Electron transport and unrelated registration are mocked; invoke the real production command.
vi.mock("electron", () => ({ dialog: {}, ipcMain: { handle: (channel: string, callback: (event: unknown, input: { projectId: string; shotId: string }) => Promise<CommandResult>) => handlers.set(channel, callback), removeHandler: (channel: string) => handlers.delete(channel) } }));
vi.mock("./register-v22-ipc", () => ({ registerV22WorkbenchIpc: vi.fn() }));
vi.mock("./register-v23-ipc", () => ({ registerV23FeaturesIpc: vi.fn() }));
vi.mock("./register-v24-ipc", () => ({ registerV24CinematicsIpc: vi.fn() }));
const roots: string[] = []; const stores: ProjectStore[] = [];
afterEach(() => { stores.splice(0).forEach((store) => store.closeAll()); roots.splice(0).forEach((r) => rmSync(r, { recursive: true, force: true })); handlers.clear(); });

const cases = [
  { name: "vfr-exclusive-out-090", fps: "vfr", start: 0.2, end: 0.9, expectedPts: 0.3, green: true },
  { name: "vfr-control-out-092", fps: "vfr", start: 0.2, end: 0.92, expectedPts: 0.9, green: false },
  { name: "cfr-exclusive-out-090", fps: "cfr", start: 0.2, end: 0.9, expectedPts: 26 / 30, green: true },
  { name: "cfr-long-exclusive-out-290", fps: "cfr", start: 0.2, end: 2.9, expectedPts: 86 / 30, green: true },
  { name: "vfr-no-valid-frame", fps: "vfr", start: 0.31, end: 0.89, expectedPts: null, green: false },
];

describe("previous-shot tail command respects decoded selected frames", () => {
  it.each(cases)("$name", async ({ name, fps, start, end, expectedPts, green }) => {
    const ff = await probeFfmpegStatus(); expect(ff.available).toBe(true);
    const root = mkdtempSync(path.join(tmpdir(), "aivora-tail-selection-")); roots.push(root);
    const source = path.join(root, "source.mp4");
    const sourceFilter = fps === "vfr"
      ? "nullsrc=s=64x64:r=10:d=1.2,geq=r='if(lt(T,0.3),255,if(lt(T,0.9),0,255))':g='if(between(T,0.3,0.89),255,0)':b='if(gte(T,0.9),255,0)'"
      : `nullsrc=s=64x64:r=30:d=${end + 0.3},geq=r='if(lt(T,${end}),0,255)':g='if(lt(T,${end}),255,0)':b='if(gte(T,${end}),255,0)'`;
    await runMediaBinary(ff.ffmpegPath!, [...BASE_FFMPEG, "-f", "lavfi", "-i", sourceFilter,
      ...(fps === "vfr" ? ["-vf", "select='eq(n,0)+eq(n,3)+gte(n,9)'", "-fps_mode", "vfr"] : []),
      "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", source]);
    const projects = new ProjectStore(path.join(root, "projects")); stores.push(projects);
    const initial = projects.createProject({ name, aspectRatio: "16:9" }); const projectId = initial.project.id;
    const previous = initial.shots[0]!;
    const current = projects.createShot({ projectId, episodeId: previous.episodeId, sceneId: previous.sceneId });
    projects.updateShot({ projectId, shotId: previous.id, durationSec: end - start, trimInSec: start, trimOutSec: end });
    projects.importShotTakeFromPath({ projectId, shotId: previous.id, kind: "video", sourceFilePath: source });
    projects.addSyntheticTake({ projectId, shotId: current.id, kind: "image", label: "existing first frame" });
    const before = projects.openProject(projectId); const selectedBefore = before.shots.find((s) => s.id === current.id)!.selectedImageTakeId;
    const takesBefore = before.takes.filter((t) => t.shotId === current.id);
    const assetsBefore = readdirSync(path.join(before.dirPath, "assets")).sort();
    const authorized = vi.fn(); registerContinuityIpcHandlers({ projects, getWindow: () => null, assertAuthorized: authorized });
    const command = handlers.get(IPC_CHANNELS.SHOT_EXTRACT_PREV_TAIL_FRAME)!;
    const result = await command({}, { projectId, shotId: current.id });
    expect(authorized).toHaveBeenCalledTimes(1);
    const after = projects.openProject(projectId); const selectedAfter = after.shots.find((s) => s.id === current.id)!.selectedImageTakeId;
    const raw = path.join(root, "pixel.rgb"); let rgb: number[] | null = null;
    if (result.mediaPath) {
      const image = path.join(before.dirPath, result.mediaPath);
      await runMediaBinary(ff.ffmpegPath!, [...BASE_FFMPEG, "-i", image, "-vf", "scale=1:1:flags=area", "-pix_fmt", "rgb24", "-f", "rawvideo", raw]);
      rgb = [...readFileSync(raw).subarray(0, 3)];
      cpSync(image, path.join(root, "command-result.png"));
      const dimensions = JSON.parse((await runMediaBinary(ff.ffprobePath!, ["-v", "error", "-show_entries", "stream=width,height", "-of", "json", image])).stdout) as { streams: Array<{ width: number; height: number }> };
      expect(dimensions.streams[0]).toMatchObject({ width: 1920, height: 1080 });
    }
    const artifacts = process.env.AIVORA_TAIL_SELECTION_EVIDENCE;
    if (artifacts) {
      mkdirSync(path.join(artifacts, name), { recursive: true }); cpSync(source, path.join(artifacts, name, "source.mp4"));
      if (rgb) cpSync(path.join(root, "command-result.png"), path.join(artifacts, name, "command-result.png"));
      writeFileSync(path.join(artifacts, `${name}.json`), JSON.stringify({ name, start, end, expectedPts, ok: result.ok, message: result.message, rgb, selectedBefore, selectedAfter, takesBefore: takesBefore.length, takesAfter: after.takes.filter((t) => t.shotId === current.id).length }, null, 2));
    }
    const expectBug = process.env.AIVORA_TAIL_EXPECT_BUG === "1";
    if (expectedPts === null && !expectBug) {
      expect(result.ok).toBe(false); expect(result.mediaPath).toBeUndefined();
      expect(selectedAfter).toBe(selectedBefore);
      expect(after.takes.filter((t) => t.shotId === current.id)).toEqual(takesBefore);
      expect(readdirSync(path.join(before.dirPath, "assets")).sort()).toEqual(assetsBefore);
    } else {
      expect(result.ok, result.message).toBe(true); expect(selectedAfter).not.toBe(selectedBefore);
      expect(after.takes.find((t) => t.id === selectedAfter)?.mediaPath).toBe(result.mediaPath);
      if (green && (!expectBug || fps === "cfr")) { expect(rgb![1]).toBeGreaterThan(180); expect(rgb![2]).toBeLessThan(40); }
      else { expect(rgb![0]).toBeGreaterThan(180); expect(rgb![2]).toBeGreaterThan(180); }
    }
    if (expectedPts !== null) expect(await probeLastIncludedVideoTimeSec({ filePath: source, ffprobePath: ff.ffprobePath!, trimInSec: start, trimOutSec: end })).toBeCloseTo(expectedPts, 6);
  }, 60_000);
});
