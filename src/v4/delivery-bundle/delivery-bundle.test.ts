import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, afterAll, describe, expect, it } from "vitest";
import { probeMedia, type MediaTools } from "../media";
import { fingerprint } from "../media/process";
import { compileSubtitles, compileVoiceTracks, type SubtitleDocument } from "../subtitles";
import { compileTimeline, setVideoTransition, type TimelineDocument } from "../timeline";
import { digest, exportDeliveryBundle, verifyDeliveryBundle, type DeliveryBundleRequest } from ".";

const tools: MediaTools = { ffmpegPath: process.env.AIVORA_V4_FFMPEG ?? "ffmpeg", ffprobePath: process.env.AIVORA_V4_FFPROBE ?? "ffprobe" };
const T = 240000;
let root: string, sourceDir: string;
const pathById = new Map<string, string>();
const assets: Array<{ id: string; sha256: string; byteLength: number; kind: string; durationTick: number }> = [];
function ff(args: string[]) {
  return execFileSync(tools.ffmpegPath, ["-hide_banner", "-loglevel", "error", ...args], { maxBuffer: 8 * 1024 * 1024 });
}
function makeVideo(path: string, color: string, frequency: number) {
  ff(["-f", "lavfi", "-i", `color=c=${color}:s=160x90:r=30:d=2`, "-f", "lavfi", "-i",
    `sine=frequency=${frequency}:sample_rate=48000:duration=2`, "-c:v", "libx264", "-threads", "1", "-pix_fmt", "yuv420p",
    "-c:a", "aac", path]);
}
function makeAudio(path: string, frequency: number, d: number) {
  ff(["-f", "lavfi", "-i", `sine=frequency=${frequency}:sample_rate=48000:duration=${d}`, "-c:a", "pcm_f32le", path]);
}
const resolver = (id: string) => {
  const value = pathById.get(id);
  if (!value) throw new Error("unexpected source");
  return value;
};
const format = { version: 1 as const, frameRate: { num: 30, den: 1 }, width: 160, height: 90 };
function timeline(videoAssetId: string, mode: "tracks" | "native"): TimelineDocument {
  const video = { id: "clip", shotId: "shot", takeId: "take", originClipId: "origin", assetId: videoAssetId,
    sourceInTick: 0, sourceOutTick: 2 * T, timelineStartTick: 0 };
  return { ...format, audioMode: mode, tracks: [{ id: "video-main", kind: "video", clips: [video] },
    ...(mode === "tracks" ? [{ id: "ambient", kind: "audio" as const, clips: [{
      id: "bg", assetId: "ambient", sourceInTick: 0, sourceOutTick: 2 * T, timelineStartTick: 0,
      audioRole: "ambience" as const, gain: .5,
    }] }] : [])] };
}
function document(language: string, videoAssetId = "video"): SubtitleDocument {
  const voice = (assetId: string) => ({ assetId, sourceInTick: 0, sourceOutTick: T / 2 });
  return { version: 1, language, lines: [{ id: "line", beatId: "beat", shotId: "shot", takeId: "take", originClipId: "origin",
    videoAssetId, sourceInTick: T / 4, sourceOutTick: 5 * T / 4, sourceText: "你好",
    variants: [{ language: "zh-CN", text: "你好", revision: 0, manual: true, voice: voice("zh-voice") },
      { language: "en-US", text: "Hello", revision: 0, manual: true, voice: voice("en-voice") },
      { language: "fr-FR", text: "Bonjour", revision: 0, manual: true }],
  }] };
}
function makeRequest(): DeliveryBundleRequest {
  const base = timeline("video", "tracks");
  const variants = ["zh-CN", "en-US"].map(language => {
    const subtitles = document(language);
    const voices = compileVoiceTracks(subtitles, compileTimeline(base), assets);
    return { language, subtitles, plan: compileTimeline({ ...base, tracks: [...base.tracks, ...voices] }) };
  });
  variants.push({ language: "fr-FR", subtitles: document("fr-FR", "video-alt"), plan: compileTimeline(timeline("video-alt", "native")) });
  return { projectId: "p", episodeId: "e", revision: 8, assets, variants };
}
function amplitude(path: string, hz: number, start = .35, seconds = .2) {
  const bytes = ff(["-ss", String(start), "-i", path, "-t", String(seconds), "-map", "0:a:0",
    "-ac", "1", "-ar", "48000", "-c:a", "pcm_f32le", "-f", "f32le", "pipe:1"]);
  let a = 0, b = 0;
  const n = bytes.length / 4;
  for (let i = 0; i < n; i++) {
    const sample = bytes.readFloatLE(i * 4);
    a += sample * Math.sin(2 * Math.PI * hz * i / 48000);
    b += sample * Math.cos(2 * Math.PI * hz * i / 48000);
  }
  return 2 * Math.hypot(a, b) / n;
}

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "v4-delivery-bundle-"));
  sourceDir = join(root, "originals"); await mkdir(sourceDir);
  for (const [id, color] of [["video", "red"], ["video-alt", "blue"]] as const) {
    const path = join(sourceDir, id + ".mp4"); makeVideo(path, color, 300); pathById.set(id, path);
  }
  for (const [id, hz, seconds] of [["ambient", 200, 2], ["zh-voice", 400, .5], ["en-voice", 600, .5]] as const) {
    const path = join(sourceDir, id + ".wav"); makeAudio(path, hz, seconds); pathById.set(id, path);
  }
  for (const [id, path] of pathById) {
    const actual = await probeMedia(path, tools);
    assets.push({ id, ...await fingerprint(path), kind: actual.kind, durationTick: actual.durationTick });
  }
}, 30000);
afterAll(async () => { if (root) await rm(root, { recursive: true, force: true }); });

