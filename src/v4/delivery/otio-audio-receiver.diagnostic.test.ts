import { spawnSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { expect, it } from "vitest";
import { compileTimeline, TICKS_PER_AUDIO_SAMPLE, ticksPerFrame } from "../timeline";
import { exportOtioPackage, verifyOtioPackage } from "./index";

// Diagnostic-only branch. Genuine standard export API, no JSON rewriting.
// PCM left-channel signed non-musical identity, right-channel unique PRBS
// sample identity. Both are bounded and synthetic; no user audio/model use.
const ffmpegPath = process.env.AIVORA_FFMPEG_PATH || process.env.FFMPEG_PATH || "ffmpeg";
const ffprobePath = process.env.AIVORA_FFPROBE_PATH || process.env.FFPROBE_PATH || "ffprobe";
const tools = { ffmpegPath, ffprobePath };
const rate = { num: 30, den: 1 }, pictureFrames = 64, samples = 102400;
const tick = (sample: number) => sample * TICKS_PER_AUDIO_SAMPLE;
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const cases = [
  { name: "A-aligned", placements: [[16000,40000,3200],[40000,64000,6400]] },
  { name: "B-sample-exact-off-frame", placements: [[16137,40701,3619],[40701,64359,7283]] },
];
function ff(args: string[], input: Buffer): void {
  const p = spawnSync(ffmpegPath, ["-nostdin", "-v", "error", ...args], { input, windowsHide:true });
  if (p.status !== 0) throw p.error ?? new Error(p.stderr.toString());
}
function video(path:string): void {
  const w=160,h=90,raw=Buffer.alloc(w*h*pictureFrames);
  for(let n=0;n<pictureFrames;n++)for(let y=0;y<h;y++)for(let x=0;x<w;x++){
    raw[n*w*h+y*w+x]=(((n>>Math.floor(x*8/w))&1)^Number(y>=h/2))?240:16;
  }
  ff(["-f","rawvideo","-pixel_format","gray","-video_size","160x90","-framerate","30","-i","pipe:0",
    "-an","-vf","scale=1280:720:flags=neighbor","-c:v","libx264","-threads","2","-pix_fmt","yuv420p",
    "-preset","ultrafast","-crf","14",path],raw);
}
function pcm(seed:number, sign:number):Buffer {
  const b=Buffer.alloc(96000*4);
  let state=seed>>>0;
  for(let n=0;n<96000;n++){
    state^=state<<13;state^=state>>>17;state^=state<<5;state>>>=0;
    b.writeInt16LE(sign*4096,n*4);
    b.writeInt16LE((state&1)?4096:-4096,n*4+2);
  }
  return b;
}
function wav(path:string,b:Buffer):void {
  ff(["-f","s16le","-ar","48000","-ac","2","-i","pipe:0","-map","0:a:0","-c:a","pcm_s16le",path],b);
}

it("writes A/B untouched standard OTIO audio packages with exact sample ranges and portable sources",async()=>{
  const root=await mkdtemp(join(tmpdir(),"aivora-f11-audio-"));
  try {
    const v=join(root,"源画面 #.mp4"),a=join(root,"源声音 A #.wav"),b=join(root,"源声音 B #.wav");
    video(v);
    const pcmA=pcm(0xa341316c,1),pcmB=pcm(0xc8013ea4,-1);
    wav(a,pcmA);wav(b,pcmB);
    const paths:Record<string,string>={v,a,b};
    const resolve=(id:string)=>{const p=paths[id];if(!p)throw Error("Unknown diagnostic asset");return p};
    const destinations:string[]=[];
    for(const c of cases){
      const pieces=c.placements.map(([start,end,source],i)=>({assetId:i?"b":"a",start:start!,end:end!,source:source!}));
      const plan=compileTimeline({version:1,frameRate:rate,width:1280,height:720,audioMode:"tracks",tracks:[
        {id:"V1",kind:"video",clips:[{id:"picture",assetId:"v",sourceInTick:0,
          sourceOutTick:pictureFrames*ticksPerFrame(rate),timelineStartTick:0}]},
        {id:"A1",kind:"audio",clips:pieces.map((p,i)=>({id:"sound"+i,assetId:p.assetId,
          sourceInTick:tick(p.source),sourceOutTick:tick(p.source+p.end-p.start),timelineStartTick:tick(p.start)}))},
      ]});
      expect(plan.totalFrames).toBe(pictureFrames);expect(plan.totalAudioSamples48k).toBe(samples);
      const exported=await exportOtioPackage(plan,resolve,join(root,c.name),tools,
        {name:c.name,revision:1,purpose:"production"});
      const manifest=JSON.parse(await readFile(exported.manifestPath,"utf8"));
      expect(manifest.media).toHaveLength(3);
      expect(manifest.media.filter((m:{assetId:string})=>m.assetId!=="v").map((m:{probe:{audio:{sampleRate:number}}})=>m.probe.audio.sampleRate)).toEqual([48000,48000]);
      const otio=JSON.parse(await readFile(exported.timelinePath,"utf8"));
      expect(otio.global_start_time).toMatchObject({rate:30,value:0});
      const track=otio.tracks.children.find((t:{kind:string})=>t.kind==="Audio");
      expect(track.children.map((n:{OTIO_SCHEMA:string})=>n.OTIO_SCHEMA)).toEqual(["Gap.1","Clip.2","Clip.2","Gap.1"]);
      expect(track.children.map((n:{source_range:{start_time:{value:number;rate:number};duration:{value:number;rate:number}}})=>
        [n.source_range.start_time.value,n.source_range.start_time.rate,n.source_range.duration.value,n.source_range.duration.rate]))
        .toEqual([[0,240000,tick(pieces[0]!.start),240000],
          [tick(pieces[0]!.source),240000,tick(pieces[0]!.end-pieces[0]!.start),240000],
          [tick(pieces[1]!.source),240000,tick(pieces[1]!.end-pieces[1]!.start),240000],
          [0,240000,tick(samples-pieces[1]!.end),240000]]);
      // Actual canonical package takes place under a different path; original
      // sender media will be offline before this second verifier opens it.
      const dest=join(root,"relocated # 中文 "+c.name);
      await mkdir(dest);await rename(exported.directory,join(dest,"package"));
      const expected=Buffer.alloc(samples*4);
      for(const p of pieces){
        const src=p.assetId==="a"?pcmA:pcmB;
        src.copy(expected,p.start*4,p.source*4,(p.source+p.end-p.start)*4);
      }
      await writeFile(join(dest,"expected.pcm"),expected);
      await writeFile(join(dest,"expected.json"),JSON.stringify({case:c.name,rate:30,frames:pictureFrames,
        width:1280,height:720,sampleRate:48000,channels:2,totalSamples:samples,sourceSamples:96000,
        spans:pieces,expectedPcmSha256:sha(expected),sourcePcmSha256:{a:sha(pcmA),b:sha(pcmB)}},null,2));
      destinations.push(dest);
    }
    for(const path of Object.values(paths))await rename(path,path+".offline");
    for(let i=0;i<destinations.length;i++){
      const dest=destinations[i]!;
      expect((await verifyOtioPackage(join(dest,"package"))).mediaCount).toBe(3);
      const evidence=process.env.AIVORA_F11_AUDIO_EVIDENCE;
      if(evidence){
        const target=join(evidence,cases[i]!.name);
        await cp(dest,target,{recursive:true,force:false,errorOnExist:true});
        expect((await verifyOtioPackage(join(target,"package"))).mediaCount).toBe(3);
      }
    }
  } finally { await rm(root,{recursive:true,force:true}); }
},30000);
