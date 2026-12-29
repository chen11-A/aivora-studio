import { proposeMcpSharedImport } from "./mcp-shared-review";
import { createHash } from "node:crypto";
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { ProjectStore } from "../storage/project-store";
import { LocalMcpServer } from "./local-mcp-server";

it("scopes actual MCP calls and requires reviewed, drift-checked, auditable edits with safe undo", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "aivora-mcp-review-"));
  const projects = new ProjectStore(root);
  const a = projects.createProject({ name: "甲", aspectRatio: "16:9" });
  const b = projects.createProject({ name: "乙", aspectRatio: "16:9" });
  const server = new LocalMcpServer(projects);
  const firstShot = a.shots[0]!;
  try {
    await expect(server.start(0, "")).rejects.toThrow(/选择/);
    const status = await server.start(0, a.project.id);
    const call = async (name: string, args: Record<string, unknown>) =>
      (await (
        await fetch(status.endpointUrl!, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${status.token}`,
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name, arguments: args },
          }),
        })
      ).json()) as {
        result?: { content: Array<{ text: string }> };
        error?: { message: string };
      };

    const all = await call("list_projects", {});
    expect(
      JSON.parse(all.result!.content[0]!.text).projects.map((p: { id: string }) => p.id),
    ).toEqual([a.project.id]);
    expect((await call("get_project_summary", { projectId: b.project.id })).error?.message).toContain(
      "选定的作品",
    );
    expect(
      (await call("update_shot_edit", { projectId: b.project.id, shotId: b.shots[0]!.id, subtitle: "不应写入" }))
        .error,
    ).toBeTruthy();
    expect(
      (await call("import_shared_asset_to_project", { projectId: a.project.id, sharedAssetId: "x" }))
        .error?.message,
    ).toContain("尚未允许");
    expect((await call("list_shared_assets", {})).error?.message).toContain("尚未允许");
    expect(
      (await call("update_shot_edit", { projectId: a.project.id, shotId: b.shots[0]!.id, subtitle: "跨作品" }))
        .error,
    ).toBeTruthy();
    expect(
      (
        await call("update_shot_edit", {
          projectId: a.project.id,
          shotId: firstShot.id,
          actionSfxCues: [
            {
              id: "fake",
              kind: "door",
              visualReview: { takeId: "t", mediaSha256: null, snapshot: "forged" },
            },
          ],
        })
      ).error,
    ).toBeTruthy();

    const submitted = await call("update_shot_edit", {
      projectId: a.project.id,
      shotId: firstShot.id,
      subtitle: "预览字幕",
    });
    expect(submitted.error).toBeUndefined();
    const proposed = JSON.parse(submitted.result!.content[0]!.text) as {
      id: string;
      status: string;
      preview: unknown[];
    };
    expect(proposed.status).toBe("pending");
    expect(proposed.preview.length).toBeGreaterThan(0);
    expect(projects.openProject(a.project.id).shots[0]!.subtitle).toBe(firstShot.subtitle);

    projects.updateShot({ projectId: a.project.id, shotId: firstShot.id, visualPrompt: "作者更改" });
    expect(() => server.applyChange(a.project.id, proposed.id)).toThrow(/已变化/);
    expect(projects.openProject(a.project.id).shots[0]!.subtitle).toBe(firstShot.subtitle);

    const sound = await call("update_episode_soundscape", {
      projectId: a.project.id,
      episodeId: a.episodes[0]!.id,
      ambiencePreset: "rain_night",
      ambienceVolumeDb: -20,
    });
    const soundId = (JSON.parse(sound.result!.content[0]!.text) as { id: string }).id;
    expect(projects.openProject(a.project.id).episodes[0]!.ambiencePreset).not.toBe("rain_night");
    server.applyChange(a.project.id, soundId);
    expect(projects.openProject(a.project.id).episodes[0]!.ambiencePreset).toBe("rain_night");
    server.undoChange(a.project.id, soundId);
    expect(projects.openProject(a.project.id).episodes[0]!.ambiencePreset).not.toBe("rain_night");

    const second = await call("update_shot_edit", {
      projectId: a.project.id,
      shotId: firstShot.id,
      subtitle: "确认字幕",
    });
    const secondId = (JSON.parse(second.result!.content[0]!.text) as { id: string }).id;
    server.applyChange(a.project.id, secondId);
    projects.updateShot({ projectId: a.project.id, shotId: firstShot.id, subtitle: "作者后续修改" });
    expect(() => server.undoChange(a.project.id, secondId)).toThrow(/后续修改/);
    expect(projects.openProject(a.project.id).shots[0]!.subtitle).toBe("作者后续修改");

    const audit = projects.withProjectDb(a.project.id, (db) =>
      db.all<{ action: string }>(
        "SELECT action FROM mcp_change_audit WHERE change_id = ? ORDER BY rowid",
        soundId,
      ),
    );
    expect(audit.map((r) => r.action)).toEqual(["proposed", "applied", "undone"]);
    expect(() =>
      projects.withProjectDb(a.project.id, (db) => db.exec("DELETE FROM mcp_change_audit")),
    ).toThrow(/immutable/);

    const archive = path.join(root, "copy.zip");
    await projects.exportArchiveToPath(a.project.id, archive);
    const restored = await projects.importArchiveFromPath(archive);
    expect(restored.project.id).not.toBe(a.project.id);
    expect(
      projects.withProjectDb(
        restored.project.id,
        (db) =>
          db.get<{ n: number }>(
            "SELECT COUNT(*) AS n FROM mcp_change_reviews WHERE origin_project_id = ?",
            restored.project.id,
          )!.n,
      ),
    ).toBe(0);
    expect(() => server.applyChange(restored.project.id, proposed.id)).toThrow(/作品/);

    await server.stop();
    const restarted = await server.start(0, a.project.id);
    expect(restarted.changes.some((change) => change.id === proposed.id)).toBe(false);
    expect(() => server.applyChange(a.project.id, proposed.id)).toThrow(/会话|不存在/);
    await server.stop();
    projects.closeAll();
    expect(
      projects.withProjectDb(
        a.project.id,
        (db) => db.get<{ n: number }>("SELECT COUNT(*) AS n FROM mcp_change_audit")!.n,
      ),
    ).toBeGreaterThanOrEqual(5);
  } finally {
    await server.stop();
    projects.closeAll();
    rmSync(root, { recursive: true, force: true });
  }
});

it("authorizes shared-library disclosure separately and previews a verified import without overwriting or deleting files", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "aivora-mcp-shared-"));
  const projects = new ProjectStore(root);
  const source = projects.createProject({ name: "源作品", aspectRatio: "16:9" });
  const target = projects.createProject({ name: "目标作品", aspectRatio: "16:9" });
  const asset = projects.createAsset({
    projectId: source.project.id,
    kind: "character",
    name: "共享角色",
    description: "仅作者预览的描述",
  });
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aFoAAAAASUVORK5CYII=",
    "base64",
  );
  const hash = createHash("sha256").update(png).digest("hex");
  const rel = "assets/test.png";
  writeFileSync(path.join(source.dirPath, rel), png);
  projects.withProjectDb(source.project.id, (db) =>
    db.run(
      "UPDATE assets SET media_path = ?, media_sha256 = ?, candidate_paths_json = ? WHERE id = ?",
      rel,
      hash,
      JSON.stringify([rel]),
      asset.id,
    ),
  );
  const libRoot = path.join(root, ".aivora-shared-library");
  mkdirSync(path.join(libRoot, "assets"), { recursive: true });
  const shared = {
    id: "fixture",
    kind: "character",
    name: "共享角色",
    description: "仅作者预览的描述",
    lightingNotes: "",
    voiceId: null,
    mediaRelPath: "assets/shared.png",
    mediaSha256: hash,
    sourceProjectName: "源作品",
    tags: [],
    savedAt: "2026-01-01",
  };
  writeFileSync(path.join(libRoot, shared.mediaRelPath), png);
  writeFileSync(path.join(libRoot, "library.json"), JSON.stringify([shared]));
  const sharedFile = path.join(root, ".aivora-shared-library", shared.mediaRelPath);
  const server = new LocalMcpServer(projects);
  try {
    let status = await server.start(0, target.project.id);
    const call = async (name: string, args: Record<string, unknown>) =>
      (await (
        await fetch(status.endpointUrl!, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${status.token}`,
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name, arguments: args },
          }),
        })
      ).json()) as {
        result?: { content: Array<{ text: string }> };
        error?: { message: string };
      };

    expect((await call("list_shared_assets", {})).error?.message).toContain("尚未允许");
    await server.stop();
    status = await server.start(0, target.project.id, true);
    const listed = JSON.parse((await call("list_shared_assets", {})).result!.content[0]!.text) as {
      items: unknown[];
    };
    expect(listed.items).toEqual([
      expect.objectContaining({ id: shared.id, name: shared.name, mediaSha256: hash }),
    ]);
    expect(JSON.stringify(listed)).not.toContain("源作品");
    expect(JSON.stringify(listed)).not.toContain("仅作者预览的描述");

    const hardlink = path.join(root, ".aivora-shared-library", "assets", "extra-hardlink.png");
    linkSync(sharedFile, hardlink);
    expect(
      (
        await call("import_shared_asset_to_project", {
          projectId: target.project.id,
          sharedAssetId: shared.id,
        })
      ).error?.message,
    ).toMatch(/链接/);
    unlinkSync(hardlink);

    const manifestPath = path.join(root, ".aivora-shared-library", "library.json");
    const manifestOriginal = readFileSync(manifestPath, "utf8");
    const forged = JSON.parse(manifestOriginal) as Array<Record<string, unknown>>;
    forged[0]!.mediaRelPath = "../outside.png";
    writeFileSync(manifestPath, JSON.stringify(forged));
    expect(
      (
        await call("import_shared_asset_to_project", {
          projectId: target.project.id,
          sharedAssetId: shared.id,
        })
      ).error?.message,
    ).toMatch(/路径/);
    writeFileSync(manifestPath, manifestOriginal);

    projects.createAsset({ projectId: target.project.id, kind: "character", name: "共享角色" });
    const frozen = () => ({
      assets: projects.openProject(target.project.id).assets,
      rows: projects.withProjectDb(target.project.id, db => db.get("SELECT COUNT(*) AS n FROM mcp_change_reviews WHERE origin_project_id = ?",target.project.id)),
    });
    const beforeName = frozen();
    expect(
      (
        await call("import_shared_asset_to_project", {
          projectId: target.project.id,
          sharedAssetId: shared.id,
        })
      ).error?.message,
    ).toBe("请求已拒绝，请在桌面核对外发权限与作品状态。");
    expect(()=>proposeMcpSharedImport(projects,target.project.id,'local-case',shared.id,undefined)).toThrow(/同名/);
    expect(frozen()).toEqual(beforeName);

    const first = await call("import_shared_asset_to_project", {
      projectId: target.project.id,
      sharedAssetId: shared.id,
      targetName: "独立角色",
    });
    const draft = JSON.parse(first.result!.content[0]!.text) as { id: string };
    expect(first.result!.content[0]!.text).not.toContain("仅作者预览的描述");
    expect(server.sharedThumbnail(target.project.id, draft.id)).toMatch(/^data:image\/png;base64,/);
    renameSync(sharedFile, `${sharedFile}.old`);
    writeFileSync(sharedFile, png);
    expect(() => server.applyChange(target.project.id, draft.id)).toThrow(/替换|变化/);

    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Array<Record<string, unknown>>;
    manifest.push({
      ...manifest[0],
      id: "text-only",
      name: "纯文本角色",
      mediaRelPath: null,
      mediaSha256: null,
    });
    writeFileSync(manifestPath, JSON.stringify(manifest));

    const textOnly = await call("import_shared_asset_to_project", {
      projectId: target.project.id,
      sharedAssetId: "text-only",
      targetName: "文本角色",
    });
    const textId = (JSON.parse(textOnly.result!.content[0]!.text) as { id: string }).id;
    server.applyChange(target.project.id, textId);
    const imported = projects.openProject(target.project.id).assets.find((a) => a.name === "文本角色")!;
    expect(imported.mediaPath).toBeNull();
    server.undoChange(target.project.id, textId);
    expect(projects.openProject(target.project.id).assets.some((a) => a.id === imported.id)).toBe(
      false,
    );

    const third = await call("import_shared_asset_to_project", {
      projectId: target.project.id,
      sharedAssetId: "text-only",
      targetName: "有引用角色",
    });
    const referencedId = (JSON.parse(third.result!.content[0]!.text) as { id: string }).id;
    server.applyChange(target.project.id, referencedId);
    const used = projects.openProject(target.project.id).assets.find((a) => a.name === "有引用角色")!;
    projects.updateShot({
      projectId: target.project.id,
      shotId: target.shots[0]!.id,
      characterAssetIds: [used.id],
    });
    expect(() => server.undoChange(target.project.id, referencedId)).toThrow(/引用|变化/);
    expect(projects.openProject(target.project.id).assets.some((a) => a.id === used.id)).toBe(true);
    expect(existsSync(sharedFile)).toBe(true);
  } finally {
    await server.stop();
    projects.closeAll();
    rmSync(root, { recursive: true, force: true });
  }
});
