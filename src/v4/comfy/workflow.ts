import { createHash } from "node:crypto";
import { canonicalJson } from "../core/json";
import type { TrustedComfyInstance } from "./network";
import type { MediaProbe } from "../media";
import { loopback } from "./network";

export interface ComfyTarget{readonly projectId:string;readonly targetId:string;readonly revision:string}
export type BindingRole="reference-image"|"control-video";
export interface ComfyBinding{
  readonly assetId:string;
  readonly sha256:string;
  readonly mimeType:"image/png"|"image/jpeg"|"video/mp4";
  readonly nodeId:string;
  readonly role:BindingRole;
}
export interface ComfyNode{class_type:string;inputs:Record<string,unknown>}
export type ComfyWorkflow=Record<string,ComfyNode>;
export interface PreparedComfyJob{
  readonly id:string;
  readonly instance:TrustedComfyInstance;
  readonly target:ComfyTarget;
  readonly attemptId:string;
  readonly workflowJson:string;
  readonly bindings:readonly ComfyBinding[];
  readonly outputNodeId:string;
  readonly outputKind:"image"|"video";
}
export interface NodeInfo{
  input:{required?:Record<string,unknown>;optional?:Record<string,unknown>};
  output:string[];
  python_module?:string;
  api_node?:boolean;
  output_node?:boolean;
}
export type ComfyObjectInfo=Record<string,NodeInfo>;
export const sha256=(data:string|Uint8Array):string=>createHash("sha256").update(data).digest("hex");
const ID=/^[0-9]{1,9}$/;
const HASH=/^[a-f0-9]{64}$/;
const PLACEHOLDER="__AIVORA_INPUT__";
const knownModules:Record<string,string>={
  CheckpointLoaderSimple:"nodes",CLIPTextEncode:"nodes",EmptyLatentImage:"nodes",KSampler:"nodes",VAEDecode:"nodes",VAEEncode:"nodes",
  SaveImage:"nodes",LoadImage:"nodes",UNETLoader:"nodes",CLIPLoader:"nodes",VAELoader:"nodes",
  ModelSamplingSD3:"comfy_extras.nodes_model_advanced",WanVaceToVideo:"comfy_extras.nodes_wan",TrimVideoLatent:"comfy_extras.nodes_wan",
  LoadVideo:"comfy_extras.nodes_video",GetVideoComponents:"comfy_extras.nodes_video",CreateVideo:"comfy_extras.nodes_video",SaveVideo:"comfy_extras.nodes_video",
};
export const reviewedNodeNames=Object.keys(knownModules);
const modelFields=new Set(["ckpt_name","unet_name","clip_name","vae_name"]);
const plain=(value:unknown):value is Record<string,unknown>=>!!value&&typeof value==="object"&&!Array.isArray(value)&&
  [Object.prototype,null].includes(Object.getPrototypeOf(value));
