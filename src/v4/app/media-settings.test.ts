import {mkdtemp,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {expect,it} from "vitest";
import {checkMediaTools} from "./media-settings";
it("runs real local FFmpeg/FFprobe codec and filter checks without external services",async()=>{
 const root=await mkdtemp(tmpdir()+"/aivora-doctor-");
 try{
  const result=await checkMediaTools({ffmpegPath:process.env.AIVORA_V4_FFMPEG||process.env.FFMPEG_PATH||"ffmpeg",ffprobePath:process.env.AIVORA_V4_FFPROBE||process.env.FFPROBE_PATH||"ffprobe"},root);
  expect(result.status,result.message).toBe("ready");
  expect(result.checks.every(item=>item.passed)).toBe(true);
 }finally{await rm(root,{recursive:true,force:true});}
},30000);