describe("real portable multilingual delivery", () => {
  it("publishes actual selected-language outputs, shared picture only on decoded identity, and portable verification with sources offline", async () => {
    const request = makeRequest(), output = join(root, "delivery");
    const manifest = await exportDeliveryBundle(request, resolver, output, tools);
    const [zh, en, fr] = manifest.variants;
    expect(zh?.format.frames).toBe(60); expect(zh?.samples48k).toBe(96000);
    expect(zh?.pictureId).toBe(en?.pictureId); expect(zh?.decodedPictureSha256).toBe(en?.decodedPictureSha256);
    expect(fr?.pictureId).not.toBe(zh?.pictureId); expect(fr?.decodedPictureSha256).not.toBe(zh?.decodedPictureSha256);
    expect(manifest.pictures).toHaveLength(2);
    expect(zh?.voiceEvidence).toEqual({ declaredLines: 1, verifiedPlacements: 1, spokenContentVerified: false });
    expect(en?.voiceEvidence).toEqual(zh?.voiceEvidence);
    expect(fr?.voiceEvidence.declaredLines).toBe(0);
    expect(zh?.independentTracks.map(t => t.trackId)).toEqual(["ambient", "subtitle-voice:line"]);
    expect(fr?.nativeAudio[0]?.participation).toBe("native-mix");
    expect(fr?.independentTracks).toEqual([]); expect(fr?.cleanME).toBe(false);
    expect((await readFile(join(output, zh!.srt.path), "utf8"))).toContain("你好");
    expect((await readFile(join(output, en!.ass.path), "utf8"))).toContain("Hello");
    expect((await readFile(join(output, fr!.srt.path), "utf8"))).toContain("Bonjour");
    expect(amplitude(join(output, zh!.pcmMix.path), 400)).toBeGreaterThan(.05);
    expect(amplitude(join(output, zh!.pcmMix.path), 600)).toBeLessThan(.005);
    expect(amplitude(join(output, en!.pcmMix.path), 600)).toBeGreaterThan(.05);
    expect(amplitude(join(output, en!.pcmMix.path), 400)).toBeLessThan(.005);
    expect(amplitude(join(output, zh!.pcmMix.path), 300)).toBeLessThan(.005); // opaque native mix excluded
    expect(amplitude(join(output, fr!.pcmMix.path), 300)).toBeGreaterThan(.05); // preserved native mixture
    for (const variant of [zh!, en!]) {
      expect(amplitude(join(output, variant.independentTracks[0]!.wav.path), 200)).toBeGreaterThan(.02);
      const voiceHz = variant.language === "zh-CN" ? 400 : 600;
      expect(amplitude(join(output, variant.independentTracks[1]!.wav.path), voiceHz)).toBeGreaterThan(.05);
      expect(amplitude(join(output, variant.independentTracks[1]!.wav.path), voiceHz, .05, .1)).toBeLessThan(.005);
    }
    const wire = await readFile(join(output, "manifest.json"), "utf8");
    expect(wire).not.toContain(sourceDir); expect(wire).not.toContain(root);
    await expect(exportDeliveryBundle(request, resolver, output, tools)).rejects.toThrow("已存在");
    const moved = join(root, "moved bundle # 中文");
    await rename(output, moved); await rename(sourceDir, sourceDir + "-offline");
    try {
      expect(await verifyDeliveryBundle(moved, tools, undefined, manifest.manifestDigest)).toEqual(manifest);
      const srtPath = join(moved, zh!.srt.path);
      const original = await readFile(srtPath); const changed = Buffer.from(original);
      changed[0] = changed[0]! ^ 1; await writeFile(srtPath, changed);
      await expect(verifyDeliveryBundle(moved, tools)).rejects.toThrow("内容已变化");
      await writeFile(srtPath, original);
      const { manifestDigest: oldDigest, ...body } = manifest;
      expect(oldDigest).toBe(manifest.manifestDigest);
      const unsafe = structuredClone(body); unsafe.variants[0]!.srt.path = "../outside.srt";
      await writeFile(join(moved, "manifest.json"), JSON.stringify({ ...unsafe, manifestDigest: digest(unsafe) }));
      await expect(verifyDeliveryBundle(moved, tools)).rejects.toThrow("相对路径");
    } finally { await rename(sourceDir + "-offline", sourceDir); }
  }, 120000);

  it("rejects unsupported, wrong-language finalized voice, changed source, stale subtitles and cancellation", async () => {
    const request = makeRequest();
    const output = join(root, "rejected");
    await expect(exportDeliveryBundle({ ...request, unsupportedFeatures: ["unrepresented effect"] }, resolver, output, tools)).rejects.toThrow("未支持");
    const zh = request.variants[0]!, en = request.variants[1]!;
    const transitionDoc: TimelineDocument = {...format,audioMode:"native",tracks:[{id:"v",kind:"video",clips:[{id:"a",assetId:"video",sourceInTick:0,sourceOutTick:T,timelineStartTick:0},{id:"b",assetId:"video-alt",sourceInTick:T/2,sourceOutTick:3*T/2,timelineStartTick:T}]}]};
    const transitionPlan = compileTimeline(setVideoTransition(transitionDoc,"v","b",{kind:"dissolve",frames:5}));
    await expect(exportDeliveryBundle({...request,variants:[{...zh,plan:transitionPlan}]},resolver,output,tools)).rejects.toThrow("叠化");
    expect(compileSubtitles(zh.subtitles, en.plan).cues).toHaveLength(1);
    await expect(exportDeliveryBundle({ ...request, variants: [{ ...zh, plan: en.plan }] }, resolver, output, tools)).rejects.toThrow();
    await expect(stat(output)).rejects.toMatchObject({ code: "ENOENT" });
    const altered = join(root, "altered.mp4");
    const bytes = await readFile(resolver("video"));
    bytes[bytes.length - 1] = bytes.at(-1)! ^ 1;
    await writeFile(altered, bytes);
    await expect(exportDeliveryBundle(request, id => id === "video" ? altered : resolver(id), output, tools)).rejects.toThrow("内容已变化");
    await expect(stat(output)).rejects.toMatchObject({ code: "ENOENT" });
    const controller = new AbortController(); controller.abort();
    await expect(exportDeliveryBundle(request, resolver, output, tools, controller.signal)).rejects.toThrow("取消");
    await expect(stat(output)).rejects.toMatchObject({ code: "ENOENT" });
  }, 60000);
});
