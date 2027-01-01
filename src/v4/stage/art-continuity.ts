import type { Snapshot } from "../app/contracts";
import type { DirectorShot } from "../film";
import { compileTimeline, type RenderPlan } from "../timeline";
import { artForShot, artKeys, artLabels, layerOf, type ArtKey } from "./art";
import { seamNotes } from "./seam-review";

type Span = RenderPlan["videoSpans"][number];
type Pair = { left:Span; right:Span };
const idOf = (s:Span) => s.shotId ?? s.clipId;

export function adjacentArtCuts(snapshot:Snapshot):Pair[] {
  const spans=compileTimeline(snapshot.timeline).videoSpans;
  return spans.slice(1).flatMap((right,i)=>{
    const left=spans[i]!;
    return idOf(left)===idOf(right) ? [] : [{left,right}];
  });
}

function source(s:Snapshot,shot:DirectorShot,k:ArtKey,frozen:boolean) {
  if (frozen) return "冻结快照";
  if (layerOf(s,"shot",shot.id)?.fields[k]!==undefined) return "镜头";
  if (layerOf(s,"scene",shot.sceneId)?.fields[k]!==undefined) return "场次";
  if (layerOf(s,"project",s.project.id)?.fields[k]!==undefined) return "作品";
  return k==="tone" && s.project.intent?.visualStyle ? "作品意图" : "未指定";
}

function camera(s:Snapshot,shot:DirectorShot,span:Span) {
  const bindings=s.stage.bindings.filter(b=>b.shotId===shot.id && b.sceneId===shot.sceneId &&
    b.clipId===span.clipId && b.assetId===span.assetId && (!b.takeId || b.takeId===span.takeId) &&
    b.sourceInTick<=span.sourceInTick && b.sourceOutTick>=span.sourceOutTick);
  if (bindings.length!==1) return;
  return s.stage.worlds.find(w=>w.sceneId===shot.sceneId)?.cameras.find(c=>c.id===bindings[0]!.cameraId);
}

export function artContinuity(snapshot:Snapshot,prev:DirectorShot,current:DirectorShot,
  provided?:readonly Pair[]):string[] {
  let pairs:readonly Pair[];
  try { pairs=provided??adjacentArtCuts(snapshot); } catch { return ["当前时间线不可解析，无法对照相邻镜头。"]; }
  const cuts=pairs.filter(p=>idOf(p.left)===prev.id && idOf(p.right)===current.id);
  if (!cuts.length) return ["当前时间线没有该相邻剪点，请核对分集、镜号及实际排序。"];
  const a=artForShot(snapshot,prev), b=artForShot(snapshot,current);
  const rows:string[]=[];
  const entities=snapshot.film.outline?.entities ?? [];
  const entity=(id:string)=>entities.find(e=>e.id===id);
  const label=(id:string)=>(entity(id)?.name ?? "未知实体")+" ["+id+"]";
  const size=(v:typeof a)=>v.value.width+"×"+v.value.height+" · "+(v.frozen?"冻结":"随规范更新");
  rows.push("前镜 → 本镜 · "+size(a)+" → "+size(b));
  for (const k of artKeys) {
    const x=a.value.fields[k], y=b.value.fields[k];
    const from=source(snapshot,prev,k,a.frozen), to=source(snapshot,current,k,b.frozen);
    if (x!==y || from!==to) rows.push(artLabels[k]+"："+(x||"未设")+"（"+from+"）→ "+(y||"未设")+"（"+to+"）");
  }
  const ids=new Set([...a.value.entities,...b.value.entities].map(e=>e.entityId));
  if (!ids.size) rows.push("两镜未指定参考实体，无法确认身份或正式图。");
  for (const id of ids) {
    const left=a.value.entities.find(e=>e.entityId===id), right=b.value.entities.find(e=>e.entityId===id);
    if (!left || !right) rows.push(label(id)+(left?" 仅前镜列出":" 仅本镜列出")+"，核对出入画。");
    else if (left.variantId!==right.variantId) rows.push(label(id)+" 变体："+(left.variantId??"母版")+" → "+(right.variantId??"母版"));
    const obj=entity(id);
    if (obj?.kind==="prop" && left) for (const other of b.value.entities) {
      const next=entity(other.entityId);
      if (next?.kind==="prop" && next.id!==id && next.name.trim()===obj.name.trim())
        rows.push("同名道具不同 ID："+label(id)+" / "+label(next.id)+"，请核对实物。");
    }
    const refs=(art:typeof a)=>art.value.references.filter(r=>r.entityId===id &&
      art.references.some(c=>c.id===r.id)).map(r=>r.role+" "+r.id+" / "+r.assetId+" / "+r.sha256).sort();
    const x=refs(a), y=refs(b);
    if (left && right && left.variantId===right.variantId && x.length && x.join("\n")===y.join("\n")) rows.push(label(id)+" 两镜登记同版 "+(left.variantId??"母版")+"，参考 "+x.join("、"));
    if (left && !x.length) rows.push("前镜 "+label(id)+" 缺正式采用图。");
    if (right && !y.length) rows.push("本镜 "+label(id)+" 缺正式采用图。");
    if (x.join("\n")!==y.join("\n")) rows.push(label(id)+" 参考变化："+(x.join("、")||"无")+" → "+(y.join("、")||"无"));
  }
  for (const [side,art] of [["前镜",a],["本镜",b]] as const)
    for (const issue of art.issues) rows.push(side+"："+issue);
  for (const {left,right} of cuts) {
    const l=camera(snapshot,prev,left),r=camera(snapshot,current,right);
    const prefix="第 "+right.outputStartFrame+" 帧 · ";
    rows.push(prefix+(!l || !r ? "机位依据不足，请核对方向与遮挡。"
      : prev.sceneId===current.sceneId && l.id===r.id
        ? "同机位绑定 "+l.name+"，核对运镜、构图及道具落点。"
        : "切机位或换场 "+l.name+" → "+r.name+"，按空间关系核对视线、光向与轴线。"));
    for (const note of seamNotes(snapshot,prev,current,left.clipId,right.clipId)) rows.push(prefix+note);
    for (const [side,span,art] of [["前镜",left,a],["本镜",right,b]] as const) {
      const take=snapshot.production.takes.find(t=>t.id===span.takeId && t.shotId===idOf(span) && t.assetId===span.assetId);
      if (!take || take.staleReason) { rows.push(side+" 缺当前有效片源记录。"); continue; }
      const recorded=take.referenceCandidateIds;
      const planned=art.references.map(c=>c.id);
      if (!recorded.length) rows.push(side+" 回片未记录参考图，不能推定使用了规范图。");
      else if (recorded.some(id=>!planned.includes(id)) || planned.some(id=>!recorded.includes(id)))
        rows.push(side+" 回片参考记录与当前规范不一致，记录为 "+recorded.join("、"));
    }
  }
  rows.push("依据为生效规范、工程登记摘要和回片记录。名称或色调相同不能证明身份，实际画面与模型使用情况需另核。");
  return rows;
}

