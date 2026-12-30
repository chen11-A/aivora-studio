import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { describe, it, expect } from "vitest";
import { createProject, openProject, type ProjectCommand, type ProjectRepository } from "../core";
import { compileTimeline, setVideoRetime, trimClip, type TimelineDocument } from "../timeline";
import { prepareProductionComposition } from "../app/production-composition";
import { exportMp4, importMedia, renderPcm } from "../media";
import { assertAppliedSubtitleVoices, compileSubtitles, compileVoiceTracks, editPictureWithSubtitleVoices,
  selectSubtitleLanguage, withoutAppliedSubtitleVoices, type SubtitleDocument } from ".";

const tools = { ffmpegPath: process.env.AIVORA_FFMPEG_PATH || process.env.FFMPEG_PATH || "ffmpeg",
  ffprobePath: process.env.AIVORA_FFPROBE_PATH || process.env.FFPROBE_PATH || "ffprobe" };
const t = (seconds: number) => Math.round(seconds * 240000);
function ffmpeg(args: string[]): Buffer {
  const result = spawnSync(tools.ffmpegPath, ["-v", "error", "-nostdin", "-threads", "1", "-filter_threads", "1", ...args],
    { maxBuffer: 16 * 1024 * 1024, windowsHide: true });
  if (result.status !== 0) throw result.error ?? new Error(result.stderr.toString());
  return result.stdout;
}
function pcm(path: string): Buffer {
  return ffmpeg(["-i", path, "-map", "0:a", "-ar", "48000", "-ac", "2", "-f", "f32le", "pipe:1"]);
}
function sample(bytes: Buffer, atSeconds: number): number { return bytes.readFloatLE(Math.round(atSeconds*48000)*8); }
function peak(bytes: Buffer, startSeconds: number, lengthSeconds: number): number {
  let max = 0;
  for (let i = Math.round(startSeconds*48000); i < Math.round((startSeconds+lengthSeconds)*48000); i++) {
    max = Math.max(max, Math.abs(bytes.readFloatLE(i*8)));
  }
  return max;
}

