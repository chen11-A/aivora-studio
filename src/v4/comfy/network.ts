import { request } from "node:http";
import { canonicalJson } from "../core/json";

export interface TrustedComfyInstance {
  readonly origin:string;
  readonly instanceId:string;
  readonly revision:string;
}
export interface ComfyNetworkDependencies {
  readonly currentInstance:()=>TrustedComfyInstance|null;
  readonly timeoutMs:number;
  readonly signal?:AbortSignal;
}
export const MAX_METADATA=16*1024*1024;
export const MAX_FILE=128*1024*1024;
export function loopback(instance:TrustedComfyInstance):{host:string;port:number} {
  const m=/^http:\/\/(127\.0\.0\.1|\[::1\]):([1-9][0-9]{0,4})$/.exec(instance.origin);
  const port=Number(m?.[2]);
  if(!m||port>65535||!instance.instanceId?.trim()||!instance.revision?.trim())throw new Error("ComfyUI 必须是显式批准的数字回环地址和端口。");
  return {host:m[1]==="[::1]"?"::1":"127.0.0.1",port};
}
export function checkScope(instance:TrustedComfyInstance,deps:ComfyNetworkDependencies):void{
  loopback(instance);
  const current=deps.currentInstance();
  if(!current||canonicalJson(current)!==canonicalJson(instance))throw new Error("本地 Worker 实例或批准版本已变化。");
  if(deps.signal?.aborted)throw new Error("本地操作已取消。");
  if(!Number.isSafeInteger(deps.timeoutMs)||deps.timeoutMs<=0||deps.timeoutMs>2_147_483_647)throw new Error("Worker 超时设置无效。");
}
/** Direct TCP to an explicit numeric loopback. No DNS, proxy, redirect, cookie,
 * arbitrary full URL, or generic shell execution. Only internal fixed routes. */
export async function localRequest(instance:TrustedComfyInstance,deps:ComfyNetworkDependencies,path:string,method:"GET"|"POST"="GET",body?:Buffer,type="application/json",max=MAX_METADATA):Promise<Buffer>{
  checkScope(instance,deps);
  const {host,port}=loopback(instance);
  if(!path.startsWith("/")||path.startsWith("//")||/[\r\n]/.test(path))throw new Error("本地 API 路径无效。");
  const response=await new Promise<Buffer>((resolve,reject)=>{
    const controller=new AbortController();
    const signal=deps.signal?AbortSignal.any([deps.signal,controller.signal]):controller.signal;
    const timeout=setTimeout(()=>controller.abort(),deps.timeoutMs);
    if(signal.aborted){clearTimeout(timeout);reject(new Error("本地 Worker 请求已取消。"));return;}
    const req=request({hostname:host,port,path,method,agent:false,signal,headers:body?{"Content-Type":type,"Content-Length":String(body.length)}:{}},res=>{
      if((res.statusCode??0)<200||(res.statusCode??0)>299){res.destroy();reject(new Error(`本地 Worker HTTP ${res.statusCode??0}；不自动重试。`));return;}
      const size=Number(res.headers["content-length"]);
      if(Number.isFinite(size)&&size>max){res.destroy();reject(new Error("本地 Worker 响应超过限定大小。"));return;}
      const parts:Buffer[]=[];let total=0;
      res.on("data",(part:Buffer)=>{total+=part.length;if(total>max){res.destroy();reject(new Error("本地 Worker 响应超过限定大小。"));}else parts.push(part);});
      res.on("error",()=>reject(new Error("本地 Worker 响应中断。")));
      res.on("aborted",()=>reject(new Error("本地 Worker 响应中断。")));
      res.on("end",()=>resolve(Buffer.concat(parts,total)));
    });
    req.once("error",()=>reject(new Error(signal.aborted?"本地 Worker 请求已取消或超时。":"本地 Worker 无法连接；不自动重试。")));
    req.once("close",()=>clearTimeout(timeout));
    req.end(body);
  });
  checkScope(instance,deps);
  return response;
}
export function jsonBody(value:unknown):Buffer{return Buffer.from(canonicalJson(value));}
export async function localJson(instance:TrustedComfyInstance,deps:ComfyNetworkDependencies,path:string,method:"GET"|"POST"="GET",body?:Buffer):Promise<unknown>{
  const bytes=await localRequest(instance,deps,path,method,body);
  try{return JSON.parse(bytes.toString("utf8"));}catch{throw new Error("本地 Worker 响应不是有效 JSON。");}
}
