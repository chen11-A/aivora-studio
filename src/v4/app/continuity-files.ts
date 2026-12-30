import {constants,type BigIntStats} from "node:fs";
import {lstat,open,type FileHandle} from "node:fs/promises";
import {createHash} from "node:crypto";
import {checkAbort} from "../media/process";

const identity=(info:BigIntStats)=>[info.dev,info.ino,info.size,info.mtimeNs,info.ctimeNs].join(":");

/** Only the selected fixed manifest or sibling PNG. Never follow its link to
 * another file; verify the actual opened identity before and after bounded IO. */
export async function withRegularContinuityFile<T>(path:string,maxBytes:number,
 read:(file:FileHandle,size:number)=>Promise<T>,signal?:AbortSignal):Promise<T>{
 checkAbort(signal);
 const listed=await lstat(path,{bigint:true});
 if(!listed.isFile()||!Number.isSafeInteger(maxBytes)||maxBytes<1||listed.size<1n||listed.size>BigInt(maxBytes))throw Error("尾帧校验文件不是有效普通文件或超出允许大小。");
 const flags=constants.O_RDONLY|(process.platform==="win32"?0:constants.O_NOFOLLOW??0);
 const file=await open(path,flags);
 try{
  const expected=identity(listed);
  if(identity(await file.stat({bigint:true}))!==expected)throw Error("尾帧校验文件打开时已变化。");
  const result=await read(file,Number(listed.size));checkAbort(signal);
  const after=await lstat(path,{bigint:true});
  if(!after.isFile()||identity(after)!==expected||identity(await file.stat({bigint:true}))!==expected)throw Error("尾帧校验文件读取时已变化。");
  return result;
 }finally{await file.close();}
}

export async function readContinuityChunks(file:FileHandle,size:number,consume:(chunk:Buffer)=>void|Promise<void>,signal?:AbortSignal){
 const buffer=Buffer.alloc(Math.min(size,64*1024));
 for(let offset=0;offset<size;){
  checkAbort(signal);
  const {bytesRead}=await file.read(buffer,0,Math.min(buffer.length,size-offset),offset);
  if(!bytesRead)throw Error("尾帧校验文件长度已变化。");
  await consume(buffer.subarray(0,bytesRead));offset+=bytesRead;
 }
}

export async function verifiedContinuityFile(path:string,expected:{sha256:string;byteLength:number},signal?:AbortSignal):Promise<boolean>{
 return withRegularContinuityFile(path,expected.byteLength,async(file,size)=>{
  if(size!==expected.byteLength)return false;
  const hash=createHash("sha256");await readContinuityChunks(file,size,chunk=>{hash.update(chunk);},signal);
  return hash.digest("hex")===expected.sha256;
 },signal);
}
