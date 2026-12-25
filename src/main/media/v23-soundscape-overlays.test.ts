import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildDefaultOverlayCard } from "../../shared/soundscape";
import { LocalMcpServer } from "../mcp/local-mcp-server";
import { ProjectStore } from "../storage/project-store";
import { SharedAssetLibrary } from "../storage/shared-asset-library";
import { probeFfmpegStatus, runMediaBinary } from "./ffmpeg-locator";
import { buildAssFilterArg, resolveBundledFontInfo } from "./font-locator";
import { buildEpisodeOverlayAssEvents, compileOverlayCardToAssEvents, hexToAssBgr } from "./overlay-ass";
import { mixEpisodeSoundscapeLayer } from "./soundscape-composer";
import { buildKaraokeAssText, generateSubtitles } from "./subtitles";

const tempDirs: string[] = [];
const openStores: ProjectStore[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}
function makeStore(wsRoot: string): ProjectStore {
  const s = new ProjectStore(wsRoot);
  openStores.push(s);
  return s;
}

afterEach(() => {
  while (openStores.length > 0) {
    openStores.pop()!.closeAll();
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("v2.3.0 C2 — Viral Karaoke Subtitles & 2D Comic Packaging Overlays", () => {
  it("generates weighted ASS \\kf karaoke tags and compiles all 4 2D packaging presets for 16:9 and 9:16", () => {
    const kLine = buildKaraokeAssText(["系统已觉醒，逆天改命！"], 2.5);
    expect(kLine).toContain("{\\kf");
    expect(kLine).toContain("系");
    expect(kLine).toContain("！");

    expect(hexToAssBgr("#38bdf8")).toBe("&H00F8BD38&");

    const fontFamily = resolveBundledFontInfo().fontFamily;
    for (const ratio of ["16:9", "9:16"] as const) {
      for (const preset of ["system_panel", "character_card", "chapter_title", "cliffhanger_outro"] as const) {
        const events = compileOverlayCardToAssEvents({
          card: buildDefaultOverlayCard(preset),
          startSec: 0.2,
          endSec: 2.6,
          aspectRatio: ratio,
          fontFamily,
        });
        expect(events.length).toBeGreaterThanOrEqual(4);
        expect(events.some((e) => e.includes("\\p1"))).toBe(true);
        expect(events.some((e) => e.includes("\\fad("))).toBe(true);
      }
    }
  });

  it("burns karaoke subtitles + system_panel 2D card via real bundled FFmpeg libass with visible pixel output", async () => {
    const ff = await probeFfmpegStatus();
    expect(ff.available).toBe(true);
    const dir = makeTempDir("aivora-v23-overlay-");
    const fontInfo = resolveBundledFontInfo();

    const overlayEvents = compileOverlayCardToAssEvents({
      card: buildDefaultOverlayCard("system_panel", {
        title: "【系统提示】宿命觉醒",
        subtitle: "战力 +9999 · 隐藏剧情开启",
      }),
      startSec: 0,
      endSec: 1.5,
      aspectRatio: "16:9",
      fontFamily: fontInfo.fontFamily,
    });

    const subs = generateSubtitles(
      [{ shotId: "s1", start: 0, end: 1.5, speaker: "林晚", text: "系统已觉醒，现在开始反击！" }],
      { aspectRatio: "16:9", style: "karaoke", fontFamily: fontInfo.fontFamily, extraAssEvents: overlayEvents },
    );
    expect(subs.hasAssEvents).toBe(true);
    expect(subs.ass).toContain("&H0012D4FF,&H00FFFFFF");
    expect(subs.ass).toContain("{\\kf");
    writeFileSync(path.join(dir, "captions.ass"), subs.ass, "utf8");

    const outPng = path.join(dir, "frame_burned.png");
    await runMediaBinary(
      ff.ffmpegPath!,
      [
        "-hide_banner", "-nostdin", "-y", "-v", "error",
        "-f", "lavfi", "-i", "color=c=0x050505:s=1920x1080:d=1.2",
        "-ss", "0.6",
        "-vf", buildAssFilterArg("captions.ass"),
        "-frames:v", "1",
        outPng,
      ],
      { cwd: dir },
    );
    expect(existsSync(outPng)).toBe(true);
    // A pure black 1920x1080 PNG compresses to ~5KB; a burned-in 2D panel + CJK karaoke text is much larger
    expect(readFileSync(outPng).length).toBeGreaterThan(20_000);
  });
});

describe("v2.3.0 C1 — 4-Layer Soundscape Composer (Ambience + In-Shot Action SFX)", () => {
  it("renders rain_night ambience bed + timestamped sword & thunder action SFX into MP4 with audible energy", async () => {
    const ff = await probeFfmpegStatus();
    expect(ff.available).toBe(true);
    const wsRoot = makeTempDir("aivora-v23-sc-ws-");
    const store = makeStore(wsRoot);
    const ws = store.openDemoProject();
    const ep = ws.episodes[0]!;
    const shots = ws.shots.filter((s) => s.episodeId === ep.id).sort((a, b) => a.orderIndex - b.orderIndex);
    const scratchDir = makeTempDir("aivora-v23-sc-scratch-");

    // Create a silent 3.0s source MP4
    const baseMp4 = "base_silent.mp4";
    await runMediaBinary(
      ff.ffmpegPath!,
      [
        "-hide_banner", "-nostdin", "-y", "-v", "error",
        "-f", "lavfi", "-i", "color=c=0x101820:s=640x360:r=30:d=3",
        "-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo:d=3",
        "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", baseMp4,
      ],
      { cwd: scratchDir },
    );

    const moddedWs = {
      ...ws,
      episodes: ws.episodes.map((e) =>
        e.id === ep.id ? { ...e, ambiencePreset: "rain_night" as const, ambienceVolumeDb: -22 } : e,
      ),
    };
    const moddedShots = shots.slice(0, 1).map((s) => ({
      ...s,
      actionSfxCues: [
        { id: "c1", kind: "sword" as const, offsetSec: 0.4, volumeDb: -6 },
        { id: "c2", kind: "thunder" as const, offsetSec: 1.2, volumeDb: -6 },
      ],
    }));

    const res = await mixEpisodeSoundscapeLayer({
      workspace: moddedWs,
      episodeId: ep.id,
      epShots: moddedShots,
      shotWindows: [{ startSec: 0, endSec: 3.0 }],
      duckWindows: [{ start: 0.2, end: 1.0 }],
      totalDurationSec: 3.0,
      scratchDir,
      sourceVideoFile: baseMp4,
      ffmpegPath: ff.ffmpegPath!,
      run: (bin, args, opts) => runMediaBinary(bin, args, opts),
    });

    expect(res.hasAmbience).toBe(true);
    expect(res.actionSfxCount).toBe(2);
    const outAbs = path.join(scratchDir, res.outputVideoFile);
    expect(existsSync(outAbs)).toBe(true);

    const { stderr } = await runMediaBinary(ff.ffmpegPath!, [
      "-hide_banner", "-nostdin", "-i", outAbs, "-af", "volumedetect", "-f", "null", "-",
    ]);
    const meanMatch = /mean_volume:\s*([-\d.]+)\s*dB/.exec(stderr);
    expect(meanMatch).not.toBeNull();
    expect(Number(meanMatch![1])).toBeGreaterThan(-45);

    // Also verify buildEpisodeOverlayAssEvents collects overlays cleanly
    const overlayEvs = buildEpisodeOverlayAssEvents({
      epShots: moddedShots.map((s) => ({ ...s, overlayCard: buildDefaultOverlayCard("character_card") })),
      shotWindows: [{ startSec: 0, endSec: 3.0 }],
      aspectRatio: "16:9",
      fontFamily: "Noto Sans CJK SC",
    });
    expect(overlayEvs.length).toBeGreaterThanOrEqual(4);
  });
});

describe("v2.3.0 C3 & C4 — Cross-Project Shared Asset Library & Controlled Localhost MCP Server", () => {
  it("promotes a character asset to the shared library and imports an isolated locked copy into a second project", async () => {
    const wsRoot = makeTempDir("aivora-v23-lib-");
    const store = makeStore(wsRoot);
    const lib = new SharedAssetLibrary(store);

    const p1 = store.openDemoProject();
    const char1 = p1.assets.find((a) => a.kind === "character")!;
    const p2 = store.createProject({ name: "晚照书店 · 第二季", aspectRatio: "9:16" });

    // Create a real raster PNG on p1's character asset
    const pngPath = path.join(p1.dirPath, "assets", "hero_turnaround.png");
    mkdirSync(path.dirname(pngPath), { recursive: true });
    writeFileSync(
      pngPath,
      Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64"),
    );
    store.importAssetImageFromPath({ projectId: p1.project.id, assetId: char1.id, sourceFilePath: pngPath });

    const saved = lib.saveFromProject({ projectId: p1.project.id, assetId: char1.id, tags: ["女主", "三视图"] });
    expect(saved.item.previewDataUrl).toContain("data:image/png;base64,");
    expect(lib.list()).toHaveLength(1);

    const imported = lib.importIntoProject({ projectId: p2.project.id, sharedAssetId: saved.item.id });
    const importedAsset = imported.workspace.assets.find((a) => a.id === imported.assetId)!;
    expect(importedAsset.name).toBe(char1.name);
    expect(importedAsset.lockedRef).toBe(true);
    expect(importedAsset.mediaPath?.startsWith("assets/")).toBe(true);
    expect(existsSync(path.join(p2.dirPath, importedAsset.mediaPath!))).toBe(true);

    const del = lib.delete(saved.item.id);
    expect(del.ok).toBe(true);
    expect(lib.list()).toHaveLength(0);
  });

  it("enforces Bearer auth on 127.0.0.1 MCP server, executes allowlisted tools, and triggers live UI mutation callback", async () => {
    const wsRoot = makeTempDir("aivora-v23-mcp-");
    const store = makeStore(wsRoot);
    const demo = store.openDemoProject();
    const mutated: string[] = [];
    const server = new LocalMcpServer(store, (pid) => mutated.push(pid));

    const st = await server.start(0, demo.project.id);
    expect(st.running).toBe(true);
    expect(st.host).toBe("127.0.0.1");
    expect(st.endpointUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
    expect(st.token).toMatch(/^aivora_mcp_/);

    try {
      // 1. Health endpoint ok
      const health = await fetch(`http://127.0.0.1:${st.port}/health`);
      expect(health.status).toBe(200);

      // 2. Unauthorized request MUST fail 401
      const unauth = await fetch(st.endpointUrl!, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
      expect(unauth.status).toBe(401);

      const authHeaders = {
        "Content-Type": "application/json",
        Authorization: `Bearer ${st.token}`,
      };

      // 3. tools/list returns strictly 8 safe tools
      const listResp = (await (
        await fetch(st.endpointUrl!, {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
        })
      ).json()) as { result: { tools: Array<{ name: string }> } };
      expect(listResp.result.tools).toHaveLength(8);
      expect(listResp.result.tools.some((t) => t.name === "update_shot_edit")).toBe(true);

      // 4. An external edit is only a preview until the desktop author approves it.
      const shot0 = demo.shots[0]!;
      const callResp = (await (
        await fetch(st.endpointUrl!, {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 3,
            method: "tools/call",
            params: {
              name: "update_shot_edit",
              arguments: {
                projectId: demo.project.id,
                shotId: shot0.id,
                overlayCard: buildDefaultOverlayCard("system_panel", { title: "MCP 协同注入测试" }),
                actionSfxCues: [{ id: "m1", kind: "sword", offsetSec: 0.5, volumeDb: -8 }],
              },
            },
          }),
        })
      ).json()) as { result?: { content: Array<{ text: string }> }; error?: unknown };
      expect(callResp.error).toBeUndefined();
      expect(mutated).toEqual([]);
      expect(store.openProject(demo.project.id).shots.find((s) => s.id === shot0.id)!.overlayCard).toEqual(shot0.overlayCard);
      const proposal = JSON.parse(callResp.result!.content[0]!.text) as { id: string };
      server.applyChange(demo.project.id, proposal.id);
      expect(mutated).toContain(demo.project.id);
      const reloaded = store.openProject(demo.project.id);
      const updatedShot = reloaded.shots.find((s) => s.id === shot0.id)!;
      expect(updatedShot.overlayCard?.title).toBe("MCP 协同注入测试");
      expect(updatedShot.actionSfxCues?.[0]?.kind).toBe("sword");
      server.undoChange(demo.project.id, proposal.id);
      expect(store.openProject(demo.project.id).shots.find((s) => s.id === shot0.id)!.overlayCard).toEqual(shot0.overlayCard);

      // 5. Audit log recorded auth denial + valid calls
      const postStatus = server.getStatus();
      expect(postStatus.auditLog.some((e) => e.method === "auth/denied" && !e.ok)).toBe(true);
      expect(postStatus.auditLog.some((e) => e.toolName === "update_shot_edit" && e.ok)).toBe(true);
    } finally {
      const stopped = await server.stop();
      expect(stopped.running).toBe(false);
    }
  });
});
