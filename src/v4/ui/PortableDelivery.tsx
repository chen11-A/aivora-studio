import {useState} from "react";
import type {Snapshot} from "../app/contracts";
import type {ExtraDesktopResponse} from "../app/extra-contracts";
import {isRetimed,type RenderPlan} from "../timeline";
import {overlayTimelineBasis} from "../overlay/domain";
export function PortableDelivery({snapshot,plan,busy}:{snapshot:Snapshot;plan:RenderPlan;busy:boolean}){
 const doc=snapshot.production.subtitleDocuments.find(item=>item.episodeId===snapshot.production.activeEpisodeId)?.document;
 const languages=[...new Set(doc?.lines.flatMap(line=>line.variants.map(variant=>variant.language))??[])];
 const usable=languages.filter(language=>doc?.lines.every(line=>line.variants.some(variant=>variant.language===language)&&(!line.variants.some(variant=>variant.voice)||line.variants.some(variant=>variant.language===language&&variant.voice))));
 const retimed=plan.videoSpans.some(span=>isRetimed(span.retime));
 const overlay=snapshot.production.episodeOverlays?.find(item=>item.episodeId===snapshot.production.activeEpisodeId);
 const composite=!!plan.transitions.length||!!overlay?.document.clips.length;
 const overlayStale=!!overlay&&overlay.timelineBasis!==overlayTimelineBasis(plan);
 const [chosen,setChosen]=useState<{revision:number;languages:string[]}>();const [result,setResult]=useState<Extract<ExtraDesktopResponse,{kind:"portableDelivery"}>>();const [running,setRunning]=useState(false);const [message,setMessage]=useState("");
 const selected=chosen?.revision===snapshot.revision?chosen.languages:doc&&usable.includes(doc.language)?[doc.language]:[];
 async function exportBundle(){
  setRunning(true);setMessage("");
  try{const response=await window.aivoraV4.request({kind:"portableDelivery",projectId:snapshot.project.id,revision:snapshot.revision,languages:selected});
   if(response.kind==="portableDelivery"){setResult(response);setMessage("可移植多语言交付包已导出");}
  }catch(e){setMessage(e instanceof Error?e.message:String(e));}finally{setRunning(false);}
 }
 return <details className="panel portable-panel"><summary>多语言可移植交付（字幕与代表音轨分开）</summary>
  <p className="hint">导出实际 MP4、未烧录的 SRT/ASS、完整浮点 PCM 混音、已真实存在的独立音轨、视频独立母版及逐文件摘要。只有实际画面摘要及完整源区间/效果依据相同才共享视频母版。原生混音不被分离，不是干净 M&E，不声称第三方客户端已经验证。</p>
  {!!doc?.wordHighlightApprovals?.length&&<p className="hint">多语交付的 SRT/ASS 为普通文字字幕；当前语音证据绑定的是原主音轨，自动重建语种配音后不沿用逐词高亮。需要高亮请先确认当前语种并使用实际 MP4 导出。</p>}
  {(composite||retimed)&&<p className="hint">变速、定格、叠化及 V2 按实际画面合成为共享视频母版；字幕另附，不是可编辑剪辑工程。</p>}
  {overlayStale&&<p role="alert">V2 主时间线依据已变化，请重新绑定后再交付。</p>}
  {!languages.length&&<p className="hint">请先为当前分集建立源帧定位字幕。</p>}
  {languages.map(language=><label className="row" key={language}><input type="checkbox" aria-label={`选择交付语种 ${language}`} disabled={!usable.includes(language)||running} checked={selected.includes(language)} onChange={e=>setChosen({revision:snapshot.revision,languages:e.target.checked?[...selected,language]:selected.filter(item=>item!==language)})}/>{language} · {usable.includes(language)?doc?.lines.some(line=>line.variants.some(variant=>variant.language===language&&variant.voice))?"有已绑定实际配音":"字幕版本，保留已有声音":"字幕或必要的配音版本不完整"}</label>)}
  <div className="row"><button disabled={busy||running||overlayStale||!plan.totalFrames||!selected.length} onClick={()=>void exportBundle()}>导出所选语种交付包</button>{running&&<button onClick={()=>void window.aivoraV4.request({kind:"cancelRender"})}>取消交付</button>}</div>
  {message&&<p role="status">{message}</p>}
  {result&&<section data-testid="portable-delivery-result"><strong>{result.manifest.variants.length} 个语种 · {result.manifest.pictures.length} 个视频母版</strong><p>{result.directory} · 修订 {result.revision}{result.revision===snapshot.revision?"":"（历史版本）"} · 未验证第三方客户端</p>{result.manifest.variants.map(variant=><p key={variant.language}>{variant.language} · {variant.format.frames} 实际帧 · {variant.samples48k} 样本 · {variant.independentTracks.length} 独立音轨 · 字幕 {variant.subtitleCueCount} 条</p>)}<small>清单 SHA256 {result.manifest.manifestDigest}</small></section>}
 </details>;
}