const text=(v:unknown):v is string=>typeof v==="string"&&v.trim().length>0;
function link(v:unknown):v is [string,number]{return Array.isArray(v)&&v.length===2&&typeof v[0]==="string"&&ID.test(v[0])&&Number.isSafeInteger(v[1])&&v[1]>=0;}
function direct(v:unknown,nodeId:string,slot=0):boolean{return link(v)&&v[0]===nodeId&&v[1]===slot;}
function workflow(raw:unknown):ComfyWorkflow{
  if(!plain(raw)||Object.keys(raw).length<1||Object.keys(raw).length>128)throw new Error("只接受有界 ComfyUI API prompt JSON，不接受 UI 画布或任意脚本。");
  const entries=Object.entries(raw).map(([id,value])=>{
    if(!ID.test(id)||!plain(value)||!text(value.class_type)||!Object.hasOwn(knownModules,value.class_type)||!plain(value.inputs))throw new Error("Workflow 含未审核节点或无效节点格式。");
    if(Object.keys(value).some(k=>!["class_type","inputs","_meta"].includes(k)))throw new Error("Workflow 含未支持的节点配置。");
    const inputs:Record<string,unknown>={};
    for(const [k,v] of Object.entries(value.inputs)){
      if(!/^[A-Za-z_][A-Za-z_0-9.]*$/.test(k)||k==="__proto__"||!(link(v)||typeof v==="string"||typeof v==="boolean"||typeof v==="number"&&Number.isFinite(v)))throw new Error("Workflow 输入必须为已支持的字面值或明确节点连线。");
      inputs[k]=v;
    }
    return [id,{class_type:value.class_type,inputs}];
  });
  return Object.fromEntries(entries) as ComfyWorkflow;
}
function graphCheck(g:ComfyWorkflow,bindings:readonly ComfyBinding[],out:string):"image"|"video"{
  const output=g[out];
  if(!output||!["SaveImage","SaveVideo"].includes(output.class_type))throw new Error("需指定一个正式 SaveImage 或 SaveVideo 输出节点。");
  const visited=new Set<string>(),active=new Set<string>();
  function walk(id:string){
    if(active.has(id))throw new Error("Workflow 存在循环连线。");
    if(visited.has(id))return;
    const n=g[id];if(!n)throw new Error("Workflow 连线指向缺失节点。");
    active.add(id);for(const v of Object.values(n.inputs))if(link(v))walk(v[0]);
    active.delete(id);visited.add(id);
  }
  walk(out);
  if(visited.size!==Object.keys(g).length||Object.entries(g).some(([id,n])=>id!==out&&["SaveImage","SaveVideo"].includes(n.class_type)))throw new Error("Workflow 含未连接或额外输出节点。");
  const vaceConsumes=(predicate:(node:ComfyNode)=>boolean):boolean=>Object.entries(g).some(([id,node])=>
    node.class_type==="WanVaceToVideo"&&typeof node.inputs.strength==="number"&&node.inputs.strength>0&&predicate(node)&&
    Object.values(g).some(sampler=>sampler.class_type==="KSampler"&&direct(sampler.inputs.positive,id,0)&&
      direct(sampler.inputs.negative,id,1)&&direct(sampler.inputs.latent_image,id,2)));
  const bound=new Set<string>();
  for(const b of bindings){
    if(!text(b.assetId)||!HASH.test(b.sha256)||!ID.test(b.nodeId)||bound.has(b.nodeId))throw new Error("引用素材身份或绑定重复。");
    bound.add(b.nodeId);
    const n=g[b.nodeId];
    if(b.role==="reference-image"){
      if(!n||n.class_type!=="LoadImage"||n.inputs.image!==PLACEHOLDER||!["image/png","image/jpeg"].includes(b.mimeType))throw new Error("参考图必须绑定 LoadImage.image 占位输入。");
      const realUse=output.class_type==="SaveVideo"?vaceConsumes(x=>direct(x.inputs.reference_image,b.nodeId)):
        Object.entries(g).some(([id,x])=>x.class_type==="VAEEncode"&&direct(x.inputs.pixels,b.nodeId)&&
          Object.values(g).some(sampler=>sampler.class_type==="KSampler"&&direct(sampler.inputs.latent_image,id)));
      if(!realUse)throw new Error("参考图未连接到真实消费图像的参考槽位。");
    }else if(b.role==="control-video"){
      if(!n||n.class_type!=="LoadVideo"||n.inputs.file!==PLACEHOLDER||b.mimeType!=="video/mp4"||output.class_type!=="SaveVideo")throw new Error("控制视频必须绑定实际视频 LoadVideo.file，而非首帧图片。");
      const extract=Object.entries(g).find(([,x])=>x.class_type==="GetVideoComponents"&&direct(x.inputs.video,b.nodeId));
      if(!extract||!vaceConsumes(x=>direct(x.inputs.control_video,extract[0],0)))
        throw new Error("控制视频实际帧没有连接到 WanVaceToVideo.control_video 并被实际 KSampler 消费。");
    }else throw new Error("未支持的素材控制类型。");
  }
  for(const [id,n] of Object.entries(g)){
    if(["LoadImage","LoadVideo"].includes(n.class_type)&&!bound.has(id))throw new Error("所有本地媒体加载器必须绑定本次批准素材。");
  }
  if(output.class_type==="SaveVideo"){
    const codec=output.inputs["format.codec"]??output.inputs.codec;
    if(output.inputs.format!=="mp4"||!["auto","h264"].includes(String(codec))||
       (output.inputs["format.codec"]!==undefined&&output.inputs.codec!==undefined)||
       (output.inputs["format.codec.encoding"]!==undefined&&output.inputs["format.codec.encoding"]!=="auto"))
      throw new Error("本轮视频输出仅接受明确 MP4（auto/H264）配置。");
  }
  return output.class_type==="SaveImage"?"image":"video";
}
/** Smallest native 4n+1 generation length that retains every approved edit frame. */
export function vaceTailHoldFrames(editFrames:number):number {
  if(!Number.isSafeInteger(editFrames)||editFrames<1)throw new Error("控制指导片编辑帧数无效。");
  return (5-editFrames%4)%4;
}
/** The reviewed direct VACE path consumes frames, not timestamps. Never silently
 * truncate, pad, retime or count reference-latent frames as the guide. */