describe("subtitle-owned actual voice timing", () => {
  it("reproduces stale 2.5s PCM after A speed-up, then moves only source-bound voice to 1.5s in one command", async () => {
    const root=await mkdtemp(join(tmpdir(),"aivora-voice-ripple-"));
    const dir=join(root,"project");
    const empty: TimelineDocument={version:1,width:64,height:36,frameRate:{num:30,den:1},audioMode:"tracks",tracks:[]};
    let repo:ProjectRepository<TimelineDocument>|undefined;
    let serial=0;
    try {
      repo=createProject(dir,{title:"fixture",timeline:empty,episodes:[{id:"e",title:"episode"}],
        scenes:[{id:"s",episodeId:"e",title:"scene"}], shots:[{id:"shot-a",sceneId:"s",title:"A"},{id:"shot-b",sceneId:"s",title:"B"}]});
      const run=(command:ProjectCommand<TimelineDocument>)=>repo!.execute({expectedRevision:repo!.snapshot().revision,operationId:`op-${++serial}`,command});
      const ap=join(root,"a.mp4"),bp=join(root,"b.mp4"),vp=join(root,"voice.wav"),ep=join(root,"ambient.wav");
      ffmpeg(["-f","lavfi","-i","color=c=red:s=64x36:r=30:d=2","-an","-c:v","libx264","-pix_fmt","yuv420p",ap]);
      ffmpeg(["-f","lavfi","-i","color=c=blue:s=64x36:r=30:d=4","-an","-c:v","libx264","-pix_fmt","yuv420p",bp]);
      // Non-musical marker waveforms; no paid/remote voice generation.
      ffmpeg(["-f","lavfi","-i","aevalsrc=0.25|0.25:s=48000:d=0.25","-c:a","pcm_f32le",vp]);
      ffmpeg(["-f","lavfi","-i","aevalsrc=0.08|0.08:s=48000:d=0.25","-c:a","pcm_f32le",ep]);
      const [a,b,voice,ambient]=await Promise.all([ap,bp,vp,ep].map(path=>importMedia(path,dir,tools)));
      for(const asset of [a!,b!,voice!,ambient!]) run({type:"addAsset",asset});
      const picture:TimelineDocument={...empty,tracks:[
        {id:"v",kind:"video",clips:[
          {id:"a",shotId:"shot-a",assetId:a!.id,sourceInTick:0,sourceOutTick:t(2),timelineStartTick:0},
          {id:"b",shotId:"shot-b",assetId:b!.id,sourceInTick:0,sourceOutTick:t(4),timelineStartTick:t(2)},
        ]},
        {id:"ambience",kind:"audio",clips:[{id:"amb",assetId:ambient!.id,sourceInTick:0,sourceOutTick:t(.25),timelineStartTick:t(3.5),audioRole:"ambience"}]},
      ]};
      run({type:"replaceTimeline",timeline:picture});
      const document:SubtitleDocument={version:1,language:"zh",lines:[{
        id:"line",beatId:"beat",shotId:"shot-b",originClipId:"b",videoAssetId:b!.id,sourceInTick:t(.5),sourceOutTick:t(1),sourceText:"你好。",
        variants:[{language:"zh",text:"你好。",manual:true,revision:0,voice:{assetId:voice!.id,sourceInTick:0,sourceOutTick:t(.25)}}],
      }]};
      run({type:"setEpisodeSubtitles",episodeId:"e",document});
      const before=run({type:"replaceTimeline",timeline:{...picture,tracks:[...picture.tracks,
        ...compileVoiceTracks(document,compileTimeline(picture),repo.snapshot().assets)]}});
      const resolve=(id:string)=>repo!.resolveAssetPath(id);
      assertAppliedSubtitleVoices(before.timeline,document,before.assets);
      const retime=(timeline:TimelineDocument)=>setVideoRetime(timeline,"v","a",{kind:"speed",num:2,den:1});
      // Reproduce original direct edit; picture B/cue shifts one second, persisted voice does not.
      const stale=retime(before.timeline), stalePlan=compileTimeline(stale);
      expect(compileSubtitles(document,stalePlan).cues[0]?.startTick).toBe(t(1.5));
      expect(stalePlan.audioSpans.find(span=>span.role==="dialogue")?.timelineStartTick).toBe(t(2.5));
      await renderPcm(stalePlan,resolve,join(root,"stale.wav"),tools);
      const wrong=pcm(join(root,"stale.wav"));
      expect(sample(wrong,1.6)).toBeCloseTo(0,5);
      expect(sample(wrong,2.6)).toBeCloseTo(.25,5);
      expect(sample(wrong,3.6)).toBeCloseTo(.08,5);
      await exportMp4(stalePlan,resolve,join(root,"stale.mp4"),tools);
      const staleDecoded=pcm(join(root,"stale.mp4"));
      expect(peak(staleDecoded,1.55,.1)).toBeLessThan(.01);
      expect(peak(staleDecoded,2.55,.1)).toBeGreaterThan(.15);
      expect(peak(staleDecoded,3.55,.1)).toBeGreaterThan(.04);
      expect(()=>assertAppliedSubtitleVoices(stale,document,before.assets)).toThrow(/重新应用/);
      const next=editPictureWithSubtitleVoices(before.timeline,document,before.assets,retime);
      const changed=run({type:"replaceTimeline",timeline:next});
      expect(changed.revision).toBe(before.revision+1);
      expect(changed.production.subtitleDocuments).toEqual(before.production.subtitleDocuments);
      expect(changed.timeline.tracks.find(track=>track.id==="ambience")).toEqual(before.timeline.tracks.find(track=>track.id==="ambience"));
      const compiled=compileTimeline(changed.timeline);
      expect(compiled.audioSpans.find(span=>span.role==="dialogue")).toMatchObject({ assetId:voice!.id,sourceInTick:0,sourceOutTick:t(.25),timelineStartTick:t(1.5) });
      assertAppliedSubtitleVoices(changed.timeline,document,changed.assets);
      await renderPcm(compiled,resolve,join(root,"correct.wav"),tools);
      const correct=pcm(join(root,"correct.wav"));
      expect(sample(correct,1.5-1/48000)).toBeCloseTo(0,5);
      expect(sample(correct,1.5)).toBeCloseTo(.25,5);
      expect(sample(correct,1.6)).toBeCloseTo(.25,5);
      expect(sample(correct,1.75)).toBeCloseTo(0,5);
      expect(sample(correct,2.6)).toBeCloseTo(0,5);
      expect(sample(correct,3.6)).toBeCloseTo(.08,5);
      // The ordinary delivery path consumes the same plan; independently decode AAC.
      await exportMp4(compiled,resolve,join(root,"correct.mp4"),tools);
      const decoded=pcm(join(root,"correct.mp4"));
      expect(peak(decoded,1.55,.1)).toBeGreaterThan(.15);
      expect(peak(decoded,2.55,.1)).toBeLessThan(.01);
      expect(peak(decoded,3.55,.1)).toBeGreaterThan(.04);
      expect(()=>editPictureWithSubtitleVoices(changed.timeline,document,changed.assets,
        timeline=>trimClip(timeline,"v","b",t(.6),t(4)))).toThrow(/复核配音/);
      expect(()=>assertAppliedSubtitleVoices(changed.timeline,selectSubtitleLanguage(document,"en"),changed.assets)).toThrow(/复核/);
      expect(repo.snapshot()).toEqual(changed);
      repo.close(); repo=openProject(dir);
      expect(repo.snapshot()).toEqual(changed);
      const undone=repo.undo(changed.revision,"undo-retime");
      expect(undone.timeline).toEqual(before.timeline);
      expect(undone.production.subtitleDocuments).toEqual(before.production.subtitleDocuments);
      assertAppliedSubtitleVoices(undone.timeline,document,undone.assets);
      repo.close(); repo=openProject(dir); expect(repo.snapshot()).toEqual(undone);

      // A changed text / deleted last line fixes neither the old applied track nor its media by itself.
      const changedText={...document,lines:document.lines.map(line=>({...line,variants:[{language:"zh",
        text:"再见。",manual:true,revision:1}]}))};
      const textOnly=run({type:"setEpisodeSubtitles",episodeId:"e",document:changedText});
      const composition=()=>prepareProductionComposition(repo!.snapshot(),{validateAppliedVoice:true,
        subtitleFontPath:join(process.cwd(),"resources/fonts/NotoSansCJK-Regular.ttc")});
      expect(textOnly.timeline).toEqual(undone.timeline);expect(()=>composition()).toThrow(/重新应用/);
      run({type:"setEpisodeSubtitles",episodeId:"e",document:{...changedText,lines:[]}});
      repo.close(); repo=openProject(dir);expect(()=>composition()).toThrow(/重新应用/);
      const old=repo.snapshot();
      const cleared=run({type:"replaceTimeline",timeline:withoutAppliedSubtitleVoices(old.timeline)});
      expect(cleared.assets).toEqual(undone.assets);expect(cleared.timeline).toEqual(picture);
      expect(cleared.production.subtitleDocuments).toEqual(old.production.subtitleDocuments);
      repo.close(); repo=openProject(dir);expect(repo.snapshot()).toEqual(cleared);
      const clearOutput=join(root,"clear-no-old-voice.mp4"),c=composition();
      await exportMp4(c.plan,resolve,clearOutput,tools,undefined,c.options);
      const cleaned=pcm(clearOutput);
      expect(peak(cleaned,2.55,.1)).toBeLessThan(.01); // previous voice not played
      expect(peak(cleaned,3.55,.1)).toBeGreaterThan(.04); // other independent audio still plays
      expect(repo.undo(cleared.revision,"undo-clear").timeline).toEqual(old.timeline);
      expect(()=>composition()).toThrow(/重新应用/);
    } finally { repo?.close(); await rm(root,{recursive:true,force:true}); }
  },30000);
});
