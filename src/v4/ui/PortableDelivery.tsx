import {useMemo,useState} from "react";
import type {Snapshot} from "../app/contracts";
import type {ExtraDesktopResponse} from "../app/extra-contracts";
import {isRetimed,type RenderPlan} from "../timeline";
import {languagePictureBasis,languagePictureInput,type LanguagePictureInput,type LanguagePictureReview} from "../production/language-picture";
import {overlayTimelineBasis} from "../overlay/domain";
export function PortableDelivery({snapshot,plan,busy}:{snapshot:Snapshot;plan:RenderPlan;busy:boolean}){
 const doc=snapshot.production.subtitleDocuments.find(item=>item.episodeId===snapshot.production.activeEpisodeId)?.document;
 const languages=useMemo(()=>[...new Set(doc?.lines.flatMap(line=>line.variants.map(variant=>variant.language))??[])],[doc]);
 const usable=useMemo(()=>languages.filter(language=>doc?.lines.every(line=>line.variants.some(variant=>variant.language===language)&&(!line.variants.some(variant=>variant.voice)||line.variants.some(variant=>variant.language===language&&variant.voice)))),[doc,languages]);
 const retimed=plan.videoSpans.some(span=>isRetimed(span.retime));
 const overlay=snapshot.production.episodeOverlays?.find(item=>item.episodeId===snapshot.production.activeEpisodeId);
 const composite=!!plan.transitions.length||!!overlay?.document.clips.length;
 const overlayStale=!!overlay&&overlay.timelineBasis!==overlayTimelineBasis(plan);
 const scope=JSON.stringify([snapshot.project.id,snapshot.production.activeEpisodeId,snapshot.revision]);
 const [chosen,setChosen]=useState<{scope:string;languages:string[]}>();
 const [pictureChoices,setPictureChoices]=useState<{scope:string;choices:LanguagePictureReview[]}>();const [result,setResult]=useState<Extract<ExtraDesktopResponse,{kind:"portableDelivery"}>>();const [running,setRunning]=useState(false);const [expanded,setExpanded]=useState(false);const [message,setMessage]=useState<{scope:string;text:string}>();
 const selected=useMemo(()=>chosen?.scope===scope?chosen.languages:doc&&usable.includes(doc.language)?[doc.language]:[],[chosen,scope,doc,usable]);
 const pictures=useMemo(()=>expanded?snapshot.production.takes.flatMap(take=>{
  if(take.stageGuide||take.group||take.staleReason||snapshot.production.takeSelections.some(s=>s.shotId===take.shotId&&(s.locked||s.takeId===take.id)))return [];
  return selected.flatMap(language=>{try{return [{...languagePictureBasis(snapshot,language,take.id),manualReviewed:true as const}];}catch{return [];}});
 }):[],[snapshot,selected,expanded]);
 const [lipResults,setLipResults]=useState<{scope:string;items:Extract<ExtraDesktopResponse,{kind:"lipPicture"}>[]}>();
 const [lipPicks,setLipPicks]=useState<{scope:string;tickets:string[]}>();
 const generated=lipResults?.scope===scope?lipResults.items:[];
 const picked=generated.filter(p=>lipPicks?.scope===scope&&lipPicks.tickets.includes(p.ticket)&&selected.includes(p.language));
 const lipBases=useMemo(()=>expanded?selected.flatMap(language=>snapshot.production.takeSelections.flatMap(sel=>{
  try{return [languagePictureInput(snapshot,language,sel.shotId)];}catch{return [];}
 })):[],[expanded,selected,snapshot]);
 async function generate(basis:LanguagePictureInput){
  setRunning(true);setMessage(undefined);
  try{const r=await window.aivoraV4.request({kind:"generateLipPicture",projectId:snapshot.project.id,revision:snapshot.revision,basis});
   if(r.kind==="lipPicture"){setLipResults(old=>({scope,items:[...(old?.scope===scope?old.items:[]).filter(p=>p.language!==r.language||p.shotId!==r.shotId),r]}));setMessage({scope,text:"口型候选已生成，请播放核对。未替换原片或自动选用。"});}
  }catch(e){setMessage({scope,text:e instanceof Error?e.message:String(e)});}finally{setRunning(false);}
 }
 const choices=pictureChoices?.scope===scope?pictureChoices.choices:[];
 const manualReviews=choices.filter(choice=>selected.includes(choice.language));
 const groups=[...new Map([...pictures,...lipBases].map(p=>[`${p.language}\0${p.shotId}`,{language:p.language,shotId:p.shotId}])).values()];
 const name=(id:string)=>snapshot.assets.find(a=>a.id===id)?.name??id;
 function setPicture(language:string,shotId:string,takeId:string){
  setLipPicks({scope,tickets:[...picked.filter(c=>c.language!==language||c.shotId!==shotId).map(c=>c.ticket),...generated.filter(p=>p.language===language&&p.shotId===shotId&&"lip:"+p.ticket===takeId).map(p=>p.ticket)]});
  const found=pictures.find(p=>p.language===language&&p.shotId===shotId&&p.candidate.takeId===takeId);
  setPictureChoices({scope,choices:[...choices.filter(c=>c.language!==language||c.shotId!==shotId),...(found?[found]:[])]});
 }
 async function exportBundle(){
  if((manualReviews.length||picked.length)&&!window.confirm(`仅本次交付使用以下人工核对回片（工程、原片及其它语种不改动；回片内声音不会混入）：\n${[...picked.map(p=>p.language+" · "+p.shotId+" · 本地口型候选"),...manualReviews.map(r=>`${r.language} · ${name(r.original.assetId)} → ${name(r.candidate.assetId)} · 配音 ${r.voices.map(v=>name(v.assetId)).join("、")}`)].join("\n")}\n请确认已按语种实际查看口型与声音。程序只核实帧和配音依据，不证明口型质量。`))return;
  setRunning(true);setMessage(undefined);
  try{const response=await window.aivoraV4.request({kind:"portableDelivery",projectId:snapshot.project.id,revision:snapshot.revision,languages:selected,...(picked.length?{reviewedLipTickets:picked.map(p=>p.ticket)}:{}),...(manualReviews.length?{manualPictureReviews:manualReviews}:{})});
   if(response.kind==="portableDelivery"){setResult(response);setMessage({scope,text:"可移植多语言交付包已导出"});}
  }catch(e){setMessage({scope,text:e instanceof Error?e.message:String(e)});}finally{setRunning(false);}
 }
 const visibleResult=result?.projectId===snapshot.project.id&&result.manifest.episodeId===snapshot.production.activeEpisodeId?result:undefined;
 return <details className="panel portable-panel" onToggle={e=>setExpanded(e.currentTarget.open)}><summary>多语言可移植交付（字幕与代表音轨分开）</summary>
  <p className="hint">导出实际 MP4、未烧录的 SRT/ASS、完整浮点 PCM 混音、已真实存在的独立音轨、视频独立母版及逐文件摘要。只有实际画面摘要及完整源区间/效果依据相同才共享视频母版。原生混音不被分离，不是干净 M&E，不声称第三方客户端已经验证。共享画面与不同配音不代表口型已经同步。</p>
  {!!doc?.wordHighlightApprovals?.length&&<p className="hint">多语交付的 SRT/ASS 为普通文字字幕；当前语音证据绑定的是原主音轨，自动重建语种配音后不沿用逐词高亮。需要高亮请先确认当前语种并使用实际 MP4 导出。</p>}
  {(composite||retimed)&&<p className="hint">变速、定格、叠化及 V2 按实际画面合成为共享视频母版；字幕另附，不是可编辑剪辑工程。</p>}
  {overlayStale&&<p role="alert">V2 主时间线依据已变化，请重新绑定后再交付。</p>}
  {!languages.length&&<p className="hint">请先为当前分集建立源帧定位字幕。</p>}
  {languages.map(language=><label className="row" key={language}><input type="checkbox" aria-label={`选择交付语种 ${language}`} disabled={!usable.includes(language)||running} checked={selected.includes(language)} onChange={e=>setChosen({scope,languages:e.target.checked?[...selected,language]:selected.filter(item=>item!==language)})}/>{language} · {usable.includes(language)?doc?.lines.some(line=>line.variants.some(variant=>variant.language===language&&variant.voice))?"有已绑定实际配音":"字幕版本，保留已有声音":"字幕或必要的配音版本不完整"}</label>)}
  {!!groups.length&&<details className="candidate-row"><summary>本次交付的语种画面与本地口型（可选）</summary>
   <p className="hint">可选已有等长回片，也可用本地 MuseTalk 1.5 生成候选。仅支持单人持续可见的短镜头；不上传、不自动采用。生成后用已批准的语种配音试听，最终画质和口型需自行核对。</p>
   {groups.map(g=>{const basis=lipBases.find(b=>b.shotId===g.shotId&&b.language===g.language),result=generated.find(p=>p.language===g.language&&p.shotId===g.shotId);
    return <div className="field" key={g.language+"\0"+g.shotId}><label>{g.language} · {snapshot.shots.find(s=>s.id===g.shotId)?.title??g.shotId}
    <select aria-label={`语种回片 ${g.language} ${g.shotId}`} disabled={running||busy} value={result&&picked.includes(result)?"lip:"+result.ticket:(choices.find(c=>c.language===g.language&&c.shotId===g.shotId)?.candidate.takeId??"")} onChange={e=>setPicture(g.language,g.shotId,e.target.value)}>
     <option value="">保留原片</option>{pictures.filter(p=>p.language===g.language&&p.shotId===g.shotId).map(p=><option key={p.candidate.takeId} value={p.candidate.takeId}>{name(p.candidate.assetId)}</option>)}
     {result&&<option value={"lip:"+result.ticket}>本地口型候选（本次交付）</option>}</select></label>
    {basis&&<button disabled={running||busy} aria-label={`生成口型 ${g.language} ${g.shotId}`} onClick={()=>void generate(basis)}>生成本地口型候选</button>}
    {result&&<video controls preload="metadata" aria-label={`口型试听 ${g.language} ${g.shotId}`} src={result.url} style={{maxWidth:"100%"}}/>}</div>;})}</details>}
  <div className="row"><button disabled={busy||running||overlayStale||!plan.totalFrames||!selected.length} onClick={()=>void exportBundle()}>导出所选语种交付包</button>{running&&<button onClick={()=>void window.aivoraV4.request({kind:"cancelRender"})}>取消当前处理</button>}</div>
  {message?.scope===scope&&<p role="status">{message.text}</p>}
  {visibleResult&&<section data-testid="portable-delivery-result"><strong>{visibleResult.manifest.variants.length} 个语种 · {visibleResult.manifest.pictures.length} 个视频母版</strong><p>{visibleResult.directory} · 修订 {visibleResult.revision}{visibleResult.revision===snapshot.revision?"":"（历史版本）"} · 未验证第三方客户端</p>{visibleResult.manifest.variants.map(variant=><p key={variant.language}>{variant.language} · {variant.format.frames} 实际帧 · {variant.samples48k} 样本 · {variant.independentTracks.length} 独立音轨 · 字幕 {variant.subtitleCueCount} 条{variant.manualPictureReviews?.length?` · ${variant.manualPictureReviews.length}个人工回片（口型未验证）`:""}</p>)}<small>清单 SHA256 {visibleResult.manifest.manifestDigest}</small></section>}
 </details>;
}
