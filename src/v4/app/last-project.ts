import {instanceKey} from "../core/instance";
import {readFile,writeFile,rename,unlink,stat} from "node:fs/promises";
import {isAbsolute,join} from "node:path";
import {randomUUID} from "node:crypto";
export interface LastProject {directory:string;projectId:string}
export async function readLastProject(path:string):Promise<LastProject|undefined>{
 let data:unknown;
 try{data=JSON.parse(await readFile(path,"utf8"));}
 catch(error){if((error as NodeJS.ErrnoException).code==="ENOENT")return undefined;throw new Error("最近工程记录不可读取，请手动打开工程。");}
 if(!data||typeof data!=="object")throw new Error("最近工程记录无效，请手动打开工程。");
 const value=data as Partial<LastProject>;
 if(typeof value.directory!=="string"||!isAbsolute(value.directory)||typeof value.projectId!=="string"||!value.projectId)throw new Error("最近工程记录无效，请手动打开工程。");
 try{if(!(await stat(join(value.directory,"project.v4.sqlite"))).isFile())throw new Error();}
 catch{throw new Error("最近的 v4 工程目录已移动或缺失，请手动选择工程。");}
 if((data as {instance?:unknown}).instance!==instanceKey(value.directory))throw Error("工程实例已变更或旧记录缺少身份，请手动打开。");
 return {directory:value.directory,projectId:value.projectId};
}
export async function persistLastProject(path:string,value:LastProject):Promise<void>{
 if(!isAbsolute(value.directory)||!value.projectId)throw new Error("最近工程身份无效。");
 const staging=path+"."+randomUUID()+".tmp";
 try{await writeFile(staging,JSON.stringify({...value,instance:instanceKey(value.directory)}),{flag:"wx",mode:0o600});await rename(staging,path);}
 finally{await unlink(staging).catch(()=>{});}
}

