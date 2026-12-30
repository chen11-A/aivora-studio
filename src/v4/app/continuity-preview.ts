import {constants} from "node:fs";
import {copyFile,unlink} from "node:fs/promises";
import {fingerprint} from "../media/process";

/** Verify the exact private copy that main will publish, never the user file
 * after the Worker check. An existing cache path or exported file is not ours. */
export async function copyContinuityPreview(source:string,cache:string,expected:{sha256:string;byteLength:number}){
 await copyFile(source,cache,constants.COPYFILE_EXCL);
 try{
  const actual=await fingerprint(cache);
  if(actual.sha256!==expected.sha256||actual.byteLength!==expected.byteLength)throw Error("前镜参照预览复制件校验失败，请重新核对已保存文件。");
 }catch(error){await unlink(cache).catch(()=>{});throw error;}
}
