import {createHash} from "node:crypto";
import {mkdtemp,readFile,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {expect,it} from "vitest";
import {runMedia} from "../media/process";
import type {Snapshot} from "./contracts";
import {analyzeLetter,selectedLetterSource,type LetterRequest} from "./letter-motion";
import {bandBytes,bandWidth,measureLetterBand} from "./letter-motion-edge";

const request:LetterRequest={kind:"letterMotion",projectId:"project",revision:7,clipId:"placed"};
const T=240000;
function snapshot(bytes:Buffer){
  const take={id:"take",assetId:"source",shotId:"shot",proposalId:"p",outlineId:"o",scriptRevision:"r",
    sourceInTick:0,sourceOutTick:3*T};
  const clip={id:"placed",takeId:take.id,assetId:take.assetId,shotId:take.shotId,
    sourceInTick:T/2,sourceOutTick:5*T/2,timelineStartTick:0};
  return {project:{id:"project"},revision:7,scenes:[{id:"scene",episodeId:"ep"}],
    assets:[{id:"source",kind:"video",sha256:createHash("sha256").update(bytes).digest("hex"),byteLength:bytes.length}],
    film:{scriptRevision:"r",outline:{id:"o",scriptRevision:"r"},adoptedProposalId:"p",
      proposals:[{id:"p",outlineId:"o",scriptRevision:"r",shots:[{id:"shot",sceneId:"scene",durationTick:3*T}]}]},
    production:{activeEpisodeId:"ep",takes:[take],takeSelections:[{shotId:"shot",takeId:"take"}]},
    timeline:{version:1,width:640,height:360,frameRate:{num:30,den:1},audioMode:"tracks",
      tracks:[{id:"v",kind:"video",clips:[clip]}]}} as unknown as Snapshot;
}
it("rejects stale revisions, foreign projects, missing placement and unselected takes before any read",()=>{
  const s=snapshot(Buffer.from("fixture"));
  for(const patch of [{revision:8},{projectId:"other"},{clipId:"other"}])
    expect(()=>selectedLetterSource(s,{...request,...patch})).toThrow();
  expect(()=>selectedLetterSource({...s,production:{...s.production,takeSelections:[]}},request)).toThrow();
});
it("reports unknown for occlusion, multiple edges that disagree across luma thresholds, or no motion",()=>{
  const band=new Uint8Array(bandBytes*50);
  for(let i=0;i<band.length;i++) {
    const x=i%bandWidth,frame=Math.floor(i/bandBytes);
    const edge=210-5*Math.max(0,Math.min(20,frame-10));
    band[i]=x>=edge?220:20;
  }
  expect(measureLetterBand(band,30)).toMatchObject({status:"measured",start:11,stable:30,from:210,to:110});
  const obscured=band.slice();
  obscured.fill(0,17*bandBytes,19*bandBytes);
  expect(measureLetterBand(obscured,30).status).toBe("unknown");
  for(let i=0;i<band.length;i++)if(i%bandWidth>=60&&i%bandWidth<90)band[i]=125;
  expect(measureLetterBand(band,30).status).toBe("unknown");
  expect(measureLetterBand(band.fill(10),30).status).toBe("unknown");
});
it("reads only the selected original-speed source window at native fps, with a verified file",async()=>{
  const root=await mkdtemp(join(tmpdir(),"letter-motion-"));
  const path=join(root,"test.mp4");
  const tools={ffmpegPath:process.env.AIVORA_V4_FFMPEG||"ffmpeg",ffprobePath:process.env.AIVORA_V4_FFPROBE||"ffprobe"};
  try{
    await runMedia(tools.ffmpegPath,["-nostdin","-v","error","-f","lavfi","-i",
      "nullsrc=s=320x180:r=24:d=3,geq=lum='if(gte(X,110-3*clip(N-24,0,20)),220,24)':cb=128:cr=128",
      "-an","-c:v","libx264","-pix_fmt","yuv420p",path]);
    const bytes=await readFile(path),s=snapshot(bytes);
    const report=await analyzeLetter(s,request,()=>path,tools);
    expect(report).toMatchObject({first:12,last:59,fps:24,sourceInTick:T/2,sourceOutTick:5*T/2,
      motion:{status:"measured",start:13,stable:32}});
    expect(report.observeSec).toContain(25/24);
    await expect(analyzeLetter(snapshot(Buffer.alloc(bytes.length)),request,()=>path,tools)).rejects.toThrow("内容已变化");
  }finally{await rm(root,{force:true,recursive:true});}
});
