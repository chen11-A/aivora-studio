import { mkdtemp, mkdir, readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { compileDialogueDucking, compileTimeline, DUCK_AMPLITUDE, setDialogueDucking, type TimelineDocument } from "../timeline";
import { exportMp4, importMedia, renderPcm, renderIndependentStem } from "./index";
import type { ImportedMedia, MediaTools } from "./types";
import { createProject, openProject } from "../core";
import { validateMcpTimeline } from "../mcp/scope";

const tools: MediaTools = {
  ffmpegPath: process.env.AIVORA_FFMPEG_PATH || process.env.FFMPEG_PATH || "ffmpeg",
  ffprobePath: process.env.AIVORA_FFPROBE_PATH || process.env.FFPROBE_PATH || "ffprobe",
};
let root: string, project: string;
let a: ImportedMedia, b: ImportedMedia, combined: ImportedMedia, voice: ImportedMedia, effect: ImportedMedia, bed: ImportedMedia, voice2: ImportedMedia;
const inventory = new Map<string, ImportedMedia>();
function ffmpeg(args: string[]): Buffer {
  const result = spawnSync(tools.ffmpegPath, [
    "-hide_banner", "-nostdin", "-v", "error", "-threads", "1", "-filter_threads", "1", ...args,
  ], { maxBuffer: 32 * 1024 * 1024, windowsHide: true });
  if (result.status !== 0) throw result.error ?? new Error(result.stderr.toString());
  return result.stdout;
}
const stereo = (expr: string, duration: number) => `aevalsrc=${expr}|${expr}:s=48000:d=${duration}:c=stereo`;
const pulse = (start: number, end: number, amplitude: number) => `if(between(n\\,${start}\\,${end})\\,${amplitude}\\,0)`;
function makeVideo(path: string, color: string, expr: string, offset = 0): void {
  ffmpeg(["-f", "lavfi", "-i", `color=c=${color}:s=32x32:r=30:d=4`,
    ...(offset ? ["-itsoffset", String(offset)] : []), "-f", "lavfi", "-i", stereo(expr, 4 - offset),
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "pcm_f32le", path]);
}
function makeAudio(path: string, expr: string, duration=1): void {
  ffmpeg(["-f", "lavfi", "-i", stereo(expr, duration), "-c:a", "pcm_f32le", path]);
}
function assetPath(id: string): string {
  const asset = inventory.get(id);
  if (!asset) throw new Error("missing media fixture");
  return join(project, asset.relativePath);
}
const seconds = (s: number) => Math.round(s * 240000);
const samples = (s: number) => s * 5;
function avClip(id: string, asset: ImportedMedia, start: number, participation: "native-mix" | "clean-ambient" | "replace" | "mute", gain = 1) {
  return { id, assetId: asset.id, sourceInTick: seconds(1), sourceOutTick: seconds(3),
    timelineStartTick: seconds(start), audio: { participation, gain } };
}
function sound(id: string, asset: ImportedMedia, sourceStart: number, length: number, start: number, audioRole: "dialogue" | "ambience" | "sfx", gain: number) {
  return { id, assetId: asset.id, sourceInTick: samples(sourceStart), sourceOutTick: samples(sourceStart + length),
    timelineStartTick: samples(start), audioRole, gain };
}
function mixedDoc(): TimelineDocument {
  return {
    version: 1, frameRate: { num: 30, den: 1 }, width: 32, height: 32, audioMode: "mixed",
    tracks: [
      { id: "v", kind: "video", clips: [avClip("a", a, 0, "clean-ambient", 0.5), avClip("b", b, 2, "clean-ambient", 0.5)] },
      { id: "lead-tail", kind: "audio", clips: [
        // B audio leads the visual hard cut by 0.25 seconds; A extends after it.
        sound("b-prelap", b, 36000, 12000, 84000, "ambience", 0.5),
        sound("a-tail", a, 144000, 12000, 96000, "ambience", 0.5),
      ] },
      { id: "voice", kind: "audio", clips: [sound("voice", voice, 0, 1000, 95900, "dialogue", 0.75)] },
      { id: "effect", kind: "audio", clips: [sound("effect", effect, 0, 1000, 96300, "sfx", 0.5)] },
    ],
  };
}
function decodePcm(path: string): Buffer {
  return ffmpeg(["-i", path, "-map", "0:a", "-c:a", "pcm_f32le", "-ar", "48000", "-ac", "2", "-f", "f32le", "pipe:1"]);
}
function expectSample(pcm: Buffer, sample: number, expected: number): void {
  for (let channel = 0; channel < 2; channel++) expect(pcm.readFloatLE(sample * 8 + channel * 4)).toBeCloseTo(expected, 5);
}

describe("Phase 2 mixed audio actual sample evidence", () => {
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "aivora-p2-mix-")); project = join(root, "project"); await mkdir(project);
    const ap = join(root, "ambient-A.mov"), bp = join(root, "ambient-B-offset.mov"), mp = join(root, "known-mixed-voice.mov");
    const vp = join(root, "voice-marker.wav"), ep = join(root, "effect-marker.wav");
    // Original static image/color and non-musical rectangular PCM marker signals.
    // B starts +0.2s relative to picture. Its marker is at source-picture 0.8s
    // and must be heard only in the pre-lap, not moved to 0.6s by audio-local time.
    makeVideo(ap, "red", "0.08");
    makeVideo(bp, "blue", "0.12+" + pulse(28800, 28849, 0.2), 0.2);
    makeVideo(mp, "green", "0.04+" + pulse(48300, 48399, 0.4));
    makeAudio(vp, pulse(100, 199, 0.4)); makeAudio(ep, pulse(50, 99, 0.2));
    const bedPath=join(root,"diagnostic-bed.wav"), voice2Path=join(root,"second-dialogue-marker.wav");
    makeAudio(bedPath,"0.1",4); makeAudio(voice2Path,"0.02");
    bed=await importMedia(bedPath,project,tools); voice2=await importMedia(voice2Path,project,tools);
    a = await importMedia(ap, project, tools); b = await importMedia(bp, project, tools);
    combined = await importMedia(mp, project, tools); voice = await importMedia(vp, project, tools);
    effect = await importMedia(ep, project, tools);
    for (const asset of [a, b, combined, voice, effect, bed, voice2]) inventory.set(asset.id, asset);
    expect(b.probe.audio?.startTick).toBe(seconds(0.2));
  }, 30000);
  afterAll(async () => { if (root) await rm(root, { recursive: true, force: true }); });

  it("renders exact gain, B pre-lap and A tail, cross-cut independent voice/SFX onsets", async () => {
    const plan = compileTimeline(mixedDoc());
    const path = join(root, "working-master.wav");
    const result = await renderPcm(plan, assetPath, path, tools);
    expect(result.probe.durationTick).toBe(seconds(4));
    const pcm = decodePcm(path);
    expect(pcm.length).toBe(192000 * 8);
    // A gain 0.5 -> .04, B gain 0.5 -> .06; overlaps add precisely.
    for (const [sample, value] of [
      [0, .04], [83999, .04], [84000, .10],
      [86399, .10], [86400, .20], [86449, .20], [86450, .10],
      [95999, .10], [96000, .40], [96099, .40], [96100, .10],
      [96349, .10], [96350, .20], [96399, .20], [96400, .10],
      [107999, .10], [108000, .06], [191999, .06],
    ] as const) expectSample(pcm, sample, value);
    // Same graph feeds AAC, but AAC is not a sample-equality oracle.
    const mp4 = join(root, "delivery.mp4");
    const delivery = await exportMp4(plan, assetPath, mp4, tools);
    expect(delivery.probe.video?.frameCount).toBe(120);
    expect(delivery.probe.audio?.durationTick).toBe(seconds(4));
    const actual = decodePcm(mp4);
    expect(actual.length).toBeGreaterThanOrEqual(pcm.length);
    expect(actual.length).toBeLessThanOrEqual(pcm.length + 1024 * 8);
    let localPeak = 0;
    for (let sample = 95800; sample < 96200; sample++) localPeak = Math.max(localPeak, Math.abs(actual.readFloatLE(sample * 8)));
    expect(localPeak).toBeGreaterThan(0.15);
    await expect(renderPcm(plan, assetPath, path, tools)).rejects.toThrow("已存在");
    expect(await readFile(assetPath(a.id))).toEqual(await readFile(join(root, "ambient-A.mov")));
  }, 30000);

  it("ducks only independent background across a hard cut, exact attack/release, overlap union and solo stem", async () => {
    const off:TimelineDocument={...mixedDoc(),tracks:mixedDoc().tracks.filter(t=>t.id!=="lead-tail").concat([
      {id:"bed",kind:"audio",clips:[sound("bed",bed,0,192000,0,"ambience",1)]},
      {id:"voice2",kind:"audio",clips:[sound("voice2",voice2,0,1000,96500,"dialogue",1)]},
    ])};
    const on=setDialogueDucking(off,true),plan=compileTimeline(on);
    const envelope=compileDialogueDucking(plan)!;
    expect(envelope.ranges).toEqual([{startSample:95900,endSample:97500}]);
    const path=join(root,"ducked-master.wav"),stem=join(root,"ducked-bed.wav");
    const result=await renderPcm(plan,assetPath,path,tools);
    await renderIndependentStem(plan,"bed",assetPath,stem,tools);
    const pcm=decodePcm(path), solo=decodePcm(stem), g=DUCK_AMPLITUDE;
    expect(result.probe.durationTick).toBe(seconds(4)); expect(pcm.length).toBe(192000*8);
    expect(solo.length).toBe(pcm.length);
    // The 120 ms attack starts at 90140; release starts at 97500.
    for(const [sample,background] of [[90139,.1],[90140,.1],[93020,.1*(1+g)/2],
      [95900,.1*g],[96000,.1*g],[96550,.1*g],[97499,.1*g],[97500,.1*g],
      [103500,.1*(1+g)/2],[109500,.1]] as const){
      expectSample(solo,sample,background);
    }
    for(const [sample,value] of [[90139,.14],[93020,.04+.1*(1+g)/2],[95999,.04+.1*g],
      [96000,.06+.1*g+.3],[96350,.06+.1*g+.1],[96550,.06+.1*g+.02],
      [97499,.06+.1*g+.02],[97500,.06+.1*g],[103500,.06+.1*(1+g)/2],[109500,.16]] as const)expectSample(pcm,sample,value);
    // A declared but zero-gain dialogue does not trigger. No dialogue = no-op.
    const silentDialogue={...on,tracks:on.tracks.map(t=>t.kind==="audio"?{...t,clips:t.clips.map(c=>c.audioRole==="dialogue"?{...c,gain:0}:c)}:t)};
    expect(compileDialogueDucking(compileTimeline(silentDialogue))?.ranges).toEqual([]);
    const silentOn=join(root,"ducking-no-trigger.wav"),silentOff=join(root,"ducking-disabled.wav");
    await renderPcm(compileTimeline(silentDialogue),assetPath,silentOn,tools);
    await renderPcm(compileTimeline(setDialogueDucking(silentDialogue,false)),assetPath,silentOff,tools);
    expect(decodePcm(silentOn)).toEqual(decodePcm(silentOff));
    const delivery=await exportMp4(plan,assetPath,join(root,"ducked-delivery.mp4"),tools);
    expect(delivery.probe.audio?.durationTick).toBe(seconds(4));
    expect(delivery.probe.video?.frameCount).toBe(120);
    expect(await readFile(assetPath(bed.id))).toEqual(await readFile(join(root,"diagnostic-bed.wav")));
    expect(setDialogueDucking(on,false)).toEqual(off);
  }, 60000);

  it("one persisted SQLite action enables/unsets dialogue priority without touching placements or assets", async () => {
    const dir=join(root,"ducking-state"), off:TimelineDocument={version:1,frameRate:{num:30,den:1},width:32,height:32,audioMode:"tracks",tracks:[]};
    let repo=createProject(dir,{title:"对白优先验证",timeline:off},validateMcpTimeline);
    try{
      const inputs=await Promise.all([a,bed,voice].map(asset=>importMedia(assetPath(asset.id),dir,tools)));
      for(const [index,asset] of inputs.entries())repo.execute({expectedRevision:repo.snapshot().revision,operationId:"add-"+index,command:{type:"addAsset",asset}});
      const timeline:TimelineDocument={...off,tracks:[
        {id:"v",kind:"video",clips:[{id:"video",assetId:inputs[0]!.id,sourceInTick:0,sourceOutTick:seconds(4),timelineStartTick:0}]},
        {id:"bg",kind:"audio",clips:[{id:"bg",assetId:inputs[1]!.id,sourceInTick:0,sourceOutTick:seconds(4),timelineStartTick:0,audioRole:"ambience"}]},
        {id:"d",kind:"audio",clips:[{id:"d",assetId:inputs[2]!.id,sourceInTick:0,sourceOutTick:seconds(1),timelineStartTick:seconds(1),audioRole:"dialogue"}]},
      ]};
      const seeded=repo.execute({expectedRevision:repo.snapshot().revision,operationId:"seed",command:{type:"replaceTimeline",timeline}});
      const enabled=repo.execute({expectedRevision:seeded.revision,operationId:"enable",command:{type:"replaceTimeline",timeline:setDialogueDucking(seeded.timeline,true)}});
      expect(enabled.timeline.tracks).toEqual(seeded.timeline.tracks);
      expect(enabled.assets).toEqual(seeded.assets);
      repo.close();repo=openProject(dir,validateMcpTimeline);
      expect(repo.snapshot().timeline.dialogueDucking).toBe(true);
      const undone=repo.undo(repo.snapshot().revision,"undo-ducking");
      expect(undone.timeline).toEqual(seeded.timeline);
      expect(undone.assets).toEqual(seeded.assets);
      expect(await repo.verifyAssets()).toEqual([]);
    }finally{repo.close()}
  },30000);

  it("rejects a second overlapping voice on native mixed audio and explicitly replaces WITHOUT claiming clean stems", async () => {
    const base = (participation: "native-mix" | "replace" | "mute", addVoice: boolean): TimelineDocument => ({
      version: 1, frameRate: { num: 30, den: 1 }, width: 32, height: 32, audioMode: "mixed",
      tracks: [{ id: "v", kind: "video", clips: [avClip("mix", combined, 0, participation)] },
        ...addVoice ? [{ id: "d", kind: "audio" as const, clips: [sound("dialogue", voice, 0, 1000, 0, "dialogue", 1)] }] : []],
    });
    expect(() => compileTimeline(base("native-mix", true))).toThrow();
    const keep = compileTimeline(base("native-mix", false));
    const replace = compileTimeline(base("replace", true));
    const fake = { ...replace, videoSpans: keep.videoSpans };
    const rejected = join(root, "double-voice.wav");
    await expect(renderPcm(fake, assetPath, rejected, tools)).rejects.toThrow();
    await expect(stat(rejected)).rejects.toMatchObject({ code: "ENOENT" });
    const native = join(root, "keep-native.wav");
    await renderPcm(keep, assetPath, native, tools);
    const nativePcm = decodePcm(native);
    expectSample(nativePcm, 100, .04);
    expectSample(nativePcm, 300, .44);
    const replaced = join(root, "replace-native.wav");
    await renderPcm(replace, assetPath, replaced, tools);
    const replacementPcm = decodePcm(replaced);
    expectSample(replacementPcm, 99, 0);
    expectSample(replacementPcm, 100, .4);
    expectSample(replacementPcm, 199, .4);
    expectSample(replacementPcm, 200, 0);
    expectSample(replacementPcm, 300, 0); // original native voice AND ambience removed
    const muted = join(root, "mute-all.wav");
    await renderPcm(compileTimeline(base("mute", false)), assetPath, muted, tools);
    const mutedPcm = decodePcm(muted);
    expect(mutedPcm.length).toBe(96000 * 8);
    expect(mutedPcm.every((byte) => byte === 0)).toBe(true);
  }, 30000);
});