export function validateControlVideoTiming(raw:unknown,outputNodeId:string,controlNodeId:string,video:Pick<NonNullable<MediaProbe["video"]>,"width"|"height"|"frameCount"|"frameRate">){
  const g=workflow(raw);
  const nodeFrom=(value:unknown,kind:string,slot=0):[string,ComfyNode]=>{
    if(!link(value)||value[1]!==slot||g[value[0]]?.class_type!==kind)throw new Error("控制视频最终输出必须使用可核对帧时序的 VACE 解码与编码链。");
    return [value[0],g[value[0]]!];
  };
  const [,create]=nodeFrom(g[outputNodeId]?.inputs.video,"CreateVideo");
  const [,decode]=nodeFrom(create.inputs.images,"VAEDecode");
  const latent=decode.inputs.samples;
  const trim=link(latent)&&g[latent[0]]?.class_type==="TrimVideoLatent"?nodeFrom(latent,"TrimVideoLatent")[1]:undefined;
  const [,sampler]=nodeFrom(trim?trim.inputs.samples:latent,"KSampler");
  const [vaceId,vace]=nodeFrom(sampler.inputs.latent_image,"WanVaceToVideo",2);
  const [extractId,extract]=nodeFrom(vace.inputs.control_video,"GetVideoComponents");
  if(!direct(extract.inputs.video,controlNodeId)||!direct(sampler.inputs.positive,vaceId,0)||!direct(sampler.inputs.negative,vaceId,1))
    throw new Error("控制视频未驱动最终输出的 VACE 采样链。");
  if((vace.inputs.reference_image!==undefined&&!trim)||
     (trim&&!direct(trim.inputs.trim_amount,vaceId,3)&&!(vace.inputs.reference_image===undefined&&trim.inputs.trim_amount===0)))
    throw new Error("请按 VACE 的原生参考帧裁切值移除参考 latent，不得改变控制片时序。");
  const length=vace.inputs.length;
  if(typeof length!=="number"||!Number.isSafeInteger(length)||length!==video.frameCount)
    throw new Error(`控制片实际 ${video.frameCount} 帧，VACE 长度 ${typeof length==="number"?length:"未明确"}；继续会截断或补帧，请调整工作流长度，不要改变已批准的剪辑范围。`);
  // VACE encodes ((length - 1) // 4) + 1 temporal latent frames; 4n+1
  // is the reviewed native cadence, and one clip requires one latent batch.
  if((length-1)%4!==0||vace.inputs.batch_size!==1)
    throw new Error("直接 VACE 控制片需要 4n+1 帧和单批次，不能自动改动指导片。");
  // Native VACE common_upscale(..., "center") crops a differing aspect.
  // Same-aspect resolution changes preserve the approved framing; a crop has
  // no authorized spatial transform in the direct control contract.
  const width=vace.inputs.width,height=vace.inputs.height;
  if(typeof width!=="number"||typeof height!=="number"||!Number.isSafeInteger(width)||!Number.isSafeInteger(height)||width<1||height<1)
    throw new Error("VACE 控制画幅必须有明确的整数宽高。");
  if(width*video.height!==height*video.width)
    throw new Error(`控制片实际 ${video.width}×${video.height}，VACE ${width}×${height}；画幅不同会中心裁切，不能静默改变批准机位构图。`);
  const fps=create.inputs.fps;
  if(typeof fps==="number"?fps!==video.frameRate.num/video.frameRate.den:!direct(fps,extractId,2))
    throw new Error(`控制片实际帧率 ${video.frameRate.num}/${video.frameRate.den}，输出帧率或 FPS 连线不匹配，不能静默改变动作节奏。`);
  return {width,height};
}
export function jobFingerprint(job:Omit<PreparedComfyJob,"id">):string{return sha256(canonicalJson(job));}
export function prepareComfyJob(instance:TrustedComfyInstance,target:ComfyTarget,attemptId:string,raw:unknown,bindings:readonly ComfyBinding[],outputNodeId:string):PreparedComfyJob{
  loopback(instance);
  if(![target.projectId,target.targetId,target.revision,attemptId].every(text))throw new Error("缺少工程、目标、修订或尝试标识。");
  const g=workflow(raw);
  const outputKind=graphCheck(g,bindings,outputNodeId);
  // Never honor imported output paths. This is replaced with a request-bound
  // file prefix immediately before submission.
  g[outputNodeId]!.inputs.filename_prefix="AIVORA";
  const job={instance:Object.freeze({...instance}),target:Object.freeze({...target}),attemptId,workflowJson:canonicalJson(g),
    bindings:Object.freeze(bindings.map(b=>Object.freeze({...b}))),outputNodeId,outputKind};
  return Object.freeze({...job,id:jobFingerprint(job)});
}
export function parsePrepared(job:PreparedComfyJob):ComfyWorkflow{
  const {id,...payload}=job;
  if(jobFingerprint(payload)!==id)throw new Error("Worker 请求内容已变化。");
  const g=workflow(JSON.parse(job.workflowJson));
  if(graphCheck(g,job.bindings,job.outputNodeId)!==job.outputKind)throw new Error("Worker 输出模式已变化。");
  return g;
}
function specType(spec:unknown):unknown{return Array.isArray(spec)&&spec.length>0?spec[0]:undefined;}
function specOptions(spec:unknown):unknown[]|undefined{
  if(!Array.isArray(spec))return undefined;
  if(Array.isArray(spec[0]))return spec[0];
  if(spec[0]==="COMBO"&&plain(spec[1])&&Array.isArray(spec[1].options))return spec[1].options;
  return undefined;
}
// Current official SaveVideo V3 dynamic combo uses flat dotted keys
// (format.codec, optionally format.codec.encoding). Expand only selected options.
function selectedSpecs(node:ComfyNode,info:NodeInfo):{required:Record<string,unknown>;all:Record<string,unknown>}{
  const required:Record<string,unknown>={},all:Record<string,unknown>={};
  function add(specs:Record<string,unknown>,prefix:string,must:boolean){
    for(const [key,spec] of Object.entries(specs)){
      const name=prefix+key;
      all[name]=spec;if(must)required[name]=spec;
      if(specType(spec)!=="COMFY_DYNAMICCOMBO_V3")continue;
      if(node.class_type!=="SaveVideo"||!["format","format.codec","format.codec.encoding","codec","codec.encoding"].includes(name))throw new Error("未支持的动态节点输入。");
      if(!Object.hasOwn(node.inputs,name)&&!must)continue;
      const options=Array.isArray(spec)&&plain(spec[1])&&Array.isArray(spec[1].options)?spec[1].options:[];
      const selected=options.find(option=>plain(option)&&option.key===node.inputs[name]);
      if(!plain(selected)||!plain(selected.inputs))throw new Error("Worker 视频动态选项不受支持。");
      add(plain(selected.inputs.required)?selected.inputs.required:{},name+".",true);
      add(plain(selected.inputs.optional)?selected.inputs.optional:{},name+".",false);
    }
  }
  add(info.input.required??{},"",true);add(info.input.optional??{},"",false);
  return {required,all};
}
/** Validate actual installed node metadata and available model choices before
 * any upload or prompt. Only reviewed local/core classes can be dispatched. */
