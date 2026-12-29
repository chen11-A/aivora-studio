import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createProject, fixtureProjectInput, openProject, PROJECT_DB_FILENAME, ProjectConflictError,
  type ProjectAsset, type ProjectCommand, type ProjectRepository, requireAsset,
} from "./index";
import type { TimelineValidator } from "./types";

// Only the test fixture uses this intentionally small timeline. Production injects its timeline compiler.
interface TestTimeline {
  clips: { id: string; assetId: string; start: number; end: number }[];
}

const validateTimeline: TimelineValidator<TestTimeline> = (timeline, assets) => {
  if (!timeline || !Array.isArray(timeline.clips)) throw new Error("fixture malformed");
  for (const clip of timeline.clips) {
    const asset = requireAsset(assets, clip.assetId);
    if (clip.start < 0 || clip.end <= clip.start || (asset.durationTick ?? 0) < clip.end) {
      throw new Error("fixture clip out of bounds");
    }
  }
};

describe("v4 project repository (SQLite + command journal)", () => {
  let dir: string;
  let projectDir: string;
  const handles: ProjectRepository<TestTimeline>[] = [];
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "aivora-v4-core-"));
    projectDir = join(dir, "本地工程");
  });
  afterEach(() => {
    for (const handle of handles.splice(0)) handle.close();
    rmSync(dir, { recursive: true, force: true });
  });
  function create(): ProjectRepository<TestTimeline> {
    const handle = createProject(projectDir, fixtureProjectInput<TestTimeline>({ clips: [] }), validateTimeline);
    handles.push(handle);
    return handle;
  }
  function reopen(): ProjectRepository<TestTimeline> {
    const handle = openProject(projectDir, validateTimeline);
    handles.push(handle);
    return handle;
  }
  function close(handle: ProjectRepository<TestTimeline>): void {
    handles.splice(handles.indexOf(handle), 1);
    handle.close();
  }
  function exec(handle: ProjectRepository<TestTimeline>, operationId: string, command: ProjectCommand<TestTimeline>) {
    return handle.execute({ operationId, expectedRevision: handle.snapshot().revision, command });
  }
  function fixtureAsset(bytes = Buffer.from("synthetic local source bytes")): ProjectAsset {
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const asset: ProjectAsset = {
      id: sha256,
      kind: "video",
      name: "测试镜头.mp4",
      relativePath: `media/${sha256}.mp4`,
      sha256,
      byteLength: bytes.length,
      durationTick: 1_200_000,
    };
    mkdirSync(join(projectDir, "media"), { recursive: true });
    writeFileSync(join(projectDir, asset.relativePath), bytes);
    // This tests storage integrity only, not MP4 decoding; media worker owns probing.
    return asset;
  }

  it("creates a fresh project, two scenes/four shots, no fake media; persists identity and script", () => {
    const first = create();
    const original = first.snapshot();
    expect(original).toMatchObject({ schemaVersion: 1, revision: 0, canUndo: false, canRedo: false });
    expect(original.episodes).toHaveLength(1);
    expect(original.scenes).toHaveLength(2);
    expect(original.shots.map((shot) => shot.sceneId)).toEqual(["scene-1", "scene-1", "scene-2", "scene-2"]);
    expect(original.assets).toEqual([]);
    const saved = exec(first, "rename", { type: "renameProject", title: "新片名" });
    expect(saved.project.id).toBe(original.project.id);
    const script = exec(first, "script", { type: "editScript", scriptText: "修改的文字" });
    // A snapshot belongs to its caller; changing it does not mutate stored state.
    script.project.title = "客户端草稿";
    close(first);
    expect(reopen().snapshot()).toMatchObject({
      project: { id: original.project.id, title: "新片名", scriptText: "修改的文字" },
      revision: 2, canUndo: true, canRedo: false,
    });
  });

  it("keeps revisions monotonic, one undo per command, and redo across close/reopen", () => {
    const handle = create();
    const asset = fixtureAsset();
    exec(handle, "asset", { type: "addAsset", asset });
    exec(handle, "timeline", {
      type: "replaceTimeline",
      timeline: { clips: [{ id: "shot-1", assetId: asset.id, start: 0, end: 960_000 }] },
    });
    const trimmed = exec(handle, "trim", {
      type: "replaceTimeline",
      timeline: { clips: [{ id: "shot-1", assetId: asset.id, start: 240_000, end: 960_000 }] },
    });
    expect(trimmed.revision).toBe(3);
    const undone = handle.undo(3, "undo trim");
    expect(undone.revision).toBe(4);
    expect(undone.timeline.clips[0]?.start).toBe(0);
    expect(undone.canRedo).toBe(true);
    close(handle);

    const restored = reopen();
    expect(restored.snapshot()).toEqual(undone);
    const redone = restored.redo(4, "redo trim");
    expect(redone.revision).toBe(5);
    expect(redone.timeline).toEqual(trimmed.timeline);
    expect(redone.canRedo).toBe(false);
    expect(readFileSync(restored.resolveAssetPath(asset.id))).toEqual(Buffer.from("synthetic local source bytes"));
  });

  it("does not re-execute a retried operation or return an obsolete snapshot", () => {
    const handle = create();
    const request = {
      expectedRevision: 0,
      operationId: "same",
      command: { type: "renameProject", title: "A" } as const,
    };
    expect(handle.execute(request).revision).toBe(1);
    exec(handle, "new", { type: "renameProject", title: "B" });
    const retry = handle.execute(request);
    expect(retry.revision).toBe(2);
    expect(retry.project.title).toBe("B");
    expect(() => handle.execute({
      ...request, command: { type: "renameProject", title: "C" },
    })).toThrow("操作 ID 已用于不同请求");
    expect(handle.undo(2, "undo new").project.title).toBe("A");
    expect(handle.undo(3, "undo same").revision).toBe(4);
    expect(handle.snapshot().canUndo).toBe(false);
  });

  it("rejects stale concurrent edits and preserves the winner's state", () => {
    const first = create();
    const second = reopen();
    expect(second.snapshot().revision).toBe(0);
    exec(first, "winner", { type: "renameProject", title: "胜者" });
    expect(() => second.execute({
      expectedRevision: 0, operationId: "loser",
      command: { type: "renameProject", title: "迟到" },
    })).toThrow(ProjectConflictError);
    expect(second.snapshot().project.title).toBe("胜者");
    expect(exec(second, "loser", { type: "renameProject", title: "确认的新编辑" }).revision).toBe(2);
    expect(first.snapshot().project.title).toBe("确认的新编辑");
  });

  it("rolls back invalid reference and timeline operations without a receipt or undo step", () => {
    const handle = create();
    expect(() => exec(handle, "missing", {
      type: "addScene", scene: { id: "s", title: "错误", episodeId: "not present" },
    })).toThrow("场次所属分集不存在");
    expect(handle.snapshot()).toMatchObject({ revision: 0, canUndo: false });
    expect(exec(handle, "missing", {
      type: "addScene", scene: { id: "s", title: "正确", episodeId: "episode-1" },
    }).revision).toBe(1);
    expect(() => exec(handle, "badTimeline", {
      type: "replaceTimeline",
      timeline: { clips: [{ id: "c", start: 0, end: 8, assetId: "missing" }] },
    })).toThrow("时间线引用不存在的素材");
    expect(handle.snapshot().timeline.clips).toEqual([]);
    expect(handle.snapshot().revision).toBe(1);
    expect(handle.undo(1, "undo one").scenes.map((scene) => scene.id)).toEqual(["scene-1", "scene-2"]);
    expect(handle.snapshot().canUndo).toBe(false);
  });

  it("keeps noop and duplicate receipts but cuts redo only on a meaningful new edit", () => {
    const handle = create();
    const originalTitle = handle.snapshot().project.title;
    exec(handle, "first", { type: "renameProject", title: "first" });
    handle.undo(1, "undo first");
    expect(handle.snapshot().canRedo).toBe(true);
    expect(exec(handle, "noop", { type: "renameProject", title: originalTitle }).revision).toBe(2);
    expect(handle.snapshot().canRedo).toBe(true);
    const branch = exec(handle, "second", { type: "renameProject", title: "second" });
    expect(branch.revision).toBe(3);
    expect(branch.canRedo).toBe(false);
    const oldRetry = handle.execute({
      expectedRevision: 0, operationId: "first", command: { type: "renameProject", title: "first" },
    });
    expect(oldRetry.project.title).toBe("second");
    expect(oldRetry.revision).toBe(3);
    expect(() => handle.redo(3, "cannot redo")).toThrow("没有可重做");
  });

  it("registers immutable media and diagnoses changed bytes without deleting originals on undo", async () => {
    const handle = create();
    const asset = fixtureAsset();
    const file = join(projectDir, asset.relativePath);
    expect(exec(handle, "asset", { type: "addAsset", asset }).assets).toEqual([asset]);
    const reused = exec(handle, "repeat", { type: "addAsset", asset: { ...asset, name: "同内容其他名称" } });
    expect(reused.assets).toEqual([asset]);
    expect(reused.revision).toBe(1);
    expect(await handle.verifyAssets()).toEqual([]);
    expect(handle.undo(1, "undo import").assets).toEqual([]);
    expect(existsSync(file)).toBe(true);
    expect(handle.redo(2, "redo import").assets).toEqual([asset]);
    writeFileSync(file, Buffer.alloc(asset.byteLength, 3)); // same size, wrong digest
    expect(await handle.verifyAssets()).toEqual([{
      assetId: asset.id, message: "素材内容与已登记摘要不一致。",
    }]);
    close(handle);
    const restored = reopen();
    expect(restored.snapshot().assets).toEqual([asset]);
    expect((await restored.verifyAssets())[0]?.assetId).toBe(asset.id);
    rmSync(file);
    expect(() => restored.resolveAssetPath(asset.id)).toThrow();
    expect((await restored.verifyAssets())[0]?.assetId).toBe(asset.id);
  });

  it("refuses missing, arbitrary, or fake managed paths and protects a nonempty project directory", () => {
    mkdirSync(projectDir);
    const existing = join(projectDir, "old-project.txt");
    writeFileSync(existing, "用户原文件");
    expect(() => createProject(projectDir, fixtureProjectInput<TestTimeline>({ clips: [] }), validateTimeline))
      .toThrow("新工程目录必须为空");
    expect(readFileSync(existing, "utf8")).toBe("用户原文件");
    expect(existsSync(join(projectDir, PROJECT_DB_FILENAME))).toBe(false);
    rmSync(existing);
    const handle = create();
    const asset = fixtureAsset();
    expect(() => exec(handle, "badpath", {
      type: "addAsset", asset: { ...asset, relativePath: "../old-project.txt" },
    })).toThrow("内容寻址路径");
    expect(() => exec(handle, "badsize", {
      type: "addAsset", asset: { ...asset, byteLength: asset.byteLength + 1 },
    })).toThrow("大小");
    rmSync(join(projectDir, asset.relativePath));
    expect(() => exec(handle, "missingfile", { type: "addAsset", asset })).toThrow();
    expect(handle.snapshot()).toMatchObject({ revision: 0, assets: [] });
  });

  it.skipIf(process.platform === "win32")("rejects a symlink escaping the project", () => {
    const handle = create();
    const asset = fixtureAsset();
    const file = join(projectDir, asset.relativePath);
    const outside = join(dir, "outside.mp4");
    writeFileSync(outside, readFileSync(file));
    rmSync(file);
    symlinkSync(outside, file);
    expect(() => exec(handle, "link", { type: "addAsset", asset })).toThrow();
    expect(handle.snapshot().assets).toEqual([]);
    expect(existsSync(outside)).toBe(true);
  });

  it("won't execute private history mutations over the public command API", () => {
    const handle = create();
    expect(() => handle.execute({
      expectedRevision: 0, operationId: "remove",
      command: { type: "removeShot", id: "shot-1" } as unknown as ProjectCommand<TestTimeline>,
    })).toThrow("未知或不允许的工程命令");
    expect(handle.snapshot().shots).toHaveLength(4);
  });

  it("refuses an unrelated SQLite file without running a v4 migration", () => {
    mkdirSync(projectDir);
    const path = join(projectDir, PROJECT_DB_FILENAME);
    const other = new DatabaseSync(path);
    other.exec("CREATE TABLE old_user_data(name TEXT); INSERT INTO old_user_data VALUES('old');");
    other.close();
    expect(() => openProject<TestTimeline>(projectDir, validateTimeline)).toThrow("不是受支持的 v4 工程");
    const read = new DatabaseSync(path);
    expect(read.prepare("SELECT name FROM old_user_data").get()?.name).toBe("old");
    expect(read.prepare("PRAGMA user_version").get()?.user_version).toBe(0);
    read.close();
  });

  it("recovers the last committed command after a separate process exits during an uncommitted write", () => {
    const handle = create();
    exec(handle, "saved", { type: "renameProject", title: "已提交" });
    close(handle);
    const child = spawnSync(process.execPath, ["-e", `
      const {DatabaseSync} = require("node:sqlite");
      const db = new DatabaseSync(process.argv[1]);
      db.exec("BEGIN IMMEDIATE; UPDATE state SET revision=999 WHERE singleton=1;");
      process.exit(73);
    `, join(projectDir, PROJECT_DB_FILENAME)], { encoding: "utf8" });
    expect(child.status, child.stderr).toBe(73);
    const recovered = reopen();
    expect(recovered.snapshot()).toMatchObject({ revision: 1, project: { title: "已提交" }, canUndo: true });
    expect(recovered.undo(1, "after crash").revision).toBe(2);
  });
});
