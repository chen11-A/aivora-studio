import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rename, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createProject } from "../core";
import { proposeDirector } from "../director";
import {
  LowResPreviewProxyCache,
  canStreamCopySingleSpan,
  importMedia,
  probeHardwareH264Encoder,
  probeMedia,
  renderTitleCardPng,
  type MediaTools,
} from "../media";
import { compileOverlay, type OverlayDocument } from "../overlay/domain";
import { prepareProseOutline } from "../story/prose-analyzer";
import { compileSubtitles, type SubtitleDocument } from "../subtitles";
import {
  appendAudioClip,
  compileTimeline,
  removeAudioClip,
  setAudioGain,
  setVideoTransition,
  trimClip,
  type TimelineDocument,
} from "../timeline";
import { initialStage } from "../ui/stage-draft";
import { exportMultiNleHandoffPackage, verifyMultiNleHandoffPackage } from "./nle-handoff";

const tools: MediaTools = {
  ffmpegPath: process.env.AIVORA_FFMPEG_PATH || process.env.FFMPEG_PATH || "ffmpeg",
  ffprobePath: process.env.AIVORA_FFPROBE_PATH || process.env.FFPROBE_PATH || "ffprobe",
};

function runFf(args: string[]): void {
  const res = spawnSync(
    tools.ffmpegPath,
    ["-hide_banner", "-nostdin", "-v", "error", "-threads", "1", "-filter_threads", "1", ...args],
    { windowsHide: true },
  );
  if (res.status !== 0) throw res.error ?? new Error(res.stderr.toString());
}

