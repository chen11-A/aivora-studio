import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { resolveConfirmedFirstFrameTake } from "../../shared/media-selection";
import { V22_IPC_CHANNELS } from "../../shared/types/v22-workbench";
import { probeFfmpegStatus, runMediaBinary } from "../media/ffmpeg-locator";
import { ProjectStore } from "../storage/project-store";
import { registerV22WorkbenchIpc } from "./register-v22-ipc";

const handlers = vi.hoisted(() => new Map<string, (event: object, input: unknown) => unknown>());
vi.mock("electron", () => ({
  ipcMain: {
    handle: (channel: string, fn: (event: object, input: unknown) => unknown) => handlers.set(channel, fn),
    removeHandler: (channel: string) => handlers.delete(channel),
  },
}));

afterEach(() => handlers.clear());

it.each(["multi_shot", "single_shot_candidates"] as const)(
  "宫格 %s 导入只新增候选，不改已采用首帧和视频",
  async (mode) => {
    const ff = await probeFfmpegStatus();
    expect(ff.available).toBe(true);
    const folder = mkdtempSync(path.join(tmpdir(), "宫格 首帧 "));
    const projects = new ProjectStore(path.join(folder, "作品"));
    try {
      const png = path.join(folder, "已采用.png");
      const grid = path.join(folder, "宫格.png");
      const mp4 = path.join(folder, "已采用.mp4");
      const synth = (source: string, output: string, args: string[]) =>
        runMediaBinary(ff.ffmpegPath!, ["-hide_banner", "-nostdin", "-y", "-f", "lavfi", "-i", source, ...args, output]);
      await synth("color=white:size=80x48", png, ["-frames:v", "1", "-threads", "1"]);
      await synth("testsrc=size=160x96", grid, ["-frames:v", "1", "-threads", "1"]);
      await synth("color=black:size=80x48:duration=1", mp4, ["-c:v", "libx264", "-threads", "1"]);
      const ws = projects.createProject({ name: "测试宫格", aspectRatio: "16:9" });
      const projectId = ws.project.id;
      const first = ws.shots[0]!;
      const { episodeId, sceneId } = first;
      const extra = Array.from({ length: 3 }, () => projects.createShot({ projectId, episodeId, sceneId }));
      projects.importShotTakeFromPath({ projectId, shotId: first.id, kind: "image", sourceFilePath: png });
      const before = projects.importShotTakeFromPath({ projectId, shotId: first.id, kind: "video", sourceFilePath: mp4 });
      const approved = before.shots.find((s) => s.id === first.id)!;
      const frame = resolveConfirmedFirstFrameTake(approved, before.takes)!;
      expect(frame.mediaSha256).toBeTruthy();
      expect(approved.selectedVideoTakeId).toBeTruthy();
      registerV22WorkbenchIpc({ projects, getWindow: () => null, assertAuthorized: () => undefined });

      const result = await handlers.get(V22_IPC_CHANNELS.CREATIVE_SPLIT_GRID_AND_ASSIGN)!({}, {
        projectId, episodeId, mode, layout: "2x2", startShotId: first.id,
        targetShotIds: mode === "multi_shot" ? [first.id, ...extra.map((s) => s.id)] : [first.id],
        sourceFilePath: grid,
      });
      expect(result).toMatchObject({ ok: true, assignedCount: 4 });
      projects.closeAll();
      const reopened = projects.openProject(projectId);
      const after = reopened.shots.find((s) => s.id === first.id)!;
      expect(after.selectedImageTakeId).toBe(frame.id);
      expect(after.selectedVideoTakeId).toBe(approved.selectedVideoTakeId);
      expect(resolveConfirmedFirstFrameTake(after, reopened.takes)).toMatchObject({
        id: frame.id, mediaSha256: frame.mediaSha256, isSelected: true,
      });
      for (const shot of extra) expect(reopened.shots.find((s) => s.id === shot.id)!.selectedImageTakeId).toBeNull();
      const beforeIds = new Set(before.takes.map((t) => t.id));
      const imported = reopened.takes.filter((t) => t.kind === "image" && !beforeIds.has(t.id));
      expect(imported).toHaveLength(4);
      expect(new Set(imported.map((t) => t.mediaSha256)).size).toBe(4);
      expect(imported.every((t) => !t.isSelected)).toBe(true);
      expect(new Set(imported.map((t) => t.shotId)).size).toBe(mode === "multi_shot" ? 4 : 1);
    } finally {
      projects.closeAll();
      rmSync(folder, { recursive: true, force: true });
    }
  },
  30_000,
);


it("rejects unsupported or mismatched skill stages instead of activating them in another slot", () => {
  const folder = mkdtempSync(path.join(tmpdir(), "aivora-skill-stage-"));
  const projects = new ProjectStore(path.join(folder, "projects"));
  try {
    const ws = projects.createProject({ name: "skill", aspectRatio: "16:9" });
    registerV22WorkbenchIpc({ projects, getWindow: () => null, assertAuthorized: () => undefined });
    const save = handlers.get(V22_IPC_CHANNELS.SKILLS_SAVE)!;
    const set = handlers.get(V22_IPC_CHANNELS.SKILLS_SET_ACTIVE)!;
    expect(save({}, { projectId: ws.project.id, id: "cast-only", rawMarkdown: "---\nname: cast\nversion: 1.0.0\nstage: cast\n---\n记录角色造型。" })).toMatchObject({ ok: true });
    expect(set({}, { projectId: ws.project.id, storyboardSkillId: "cast-only" })).toMatchObject({ ok: false });
    expect(set({}, { projectId: ws.project.id, screenplaySkillId: "storyboard-default" })).toMatchObject({ ok: false });
    expect(set({}, { projectId: ws.project.id, storyboardSkillId: "storyboard-default" })).toMatchObject({ ok: true });
  } finally { projects.closeAll(); rmSync(folder, { recursive: true, force: true }); }
});
