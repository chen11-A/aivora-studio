import {mkdtemp,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {expect,it,vi} from "vitest";
import * as processTools from "../media/process";
import {checkMediaTools} from "./media-settings";

const paths={ffmpegPath:process.env.AIVORA_V4_FFMPEG||process.env.FFMPEG_PATH||"ffmpeg",ffprobePath:process.env.AIVORA_V4_FFPROBE||process.env.FFPROBE_PATH||"ffprobe"};
const name="自动调整音量（实际响度测量）";
it("runs real local FFmpeg/FFprobe codec, filter and finite loudness measurement checks without external services",async()=>{
 const root=await mkdtemp(tmpdir()+"/aivora-doctor-");
 try{
  const result=await checkMediaTools(paths,root);
  expect(result.status,result.message).toBe("ready");
  expect(result.checks).toContainEqual({name,passed:true});
  expect(result.checks.every(item=>item.passed)).toBe(true);
 }finally{await rm(root,{recursive:true,force:true});}
},30000);

it.each(["missing-filter","unusable-filter"] as const)("rejects a partial FFmpeg build (%s) even when real codec checks pass",async failure=>{
 const root=await mkdtemp(tmpdir()+"/aivora-doctor-");
 const real=processTools.runMedia;
 const probe=vi.spyOn(processTools,"runMedia").mockImplementation(async (...args)=>{
  if(failure==="unusable-filter"&&args[1].some(arg=>arg.includes("loudnorm=")))throw Error("fixture: audio filter unavailable");
  const output=await real(...args);
  return failure==="missing-filter"&&args[1].includes("-filters")?output.split(/\r?\n/).filter(line=>!/\sloudnorm\s/.test(line)).join("\n"):output;
 });
 try{
  const result=await checkMediaTools(paths,root);
  expect(result.status).toBe("unavailable");
  expect(result.checks).toContainEqual({name:"实际 H.264/AAC 编码及解码帧检测",passed:true});
  expect(result.checks).toContainEqual({name,passed:false});
  expect(result.message).toBe("这套媒体工具不能自动调整音量，请换用完整的 FFmpeg。");
 }finally{probe.mockRestore();await rm(root,{recursive:true,force:true});}
},30000);

it("gives setup guidance for a missing executable",async()=>{
 const root=await mkdtemp(tmpdir()+"/aivora-doctor-");
 try{
  const result=await checkMediaTools({...paths,ffmpegPath:join(root,"ffmpeg")},root);
  expect(result.status).toBe("unavailable");
  expect(result.message).toBe("未找到本地媒体工具，请安装或选择 FFmpeg 和 FFprobe。");
 }finally{await rm(root,{recursive:true,force:true});}
});
