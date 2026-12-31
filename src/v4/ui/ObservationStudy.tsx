import { useState } from "react";
import type { FindingLink, StudySegment } from "../film/types";
import { currentDirectorProposal } from "../film/validation";
import { techniqueUsable, picture } from "../film/feedback";
import { studyCoverage, sourceContributions } from "../director/learning";
import type { ReviewProps } from "./ObservationDecision";

const tracks = { action:"实际动作", camera:"可见构图与运动", dialogue:"说话人", sound:"声音事件", "manual-cut":"人工切点", inference:"手法假设" };
export function TechniqueForm({snapshot,edit,evidence,studyId}:ReviewProps & {evidence?:FindingLink;studyId?:string}) {
  const [draft, setDraft] = useState({ title:"", applies:"", exclude:"", example:"", counterexample:"" });
  const [confirmed, confirm] = useState(false);
  const version = 1 + Math.max(0,...(snapshot.film.techniques ?? []).filter(t => t.title.trim() === draft.title.trim()).map(t => t.version));
  return <details>
    <summary>从本条证据提炼本剧技法</summary>
    <p className="hint">只存本剧。请写抽象规则，不复制原图、原声或对白。同名新版会停用旧版及其关联指令。</p>
    {(Object.entries({title:"技法名",applies:"适用条件",exclude:"禁用情形（用顿号分隔）",example:"正例",counterexample:"反例"}) as [keyof typeof draft,string][])
      .map(([key,label]) => <label className="field" key={key}>{label}
        <input value={draft[key]} onChange={e=>{ setDraft({...draft,[key]:e.target.value}); confirm(false); }}/>
      </label>)}
    <label><input type="checkbox" checked={confirmed} onChange={e=>confirm(e.target.checked)}/>已核对出处与正反例，仅用于本剧视频镜头建议</label>
    <button disabled={!confirmed || Object.values(draft).some(v => !v.trim())} onClick={() => edit({
      type:"directorDecision",decision:{kind:"technique",technique:{id:crypto.randomUUID(),stage:"video", version,
        ...draft, ...(evidence ? {evidence} : {studyId})}},
    },"保存本剧技法")}>保存技法 v{version}</button>
  </details>;
}

function StudyForm({snapshot, edit}:ReviewProps) {
  const [source,setSource] = useState("");
  const [range,setRange] = useState({start:"0",end:"",mark:"0",text:"",rights:""});
  const [track,setTrack] = useState<keyof typeof tracks>("action");
  const [local,confirm] = useState(false);
  const asset = snapshot.assets.find(a => a.id === source && a.kind === "video");
  const startTick = Math.round(Number(range.start)*240000), endTick = Math.round(Number(range.end)*240000);
  const tick = Math.round(Number(range.mark)*240000);
  return <details>
    <summary>授权原片选段与本机拉片笔记</summary>
    <p>仅登记本人核对的原片时点。动作、声音、切点与解释分开记录，不把补位当成实测。此处不授予云分析、生成引用或传播权限。</p>
    <label className="field">已导入视频
      <select value={source} onChange={e=>{setSource(e.target.value);setRange({start:"0",end:"",mark:"0",text:"",rights:""});confirm(false);}}>
        <option value="">选择授权素材</option>
        {snapshot.assets.filter(a=>a.kind==="video").map(a=><option value={a.id} key={a.id}>{a.name} · {a.sha256.slice(0,12)}</option>)}
      </select>
    </label>
    {asset && <>
      <small>原片 {((asset.durationTick??0)/240000).toFixed(3)} 秒 · 同源已记区间并集 {studyCoverage(snapshot.film.studies ?? [],asset.sha256).map(s =>
        (s.startTick/240000).toFixed(3)+"–"+(s.endTick/240000).toFixed(3)).join(" / ") || "无"}</small>
      <div className="row wrap">
        {(["start","end","mark"] as const).map(key=><label key={key}>{({start:"入秒",end:"出秒（不含）",mark:"标记秒"})[key]}
          <input type="number" step="0.001" min="0" value={range[key]} onChange={e=>{ setRange({...range,[key]:e.target.value});confirm(false); }}/>
        </label>)}
      </div>
      <select aria-label="手记轨道" value={track} onChange={e=>setTrack(e.target.value as typeof track)}>
        {Object.entries(tracks).map(([key,title])=><option key={key} value={key}>{title}</option>)}
      </select>
      <input placeholder="记录原片所见或注明推论" value={range.text} onChange={e=>setRange({...range,text:e.target.value})}/>
      <input placeholder="授权出处与用途范围" value={range.rights} onChange={e=>{setRange({...range,rights:e.target.value});confirm(false);}}/>
      <label><input type="checkbox" checked={local} onChange={e=>confirm(e.target.checked)}/>仅授权本段本机分析</label>
      <button disabled={!local || !range.rights.trim() || !range.text.trim() || !range.start || !range.mark ||
        tick < startTick || tick >= endTick || endTick > (asset.durationTick ?? 0)} onClick={()=>{
        const segment:StudySegment = {id:crypto.randomUUID(),assetId:asset.id,sha256:asset.sha256,startTick,endTick,
          localOnly:true,rightsNote:range.rights, marks:[{track,tick,text:range.text}]};
        edit({type:"directorDecision",decision:{kind:"study",segment}},"保存本机拉片标记");
      }}>按原片摘要保存标记</button>
    </>}
  </details>;
}

