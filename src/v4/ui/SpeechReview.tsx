import {useState} from "react";
import type {Snapshot,RevisionEdit} from "../app/contracts";
import type {SpeechReviewRecord} from "../app/speech-review";
import type {SpeechCueSuggestion} from "../core/speech-state";
import {ticksToSeconds} from "../timeline";

const timingLabel={"word-evidence":"有词级时间证据",partial:"部分时间可用",unavailable:"无词级时间证据"};
const comparisonLabel={exact:"文字相同","format-only":"仅书写格式差异",different:"识别与原计划不同","no-source":"无计划原文","no-speech":"未识别出文字"};
const time=(tick:number|null)=>tick===null?"未返回":`${ticksToSeconds(tick).toFixed(3)} s`;

export function SpeechReview({snapshot,lineId,busy,edit,onAudition,onAuditionSelectionChanged}:{snapshot:Snapshot;lineId?:string;busy:boolean;edit(command:RevisionEdit,description:string):void;onAudition?(record:SpeechReviewRecord):void;onAuditionSelectionChanged?():void}){
 const [records,setRecords]=useState<SpeechReviewRecord[]>();
 const [running,setRunning]=useState(false);const [error,setError]=useState("");
 const [recordId,setRecordId]=useState("");const [wordIndexes,setWordIndexes]=useState<number[]>([]);
 const [characterId,setCharacterId]=useState("");const [suggestion,setSuggestion]=useState<SpeechCueSuggestion>();
 const selected=records?.find(item=>item.recordId===recordId);
 const character=snapshot.film.outline?.entities.find(entity=>entity.kind==="character"&&entity.id===selected?.characterId);
 const firstSegment=selected?.words[wordIndexes[0]??-1]?.segmentIndex;
 const validWords=wordIndexes.length>0&&firstSegment!=null&&wordIndexes.every((index,i)=>(i===0||index===wordIndexes[i-1]!+1)&&selected?.words[index]?.segmentIndex===firstSegment);
 const identity={projectId:snapshot.project.id,revision:snapshot.revision};
 function reset(){setWordIndexes([]);setCharacterId("");setSuggestion(undefined);}
 async function refresh(){onAuditionSelectionChanged?.();setRunning(true);setError("");setRecordId("");reset();setRecords(undefined);
  try{const response=await window.aivoraV4.request({kind:"listSpeechReview",...identity,lineId});
   if(response.kind==="speechReview"&&response.projectId===identity.projectId&&response.revision===identity.revision)setRecords(response.records);
  }catch(e){setError(e instanceof Error?e.message:String(e));}finally{setRunning(false);}
 }
 async function suggest(){if(!selected||selected.status!=="current"||!validWords||!characterId)return;setRunning(true);setError("");setSuggestion(undefined);
  try{const response=await window.aivoraV4.request({kind:"suggestSpeechReview",...identity,selection:{recordId:selected.recordId,wordIndexes,characterId,lineId}});
   if(response.kind==="speechSuggestion"&&response.projectId===identity.projectId&&response.revision===identity.revision)setSuggestion(response.suggestion);
  }catch(e){setError(e instanceof Error?e.message:String(e));}finally{setRunning(false);}
 }
 return <details className="speech-review" onToggle={e=>{if(!e.currentTarget.open)onAuditionSelectionChanged?.();}}><summary>语音识别证据 / 人工字幕卡点</summary>
  <p className="hint">{lineId?"只查看选中的字幕条目。":"查看当前分集（包括历史条目）。"}仅显示工程中已保存的实际语音识别记录；本入口不会上传音频、生成新识别或自动修改已采用字幕。说话人编号不等于角色身份。</p>
  <button disabled={busy||running} onClick={()=>void refresh()}>查看已保存语音证据</button>
  {records&&<div data-testid="speech-review-list">{records.length?`${records.length} 条语音证据`:"无已保存的语音识别证据；不代表已经审核。"}
   {!!records.length&&<label className="field">选择证据<select aria-label="语音证据记录" value={recordId} disabled={running} onChange={e=>{onAuditionSelectionChanged?.();setRecordId(e.target.value);reset();}}><option value="">请选择</option>{records.map(record=><option key={record.recordId} value={record.recordId}>{record.status==="current"?"当前依据":"历史依据（不可套用）"} · {record.language} · {record.variantText.slice(0,35)} · {record.createdAt}</option>)}</select></label>}
  </div>}
  {selected&&<article className="candidate-row" data-testid="speech-evidence" data-status={selected.status}>
   <strong>{selected.status==="current"?"当前依据 · 尚未人工复核":"历史依据 · 已失效，不可输出新建议"}</strong>
   <p>计划文本：{selected.variantText}</p><p>实际识别文本：{selected.transcript||"未返回文字"}</p>
   <small>{timingLabel[selected.timingStatus]} · {comparisonLabel[selected.comparison]} · {selected.model} · 原声音频 {snapshot.assets.find(asset=>asset.id===selected.voiceAssetId)?.name??"历史素材"} · SHA256 {selected.voiceSha256.slice(0,12)}</small>
   {onAudition&&selected.status==="current"&&<button disabled={busy||running} onClick={()=>onAudition(selected)}>试听当前证据原声</button>}
   {selected.uncertainty.map((item,index)=><p className="hint" key={index}>{item}</p>)}
   <p className="hint">下列时间是成片主时间轴上的识别词边界（不是视频源帧）；未返回的词没有自行估计时间。</p>
   <ul aria-label="实际识别词区间">{selected.words.map((word,index)=><li key={index}><label><input type="checkbox" aria-label={`选择识别词 ${index+1} ${word.text}`} checked={wordIndexes.includes(index)} disabled={busy||running||selected.status!=="current"||word.startTick===null||word.endTick===null} onChange={e=>{setSuggestion(undefined);setWordIndexes(old=>(e.target.checked?[...old,index]:old.filter(item=>item!==index)).sort((a,b)=>a-b));}}/> {word.text} · {time(word.startTick)} – {time(word.endTick)} · {word.speakerLabel??"说话人未返回"}</label></li>)}</ul>
   {selected.status==="current"&&character&&<><label className="field">人工确认对应台词角色（模型未确认身份）<select aria-label="确认语音台词角色" value={characterId} disabled={running} onChange={e=>{setCharacterId(e.target.value);setSuggestion(undefined);}}><option value="">请人工选择角色</option><option value={character.id}>{character.name}</option></select></label><button disabled={busy||running||!validWords||!characterId} onClick={()=>void suggest()}>核对所选词并生成时间建议</button></>}
   <p className="hint">逐词高亮（不改人工文字）：{selected.highlight.approved?selected.highlight.eligible?"已人工批准，按实返词时间渲染":"审批仍在，回退普通字幕："+selected.highlight.reason:selected.highlight.eligible?"精确文字与词时间可用，请人工确认角色后启用":"不可启用："+selected.highlight.reason}</p>
   {selected.highlight.approved?<button disabled={busy||running} onClick={()=>edit({type:"clearWordHighlight",lineId:selected.lineId,language:selected.language},"移除逐词高亮审批")}>移除逐词高亮审批</button>:selected.highlight.eligible&&<button disabled={busy||running||!characterId} onClick={()=>edit({type:"approveWordHighlight",recordId:selected.recordId,characterId},"批准逐词高亮")}>批准逐词高亮（保留原字幕）</button>}
   {wordIndexes.length>0&&!validWords&&<p className="hint">请选择同一已返回时间组内的连续词；缺失时间或跨组不能拼接。</p>}
  </article>}
  {suggestion&&<article className="candidate-row" data-testid="speech-suggestion"><strong>人工时间建议（未写入字幕）</strong><p>{suggestion.recognizedWords.join(" ")} · {time(suggestion.startTick)} – {time(suggestion.endTick)}</p><small>主时间线区间；只用于人工卡点复核，不自动替换原文、不证明角色身份、口型或表演。现有字幕仍按视频源帧绑定。</small></article>}
  {error&&<p role="alert">{error}</p>}
 </details>;
}
