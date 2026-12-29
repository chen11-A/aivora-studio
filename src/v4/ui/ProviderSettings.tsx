import {useEffect,useState} from "react";
import type {DesktopResponse} from "../app/contracts";
import {listedRouteChoices,routeDraftReason,type ProviderSettingsRequest,type ProviderSettingsView,type ModelTask} from "../app/provider-settings-contract";
const tasks:Record<ModelTask,string>={director:"导演 / 剧本",image:"参考生图",video:"视频生成",voice:"配音","speech-alignment":"语音对齐",vision:"视觉观察"};
export function ProviderSettings({close,canConfigureMedia}:{close():void;canConfigureMedia:boolean}){
 const [media,setMedia]=useState<Extract<DesktopResponse,{kind:"mediaDoctor"}>>();const [mediaMessage,setMediaMessage]=useState("");
 const [comfyOrigin,setComfyOrigin]=useState("http://127.0.0.1:8188");const [comfyResult,setComfyResult]=useState<Extract<DesktopResponse,{kind:"comfyDoctor"}>>();const [comfyStatus,setComfyStatus]=useState("");
 const [state,setState]=useState<ProviderSettingsView>();const [provider,setProvider]=useState<"google"|"openai">("google");const [label,setLabel]=useState("");const [remoteProjectId,setRemoteProjectId]=useState("");const [key,setKey]=useState("");const [busy,setBusy]=useState(false);const [status,setStatus]=useState("");
 async function request(message:ProviderSettingsRequest){
  setBusy(true);setStatus("");
  try{const result=await window.aivoraV4.request(message);if(result.kind==="providerSettings")setState(result.settings);}
  catch(error){setStatus(error instanceof Error?error.message:String(error));}finally{setBusy(false);}
 }
 useEffect(()=>{void window.aivoraV4.request({kind:"providerSettings"}).then(result=>{if(result.kind==="providerSettings")setState(result.settings);}).catch(error=>setStatus(String(error)));},[]);
 return <div className="settings-backdrop"><section className="panel provider-settings" role="dialog" aria-label="模型与账户设置" aria-modal="true">
  <div className="row between"><h2>模型与账户</h2><button onClick={close}>关闭设置</button></div>
  <p className="hint" role="status">远程模型授权与赠金-only 资金证据未核实；远程派发已关闭。发现模型仅查询官方列表，不产生生成任务，不代表模型可用或免费。</p>
  <p>{state?.secureStorage?"系统密钥库可用":state?"系统密钥库不可用，不会保存密钥":"正在检测系统密钥库"}</p>
  <div className="row wrap"><select aria-label="服务商" value={provider} onChange={e=>setProvider(e.target.value as typeof provider)}><option value="google">Google Gemini</option><option value="openai">OpenAI</option></select>
   <input aria-label="账户名称" placeholder="账户名称" value={label} onChange={e=>setLabel(e.target.value)}/>
   {provider==="openai"&&<input aria-label="OpenAI 项目 ID" placeholder="OpenAI 项目 ID" value={remoteProjectId} onChange={e=>setRemoteProjectId(e.target.value)}/>}
   <input aria-label="API 密钥" type="password" autoComplete="off" value={key} onChange={e=>setKey(e.target.value)}/>
   <button disabled={busy||!state?.secureStorage||!label.trim()||!key.trim()||(provider==="openai"&&!remoteProjectId.trim())} onClick={()=>{void request({kind:"saveProviderAccount",provider,label,apiKey:key,remoteProjectId:provider==="openai"?remoteProjectId:undefined});setKey("");}}>保存至系统密钥库</button></div>
  {state?.accounts.map(account=><article className="panel" key={account.scope.accountId}>
   <div className="row between"><strong>{account.label} · {account.scope.provider}</strong><button disabled={busy} onClick={()=>{if(window.confirm("只查询官方模型目录，不提交生成任务，继续？"))void request({kind:"discoverProviderModels",accountId:account.scope.accountId});}}>查询官方模型</button></div>
   <p className="hint">{account.checkedAt?`${account.models.length} 个目录模型 · 仅已列出，未验证生成权限`:"未查询目录"} · 赠金资格与账单范围未知</p>
   <button disabled={busy} onClick={()=>{if(window.confirm("移除本机保存的此账户密钥与路由？"))void request({kind:"removeProviderAccount",accountId:account.scope.accountId});}}>移除本机账户</button>
  </article>)}
  <h2>任务模型路由</h2><p className="hint">仅列出已实现对应任务适配器的供应商及其目录模型，实际型号能力、账户授权和赠金均未验证。</p>{Object.entries(tasks).map(([task,name])=>{
   const modelTask=task as ModelTask;
   const route=state?.routes.find(item=>item.task===task);
   const accounts=state?.accounts??[];
   const reason=route?routeDraftReason(accounts,route):null;
   const value=route?(reason?"saved-incompatible":JSON.stringify([route.accountId,route.modelId])):"";
   return <label className="field" key={task}>{name}<select aria-label={name+" 模型"} value={value} disabled={busy} onChange={e=>{if(!e.target.value){void request({kind:"clearProviderRoute",task:modelTask});return;}if(e.target.value==="saved-incompatible")return;const [accountId,modelId]=JSON.parse(e.target.value) as [string,string];void request({kind:"chooseProviderRoute",task:modelTask,accountId,modelId});}}><option value="">未配置（不可派发）</option>{reason&&route&&<option value="saved-incompatible" disabled>原配置：{accounts.find(account=>account.scope.accountId===route.accountId)?.label??route.accountId} · {route.modelId}（{reason}；不可派发）</option>}{listedRouteChoices(accounts,modelTask).map(({account,model})=><option key={JSON.stringify([account.scope.accountId,model.id])} value={JSON.stringify([account.scope.accountId,model.id])}>{account.label} · {model.id}（仅目录）</option>)}</select>{reason&&<small>保留旧路由草稿；请明确改选或清除。</small>}</label>;
  })}
  <details><summary>本地媒体工具（外部 FFmpeg）</summary><p className="hint">桌面软件需要 FFmpeg 与 FFprobe。外部安装、PATH 或明确指定可执行文件均可；不会自动联网下载工具。更换路径应先关闭工程。</p><div className="row wrap">{(["checkMediaTools","configureMediaTools","resetMediaTools"] as const).map(kind=><button key={kind} disabled={busy||(kind!=="checkMediaTools"&&!canConfigureMedia)} onClick={()=>{setBusy(true);setMediaMessage("");void window.aivoraV4.request({kind}).then(response=>{if(response.kind==="mediaDoctor")setMedia(response);}).catch(e=>setMediaMessage(e instanceof Error?e.message:String(e))).finally(()=>setBusy(false));}}>{kind==="checkMediaTools"?"检查本地媒体工具":kind==="configureMediaTools"?"选择 FFmpeg / FFprobe":"恢复默认媒体工具"}</button>)}</div>{media&&<div data-testid="media-doctor"><strong>{media.result.message}</strong><p>FFmpeg：{media.result.paths.ffmpegPath} · {media.result.versions.ffmpeg}</p><p>FFprobe：{media.result.paths.ffprobePath} · {media.result.versions.ffprobe}</p>{media.result.checks.map(item=><small key={item.name}>{item.passed?"✓":"✗"} {item.name} · </small>)}</div>}{mediaMessage&&<p role="alert">{mediaMessage}</p>}</details>
  <details><summary>本机 ComfyUI 诊断（可选）</summary><p className="hint">仅连接明确选择的本机环回地址，读取安装节点和设备元数据。不安装插件、下载模型或提交工作流，不证明 GPU 推理可用。</p><div className="row"><input aria-label="本机 ComfyUI 地址" value={comfyOrigin} onChange={e=>{setComfyOrigin(e.target.value);setComfyResult(undefined);}}/><button disabled={busy} onClick={()=>{if(!window.confirm("仅查询本机 ComfyUI 安装元数据，继续？"))return;setBusy(true);setComfyStatus("");setComfyResult(undefined);void window.aivoraV4.request({kind:"inspectComfy",origin:comfyOrigin.trim()}).then(response=>{if(response.kind==="comfyDoctor")setComfyResult(response);}).catch(e=>setComfyStatus(e instanceof Error?e.message:String(e))).finally(()=>setBusy(false));}}>检查本机 ComfyUI</button></div>{comfyResult&&<p>版本 {comfyResult.version} · {comfyResult.nodeCount} 个可审查节点 · {comfyResult.devices.length} 个报告设备 · 仅元数据，未验证推理</p>}{comfyStatus&&<p role="alert">{comfyStatus}</p>}</details>
  {status&&<p role="alert">{status}</p>}
 </section></div>;
}