export function ObservationStudy({snapshot,edit}:ReviewProps) {
  const [target,setTarget] = useState("");
  const [assessment,setAssessment] = useState("");
  const [instruction,setInstruction] = useState("");
  const [selected,select] = useState("");
  const [accept,setAccept] = useState(false);
  const adopted = currentDirectorProposal(snapshot.film);
  const shots = adopted?.shots.filter(s=>snapshot.scenes.find(x=>x.id===s.sceneId)?.episodeId===snapshot.production.activeEpisodeId) ?? [];
  const contributions = sourceContributions(picture(snapshot));
  return <details className="panel observation-panel">
    <summary>本剧拉片与技法 · 只读素材，逐镜确认</summary>
    <StudyForm snapshot={snapshot} edit={edit}/>
    {snapshot.film.studies?.map(s=><details key={s.id}>
      <summary>{s.revoked?"已撤回":"本机"} · {s.sha256.slice(0,12)} · {s.startTick/240000}–{s.endTick/240000} 秒</summary>
      <p>用途依据 · {s.rightsNote}</p>
      {s.marks.map((m,i)=><p key={i}>{tracks[m.track]} · {m.tick/240000} 秒 · {m.text}</p>)}
      {!s.revoked && <>
        <TechniqueForm snapshot={snapshot} edit={edit} studyId={s.id}/>
        <button onClick={()=>edit({type:"directorDecision",decision:{kind:"withdraw",target:"study",id:s.id}},"撤回本机选段与派生技法")}>撤回本段许可及派生技法</button>
      </>}
    </details>)}
    {snapshot.film.techniques?.map(t=>{
      const allowed=techniqueUsable(snapshot,t);
      return <details key={t.id}>
        <summary>{allowed?"可供提案":"已停用"} · {t.title} v{t.version} · {t.digest?.slice(0,12)}</summary>
        <p>适用 · {t.applies}　禁用 · {t.exclude}</p>
        <p>正例 · {t.example}　反例 · {t.counterexample}</p>
        {allowed && <button onClick={()=>{select(t.id);setTarget("");setAssessment("");setInstruction("");setAccept(false);}}>给一镜提案</button>}
        {!t.revoked && <button onClick={()=>edit({type:"directorDecision",decision:{kind:"withdraw",target:"technique",id:t.id}},"停用本剧技法")}>停用本版本和关联指令</button>}
        {allowed && selected===t.id && <>
          <select aria-label="应用技法的镜头" value={target} onChange={e=>{setTarget(e.target.value);setAccept(false);setAssessment("");setInstruction("");}}>
            <option value="">选择当前已采用计划中的一镜</option>
            {shots.map((s,i)=><option key={s.id} value={s.id}>{i+1} · {s.title} · {s.id.slice(-8)}</option>)}
          </select>
          <p>保留原稿 · {shots.find(s=>s.id===target)?.beatIds.map(id=>snapshot.film.outline?.beats.find(b=>b.id===id)?.text).join(" / ")}</p>
          <input placeholder="逐项核对本镜适用依据及反例" value={assessment} onChange={e=>{setAssessment(e.target.value);setAccept(false);}}/>
          <textarea placeholder="仅本镜新增的原创表演指令" value={instruction} onChange={e=>{setInstruction(e.target.value);setAccept(false);}}/>
          <label><input type="checkbox" checked={accept} onChange={e=>setAccept(e.target.checked)}/>本镜符合条件且不命中反例。仅新增的这句用于另行批准的视频请求。</label>
          <button disabled={!target || !accept || !instruction.trim() || !assessment.trim()} onClick={()=>edit({type:"directorDecision",decision:{
            kind:"applyTechnique",techniqueId:t.id,shotId:target,cardId:crypto.randomUUID(),reviewedAgainst:assessment,instruction,
            createdAt:new Date().toISOString()}},"确认本镜技法指令")}>仅给本镜追加指令</button>
        </>}
      </details>;
    })}
    <details><summary>当前剪辑的来源区间</summary>
      <p>按版本合并重复源窗，承接声另记。变速、转场及声音参与仍需看片核对。未关联最终认可和费用，不计模型成功率或排名。</p>
      {contributions.map(c=><p key={c.key}>{c.layer} · {c.takeId.slice(-10)} · {(c.durationTick/240000).toFixed(3)} 秒</p>)}
    </details>
  </details>;
}