export function validateComfyWorkflow(job:PreparedComfyJob,objectInfo:ComfyObjectInfo):ComfyWorkflow{
  const g=parsePrepared(job);
  for(const [id,node] of Object.entries(g)){
    const info=objectInfo[node.class_type];
    if(!info||info.python_module!==knownModules[node.class_type]||info.api_node===true||!info.input||!Array.isArray(info.output))throw new Error(`缺少已审核本地节点或节点来源不符：${node.class_type}`);
    const {required,all}=selectedSpecs(node,info);
    for(const key of Object.keys(required))if(!Object.hasOwn(node.inputs,key))throw new Error(`节点 ${id} 缺少必需输入 ${key}`);
    if(info.output_node===true&&id!==job.outputNodeId)throw new Error("额外输出节点未批准。");
    if(id===job.outputNodeId&&info.output_node!==true)throw new Error("指定节点不是已安装的正式输出。");
    for(const [key,value] of Object.entries(node.inputs)){
      if(!Object.hasOwn(all,key))throw new Error(`节点 ${id} 不支持输入 ${key}`);
      const raw=all[key],kind=specType(raw),choices=specOptions(raw);
      if(link(value)){
        const source=g[value[0]],out=source&&objectInfo[source.class_type]?.output[value[1]];
        if(typeof kind!=="string"||out!==kind)throw new Error("节点输入输出类型不匹配。");
      }else if(modelFields.has(key)){
        if(typeof value!=="string"||!value.endsWith(".safetensors")||value.includes("..")||/^[\\/]|:/.test(value)||!choices||!choices.includes(value))throw new Error(`模型未准备或非已审核安全权重格式：${key}`);
      }else if((node.class_type==="LoadImage"&&key==="image")||(node.class_type==="LoadVideo"&&key==="file")){
        if(value!==PLACEHOLDER)throw new Error("未批准的媒体输入。");
      }else if(choices){
        if(!choices.includes(value))throw new Error(`节点选项未安装：${key}`);
      }else if(kind==="INT"||kind==="FLOAT"){
        const opts=Array.isArray(raw)&&plain(raw[1])?raw[1]:{};
        if(typeof value!=="number"||(kind==="INT"&&!Number.isSafeInteger(value))||
          typeof opts.min==="number"&&value<opts.min||typeof opts.max==="number"&&value>opts.max)throw new Error(`节点数值参数越界：${key}`);
      }else if(kind==="STRING"||kind==="BOOLEAN"){
        if(typeof value!==(kind==="STRING"?"string":"boolean"))throw new Error(`节点字面值类型错误：${key}`);
      }else if(kind==="COMFY_DYNAMICCOMBO_V3"&&node.class_type==="SaveVideo"){
        // selectedSpecs already verified the exact selected option and its nested keys.
        if(typeof value!=="string")throw new Error("视频输出选择无效。");
      }else throw new Error(`节点输入 ${key} 不支持当前字面值或能力结构。`);
    }
  }
  return g;
}