describe("Step 5: Script-Driven 3D Stage, Proxy/HW Media & Multi-NLE Baked Handoff", () => {
  let root = "";
  let v1Path = "";
  let v2Path = "";
  let ambPath = "";

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "aivora-step5-"));
    v1Path = join(root, "clip-1.mp4");
    v2Path = join(root, "clip-2.mp4");
    ambPath = join(root, "ambience.wav");
    runFf([
      "-f", "lavfi", "-i", "testsrc2=s=160x90:r=30:d=1.5",
      "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=1.5",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", v1Path,
    ]);
    runFf([
      "-f", "lavfi", "-i", "testsrc2=s=160x90:r=30:d=1.5",
      "-f", "lavfi", "-i", "sine=frequency=660:sample_rate=48000:duration=1.5",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", v2Path,
    ]);
    runFf([
      "-f", "lavfi", "-i", "sine=frequency=220:sample_rate=48000:duration=2.0",
      "-c:a", "pcm_s16le", ambPath,
    ]);
  }, 30_000);

  afterAll(async () => {
    if (root) await rm(root, { recursive: true, force: true });
  });

  it("derives multi-keyframe 3D character/prop blocking, architectural landmarks, and a 3-camera rig from script beats", () => {
    const projDir = join(root, "proj-stage");
    const baseTimeline: TimelineDocument = {
      version: 1,
      frameRate: { num: 30, den: 1 },
      width: 160,
      height: 90,
      audioMode: "native",
      tracks: [{ id: "video-main", kind: "video", clips: [] }],
    };
    const scriptText = [
      "场景：晚照书店·夜",
      "林晚推门走进书店，抖落肩上的雨水。",
      "林晚走到柜台前拿起黄铜钥匙。",
      "林晚：“陈伯，旧书库的门还没锁？”",
      "陈伯转身走近柜台，接过钥匙放下。",
    ].join("\n");
    const repo = createProject(projDir, {
      title: "晚照书店3D调度",
      scriptText,
      timeline: baseTimeline,
      episodes: [{ id: "ep-1", title: "第 1 集" }],
    });
    try {
      let counter = 0;
      const nextId = () => `id-${++counter}`;
      const { outline } = prepareProseOutline(repo.snapshot().project.scriptText, repo.snapshot().film.scriptRevision, "ep-1", nextId);
      repo.execute({ expectedRevision: repo.snapshot().revision, operationId: "op-outline", command: { type: "setFilmOutline", outline } });
      const proposal = proposeDirector(outline, { id: "prop-1", frameRate: { num: 30, den: 1 } });
      repo.execute({ expectedRevision: repo.snapshot().revision, operationId: "op-prop", command: { type: "addDirectorProposal", proposal } });
      repo.execute({ expectedRevision: repo.snapshot().revision, operationId: "op-adopt", command: { type: "adoptDirectorProposal", proposalId: proposal.id } });

      const snap = repo.snapshot();
      const sceneId = outline.scenes[0]!.id;
      const { stage } = initialStage(snap, sceneId, nextId);

      expect(stage.cameras).toHaveLength(3);
      expect(stage.cameras[0]!.name).toBe("场次主机位");
      expect(stage.cameras[0]!.keyframes[0]!.position[0]).toBe(5);
      expect(stage.landmarks.some((l) => l.name.includes("书架"))).toBe(true);
      expect(stage.objects.length).toBeGreaterThanOrEqual(2);
      expect(stage.objects.some((o) => o.keyframes.length >= 2)).toBe(true);
    } finally {
      repo.close();
    }
  });

  it("supports hardware encoder probe fallback, stream-copy gate, LRU 360p proxy eviction, title-card PNG, and independent audio trim/gain/delete", async () => {
    const encoder = await probeHardwareH264Encoder(tools, { forceRefresh: true });
    expect(encoder.codec.length).toBeGreaterThan(0);
    expect(encoder.args).toContain("-pix_fmt");

    const v1Probe = await probeMedia(v1Path, tools);
    const singlePlan = compileTimeline({
      version: 1,
      frameRate: { num: 30, den: 1 },
      width: 160,
      height: 90,
      audioMode: "native",
      tracks: [{
        id: "V1",
        kind: "video",
        clips: [{ id: "c1", assetId: "v1", sourceInTick: 0, sourceOutTick: v1Probe.durationTick, timelineStartTick: 0 }],
      }],
    });
    expect(canStreamCopySingleSpan(singlePlan, v1Probe)).toBe(true);
    const trimmedPlan = compileTimeline({
      version: 1,
      frameRate: { num: 30, den: 1 },
      width: 160,
      height: 90,
      audioMode: "native",
      tracks: [{
        id: "V1",
        kind: "video",
        clips: [{ id: "c1", assetId: "v1", sourceInTick: 8000, sourceOutTick: v1Probe.durationTick, timelineStartTick: 0 }],
      }],
    });
    expect(canStreamCopySingleSpan(trimmedPlan, v1Probe)).toBe(false);

    // LRU 360p proxy cache
    const projMediaDir = join(root, "media-cas");
    await mkdir(projMediaDir, { recursive: true });
    const imported1 = await importMedia(v1Path, projMediaDir, tools);
    const imported2 = await importMedia(v2Path, projMediaDir, tools);
    const proxyDir = join(root, "proxies");
    const firstCache = new LowResPreviewProxyCache({ cacheRoot: proxyDir, maxTotalBytes: 10 * 1024 * 1024 });
    const p1 = await firstCache.getOrCreateProxy(v1Path, imported1.sha256, tools);
    const p1Hit = await firstCache.getOrCreateProxy(v1Path, imported1.sha256, tools);
    expect(p1Hit).toBe(p1);
    const p1Size = (await stat(p1)).size;
    await firstCache.clear();

    // Constrained budget forces LRU eviction of older proxy while keeping original source untouched
    const tightCache = new LowResPreviewProxyCache({ cacheRoot: proxyDir, maxTotalBytes: p1Size + 128 });
    const firstProxy = await tightCache.getOrCreateProxy(v1Path, imported1.sha256, tools);
    await new Promise((r) => setTimeout(r, 15));
    const secondProxy = await tightCache.getOrCreateProxy(v2Path, imported2.sha256, tools);
    expect((await stat(secondProxy)).isFile()).toBe(true);
    expect(tightCache.entryCount).toBe(1);
    await expect(stat(firstProxy)).rejects.toMatchObject({ code: "ENOENT" });
    expect((await stat(v1Path)).isFile()).toBe(true);

    // Title card PNG generation
    const cardPath = join(root, "title-card.png");
    const card = await renderTitleCardPng(
      { title: "林晚 · 晚照书店店主", subtitle: "第一场 · 夜雨归人", style: "lower-third", width: 320, height: 80 },
      cardPath,
      tools,
    );
    expect(card.byteLength).toBeGreaterThan(200);
    const cardProbe = await probeMedia(card.path, tools);
    expect(cardProbe.kind).toBe("image");
    expect(cardProbe.image).toMatchObject({ width: 320, height: 80 });

    // Independent audio trim, gain, and remove
    let doc: TimelineDocument = {
      version: 1,
      frameRate: { num: 30, den: 1 },
      width: 160,
      height: 90,
      audioMode: "mixed",
      tracks: [{
        id: "V1",
        kind: "video",
        clips: [{
          id: "c1",
          assetId: "v1",
          sourceInTick: 0,
          sourceOutTick: 240_000,
          timelineStartTick: 0,
          audio: { participation: "native-mix", gain: 1 },
        }],
      }],
    };
    doc = appendAudioClip(doc, "A1", {
      id: "a-clip-1",
      assetId: "amb",
      sourceInTick: 0,
      sourceOutTick: 200_000,
      timelineStartTick: 0,
      audioRole: "ambience",
      gain: 1,
    });
    doc = trimClip(doc, "A1", "a-clip-1", 20_000, 160_000);
    doc = setAudioGain(doc, "A1", "a-clip-1", 0.65);
    const compiled = compileTimeline(doc);
    expect(compiled.audioSpans[0]).toMatchObject({ sourceInTick: 20_000, sourceOutTick: 160_000, gain: 0.65 });
    doc = removeAudioClip(doc, "A1", "a-clip-1");
    expect(doc.tracks.filter((t) => t.kind === "audio")).toHaveLength(0);
  }, 30_000);

  it("exports self-contained Multi-NLE handoff package with local baking when dissolve, mixed audio, V2 title-card, and subtitles are active", async () => {
    const cardPath = join(root, "handoff-card.png");
    const cardRender = await renderTitleCardPng({ title: "第一集 · 晚照微光", style: "lower-third", width: 120, height: 48 }, cardPath, tools);
    const mediaMap = new Map<string, string>([
      ["v1", v1Path],
      ["v2", v2Path],
      ["amb", ambPath],
      ["card", cardPath],
    ]);
    const resolver = (id: string) => {
      const found = mediaMap.get(id);
      if (!found) throw new Error(`missing ${id}`);
      return found;
    };

    let timeline: TimelineDocument = {
      version: 1,
      frameRate: { num: 30, den: 1 },
      width: 160,
      height: 90,
      audioMode: "mixed",
      tracks: [{
        id: "V1",
        kind: "video",
        clips: [
          { id: "shot-1", assetId: "v1", sourceInTick: 0, sourceOutTick: 240_000, timelineStartTick: 0, audio: { participation: "native-mix", gain: 1 } },
          { id: "shot-2", assetId: "v2", sourceInTick: 60_000, sourceOutTick: 300_000, timelineStartTick: 240_000, audio: { participation: "native-mix", gain: 1 } },
        ],
      }],
    };
    timeline = setVideoTransition(timeline, "V1", "shot-2", { kind: "dissolve", frames: 5 });
    timeline = appendAudioClip(timeline, "A-Amb", {
      id: "amb-1",
      assetId: "amb",
      sourceInTick: 0,
      sourceOutTick: 300_000,
      timelineStartTick: 40_000,
      audioRole: "ambience",
      gain: 0.5,
    });
    const plan = compileTimeline(timeline);

    const overlayDoc: OverlayDocument = {
      version: 1,
      clips: [{
        id: "ov-card",
        assetId: "card",
        sha256: cardRender.sha256,
        kind: "still",
        sourceInTick: 0,
        sourceOutTick: 0,
        timelineStartTick: 0,
        timelineEndTick: 160_000,
        width: 0.5,
        height: 0.3,
        keyframes: [{ frameOffset: 0, x: 0.08, y: 0.65, opacity: 0.95 }],
      }],
    };
    const overlay = compileOverlay(overlayDoc, plan);

    const subDoc: SubtitleDocument = {
      version: 1,
      language: "zh-CN",
      lines: [{
        id: "line-1",
        beatId: "beat-1",
        shotId: "shot-1",
        originClipId: "shot-1",
        videoAssetId: "v1",
        sourceInTick: 0,
        sourceOutTick: 180_000,
        sourceText: "旧书库的灯还亮着。",
        variants: [{ language: "zh-CN", text: "旧书库的灯还亮着。", revision: 1, manual: true }],
      }],
    };
    const subPlan = compileSubtitles(subDoc, plan);
    const fontPath = resolve("resources/fonts/NotoSansCJK-Regular.ttc");

    const handoffOut = join(root, "AIVORA-OTIO-multi-baked");
    const result = await exportMultiNleHandoffPackage(
      plan,
      resolver,
      handoffOut,
      tools,
      {
        name: "晚照微光第一集",
        revision: 9,
        purpose: "production",
        format: "all",
        renderOptions: {
          overlay,
          subtitles: { plan: subPlan, fontPath, fontName: "Noto Sans CJK SC" },
        },
      },
    );

    expect(result.baked).toBe(true);
    expect(result.receivingClient).toBe("not-tested");
    expect(result.bakedEffects).toEqual(
      expect.arrayContaining(["叠化转场", "多轨原声与独立音轨混音", "独立音轨增益调整", "V2 叠加画中画/名条", "烧录字幕与逐词高亮"]),
    );
    expect(result.files).toEqual(
      expect.arrayContaining([
        "timeline.otio",
        "timeline.fcpxml",
        "timeline.premiere.xml",
        "draft_content.json",
        "draft_meta_info.json",
        "subtitles.srt",
        "BAKED_NOTES.md",
      ]),
    );

    const relocated = join(root, "搬迁目录-离线验收");
    await rename(handoffOut, relocated);
    for (const p of mediaMap.values()) await rename(p, `${p}.offline`);
    try {
      const verified = await verifyMultiNleHandoffPackage(relocated);
      expect(verified.baked).toBe(true);
      const fcpxml = await readFile(join(relocated, "timeline.fcpxml"), "utf8");
      const premiere = await readFile(join(relocated, "timeline.premiere.xml"), "utf8");
      const jianying = JSON.parse(await readFile(join(relocated, "draft_content.json"), "utf8")) as {
        tracks: { type: string }[];
        materials: { videos: { path: string }[] };
      };
      const notes = await readFile(join(relocated, "BAKED_NOTES.md"), "utf8");
      expect(fcpxml).toContain("<fcpxml version=\"1.10\">");
      expect(fcpxml).toContain("src=\"./media/");
      expect(fcpxml).not.toContain(root);
      expect(premiere).toContain("<xmeml version=\"5\">");
      expect(premiere).toContain("<pathurl>./media/");
      expect(premiere).not.toContain(root);
      expect(jianying.materials.videos[0]!.path).toMatch(/^\.\/media\/[a-f0-9]{64}\.mp4$/);
      expect(jianying.tracks.map((t) => t.type)).not.toContain("text");
      expect(JSON.parse(await readFile(join(relocated,"subtitles.source.json"),"utf8"))).toMatchObject({
        mode:"burned-in",cues:subPlan.cues.map(({lineId,startTick,endTick})=>({lineId,startTick,endTick})),
      });
      expect(notes).toContain("receivingClient: not-tested");
    } finally {
      for (const p of mediaMap.values()) await rename(`${p}.offline`, p);
    }
  }, 45_000);
});
