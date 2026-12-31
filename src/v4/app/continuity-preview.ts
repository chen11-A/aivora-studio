import {open,unlink} from "node:fs/promises";
import {withRegularContinuityFile,readContinuityChunks,verifiedContinuityFile} from "./continuity-files";

/** Verify the exact private copy that main will publish, never an arbitrary
 * path reopened after Worker validation. Existing cache/output is not ours. */
export async function copyContinuityPreview(source:string,cache:string,expected:{sha256:string;byteLength:number}){
 let created=false;
 try{
  await withRegularContinuityFile(source,expected.byteLength,async(file,size)=>{
   if(size!==expected.byteLength)throw Error("尾帧图片大小不一致。");
   const destination=await open(cache,"wx");created=true;
   try{
    let offset=0;
    await readContinuityChunks(file,size,async chunk=>{
     for(let pos=0;pos<chunk.length;){
      const {bytesWritten}=await destination.write(chunk,pos,chunk.length-pos,offset+pos);
      if(!bytesWritten)throw Error("尾帧预览复制不完整。");
      pos+=bytesWritten;
     }
     offset+=chunk.length;
    });
   }finally{await destination.close();}
  });
  if(!await verifiedContinuityFile(cache,expected))throw Error("尾帧预览复制摘要不一致。");
 }catch(error){
  if(created)await unlink(cache).catch(()=>{});
  if((error as NodeJS.ErrnoException).code==="EEXIST")throw error;
  throw Error("前镜参照预览复制件校验失败，请重新核对已保存文件。",{cause:error});
 }
}
