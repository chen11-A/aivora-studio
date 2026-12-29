import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, afterAll, describe, expect, it } from "vitest";
import { exportMp4, probeMedia, type MediaTools } from "../media";
import { compileOverlay } from "../overlay/domain";
import { fingerprint } from "../media/process";
import { compileSubtitles, compileVoiceTracks, type SubtitleDocument } from "../subtitles";
import { compileTimeline, DUCK_AMPLITUDE, type TimelineDocument } from "../timeline";
import { digest, exportDeliveryBundle, verifyDeliveryBundle, validateManifest, type DeliveryBundleRequest } from ".";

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
  const coded=join(sourceDir,"coded.mov"), overlay=join(sourceDir,"overlay.mp4");
  ff(["-f","lavfi","-i","nullsrc=s=160x90:r=30:d=2,geq=lum=20+N*2:cb=128:cr=128","-f","lavfi","-i","sine=frequency=300:sample_rate=48000:duration=2","-c:v","libx264","-crf","0","-threads","1","-pix_fmt","yuv420p","-c:a","pcm_f32le",coded]);
  makeVideo(overlay,"yellow",1230);pathById.set("coded",coded);pathById.set("overlay",overlay);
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
  it("preserves placement-based dialogue ducking in full PCM, portable stems and manifest", async () => {
    const base=makeRequest(), selected=base.variants[0]!;
    const request={...base,variants:[{...selected,plan:{...selected.plan,dialogueDucking:true as const}}]};
    const output=join(root,"ducking-bundle");
    const manifest=await exportDeliveryBundle(request,resolver,output,tools);
    const v=manifest.variants[0]!;
    expect(v.dialogueDucking).toMatchObject({mode:"declared-dialogue-placement",attenuationDb:-9,
      attackSamples:5760,releaseSamples:12000,ranges:[{startSample:12000,endSample:36000}]});
    const stem=join(output,v.independentTracks.find(t=>t.trackId==="ambient")!.wav.path);
    const before=amplitude(stem,200,.02,.08),during=amplitude(stem,200,.35,.2),after=amplitude(stem,200,1.2,.2);
    expect(during/before).toBeCloseTo(DUCK_AMPLITUDE,3);
    expect(after/before).toBeCloseTo(1,3);
    expect(amplitude(join(output,v.pcmMix.path),200,.35,.2)).toBeCloseTo(during,3);
    expect(amplitude(join(output,v.pcmMix.path),400,.35,.2)).toBeGreaterThan(.05);
    expect(await verifyDeliveryBundle(output,tools,undefined,manifest.manifestDigest)).toEqual(manifest);
    const {manifestDigest:oldDigest,...body}=manifest;
    expect(digest(body)).toBe(oldDigest);
    const altered={...body,variants:[{...v,dialogueDucking:{...v.dialogueDucking!,ranges:[{startSample:1,endSample:36000}]}}]};
    expect(()=>validateManifest({...altered,manifestDigest:digest(altered)})).toThrow("对白优先");
  },60000);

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


  it("bakes a single real retime+dissolve+V2 picture for both languages without burning sidecars or overlay audio",async()=>{
    const base:TimelineDocument={...format,audioMode:"mixed",tracks:[
      {id:"v",kind:"video",clips:[
        {id:"slow",assetId:"coded",sourceInTick:8000,sourceOutTick:128000,timelineStartTick:0,
          retime:{kind:"speed",num:1,den:2},audio:{participation:"replace"}},
        {id:"a",assetId:"video",sourceInTick:T/2,sourceOutTick:3*T/2,timelineStartTick:T,audio:{participation:"clean-ambient"}},
        {id:"b",assetId:"video-alt",sourceInTick:T/2,sourceOutTick:3*T/2,timelineStartTick:2*T,audio:{participation:"clean-ambient"},
          transitionIn:{kind:"dissolve",frames:4,leftClipId:"a"}},
      ]},
      {id:"ambient",kind:"audio",clips:[{id:"background",assetId:"ambient",sourceInTick:0,sourceOutTick:2*T,timelineStartTick:0,audioRole:"ambience",gain:.5}]},
    ]};
    const variants=["zh-CN","en-US"].map(language=>{
      const subtitles:SubtitleDocument={version:1,language,lines:[{id:"slow-caption",beatId:"slow-beat",shotId:"slow",originClipId:"slow",videoAssetId:"coded",sourceInTick:8000,sourceOutTick:128000,sourceText:"慢镜",variants:[{language:"zh-CN",text:"慢镜",revision:0,manual:true},{language:"en-US",text:"Slow shot",revision:0,manual:true}]},{id:"line",beatId:"beat",shotId:"a",originClipId:"a",videoAssetId:"video",
        sourceInTick:T/2,sourceOutTick:T,sourceText:"你好",variants:[
          {language:"zh-CN",text:"你好",revision:0,manual:true,voice:{assetId:"zh-voice",sourceInTick:0,sourceOutTick:T/2}},
          {language:"en-US",text:"Hello",revision:0,manual:true,voice:{assetId:"en-voice",sourceInTick:0,sourceOutTick:T/2}},
        ]}]};
      const voices=compileVoiceTracks(subtitles,compileTimeline(base),assets);
      const plan=compileTimeline({...base,tracks:[...base.tracks,...voices]});
      const overlay=compileOverlay({version:1,clips:[{id:"pip",assetId:"overlay",sha256:assets.find(s=>s.id==="overlay")!.sha256,
        kind:"video",sourceInTick:0,sourceOutTick:80000,timelineStartTick:432000,timelineEndTick:512000,
        width:.25,height:.5,keyframes:[{frameOffset:0,x:.5,y:.25,opacity:1}]}]},plan);
      return {language,plan,subtitles,overlay};
    });
    const request:DeliveryBundleRequest={projectId:"p",episodeId:"composed",revision:9,assets,variants};
    const output=join(root,"composed-delivery"),manifest=await exportDeliveryBundle(request,resolver,output,tools);
    expect(manifest.schema).toBe("aivora-multilingual-delivery-v2");expect(manifest.pictures).toHaveLength(1);
    const picture=manifest.pictures[0]!,proof=picture.basis!;
    expect(proof.cuts[0]!.retime).toEqual({kind:"speed",num:1,den:2});
    expect(proof.cuts[0]).toMatchObject({assetId:"coded",sourceInTick:8000,sourceOutTick:128000,outputFrames:30});
    expect(proof.transitions[0]).toMatchObject({frames:4,startFrame:56,endFrame:60,sourceInTick:88000});
    expect(proof.overlays[0]).toMatchObject({assetId:"overlay",startFrame:54,endFrame:64,sourceInTick:0,sourceOutTick:80000});
    expect(picture.basisDigest).toBe(digest(proof));expect(manifest.sources.find(s=>s.id==="coded")).toMatchObject({kind:"video",durationTick:2*T});
    const decoded=(path:string)=>ff(["-i",path,"-map","0:v:0","-an","-pix_fmt","yuv420p","-c:v","rawvideo","-threads","1","-fps_mode","passthrough","-f","hash","-hash","sha256","pipe:1"]).toString().trim();
    const master=join(output,picture.videoOnly.path);
    const standalone=join(root,"composed-direct.mp4");
    await exportMp4(variants[0]!.plan,resolver,standalone,tools,undefined,{overlay:variants[0]!.overlay});
    expect(decoded(master)).toBe(decoded(standalone));
    function pixel(path:string,frame:number,x:number,y:number):number[]{
      const raw=ff(["-i",path,"-vf",`select=eq(n\\,${frame})`,"-frames:v","1","-pix_fmt","rgb24","-f","rawvideo","pipe:1"]);
      return [...raw.subarray((y*160+x)*3,(y*160+x)*3+3)];
    }
    const slow=ff(["-i",master,"-vf","select=eq(n\\,17)+eq(n\\,18)","-fps_mode","passthrough","-pix_fmt","yuv420p","-f","rawvideo","pipe:1"]);
    expect(slow.length).toBe(2*160*90*3/2);
    expect(Math.abs(slow[0]!-38)).toBeLessThanOrEqual(2);expect(Math.abs(slow[160*90*3/2]!-40)).toBeLessThanOrEqual(2);
    const mid=pixel(master,57,5,5),pip=pixel(master,58,100,45);
    expect(mid[0]!).toBeGreaterThan(100);expect(mid[2]!).toBeGreaterThan(45);
    expect(pip[0]!).toBeGreaterThan(150);expect(pip[1]!).toBeGreaterThan(150);expect(pip[2]!).toBeLessThan(65);
    for(const v of manifest.variants){
      expect(v.pictureId).toBe(picture.id);expect(decoded(join(output,v.mp4.path))).toBe(decoded(master));
      expect(v.decodedPictureSha256).toBe(picture.decodedPictureSha256);
      expect(v.format.frames).toBe(90);expect(v.samples48k).toBe(144000);
      expect(amplitude(join(output,v.pcmMix.path),1230,1.9,.1)).toBeLessThan(.005);
    }
    const zh=manifest.variants[0]!,en=manifest.variants[1]!;
    expect(amplitude(join(output,zh.pcmMix.path),400,1.1,.2)).toBeGreaterThan(.05);
    expect(amplitude(join(output,en.pcmMix.path),600,1.1,.2)).toBeGreaterThan(.05);
    expect(amplitude(join(output,zh.pcmMix.path),600,1.1,.2)).toBeLessThan(.005);
    expect((await readFile(join(output,zh.srt.path),"utf8"))).toContain("你好");
    expect((await readFile(join(output,en.ass.path),"utf8"))).toContain("Hello");
    // Integrity proof checks source bounds even with a recomputed manifest digest.
    const bad=structuredClone(manifest);const source=bad.sources.find(s=>s.id==="coded")!;
    source.durationTick=8000;source.video!.frameCount=1;
    const {manifestDigest:oldDigest,...body}=bad;
    expect(oldDigest).toBe(manifest.manifestDigest);
    expect(()=>validateManifest({...body,manifestDigest:digest(body)})).toThrow("原始素材");
    expect(await verifyDeliveryBundle(output,tools,undefined,manifest.manifestDigest)).toEqual(manifest);
  },120000);
  it("preserves nonzero stereo balance in actual portable independent stem and manifest", async () => {
    const request = makeRequest(), chosen = request.variants[0]!;
    const plan = { ...chosen.plan, audioSpans: chosen.plan.audioSpans.map(span => span.trackId === "ambient" ? { ...span, pan:1 } : span) };
    const output = join(root, "delivery-pan");
    const manifest = await exportDeliveryBundle({ ...request, variants: [{ ...chosen, plan }] }, resolver, output, tools);
    const track = manifest.variants[0]!.independentTracks.find(item=>item.trackId==="ambient")!;
    expect(track.spans[0]?.pan).toBe(1);
    const bytes=ff(["-ss","0.35","-i",join(output,track.wav.path),"-t","0.2","-map","0:a:0","-ac","2","-ar","48000","-c:a","pcm_f32le","-f","f32le","pipe:1"]);
    let left=0,right=0;
    for(let i=0;i<bytes.length/8;i++){left=Math.max(left,Math.abs(bytes.readFloatLE(i*8)));right=Math.max(right,Math.abs(bytes.readFloatLE(i*8+4)));}
    expect(left).toBeLessThan(.001);expect(right).toBeGreaterThan(.02);
    expect(await verifyDeliveryBundle(output,tools,undefined,manifest.manifestDigest)).toEqual(manifest);
  },30000);

  it("rejects unsupported, wrong-language finalized voice, changed source, stale subtitles and cancellation", async () => {
    const request = makeRequest();
    const output = join(root, "rejected");
    await expect(exportDeliveryBundle({ ...request, unsupportedFeatures: ["unrepresented effect"] }, resolver, output, tools)).rejects.toThrow("未支持");
    const zh = request.variants[0]!, en = request.variants[1]!;
    // A forged effect window is rejected by the same finalized timeline validator.
    const forged={...zh.plan,transitions:[{kind:"dissolve" as const,frames:4,leftClipId:"missing",rightClipId:"clip",startFrame:0,endFrame:4,sourceInTick:0}]};
    await expect(exportDeliveryBundle({...request,variants:[{...zh,plan:forged}]},resolver,output,tools)).rejects.toThrow("叠化");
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
