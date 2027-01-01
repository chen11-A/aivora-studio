import type { DirectorShot } from "../film";
import type { Input } from "./art";
import { arrivals, pageMarks, phases, supportHands, type Observation, type Point } from "./contact";
import { cutState, type CutState } from "./cut-state";
import { findPlan, findReview } from "./studio";

// This is a local review of the current edit, separate from the ability to plan a replacement.
const distance = (a:Point,b:Point) => Math.hypot(a[0]-b[0],a[1]-b[1]);
const gap = (p:Point) => Math.hypot(...p);
const handPhases = ["approach","touch","retreat"];
const afterGrip = ["released","reach","resting"];

export function fingerContinuity(left:Observation, right:Observation, held=false) {
  const lead = "第 "+left.frame+" → "+right.frame+" 帧 · ";
  if (!left.anchor.trim() || left.anchor !== right.anchor || left.attempt !== right.attempt)
    return lead+"实物部位或尝试编号不一致，不能判断指腹接续。";
  if (left.visibility!=="clear" || right.visibility!=="clear") return lead+"指纸关系受遮挡或不明，接续待核。";
  if (held && (left.phase!=="held" || right.phase!=="held"))
    return lead+"未见两侧均标为停稳仍夹持，请核对是否已提前松手或重复抽动。";
  if (!held && (right.phase==="retreat" || left.phase==="touch" && right.phase==="approach"))
    return lead+"指腹有退回记录，请核对切机位时是否重复靠近。";
  if (!held && (!handPhases.includes(left.phase) || !["approach","touch"].includes(right.phase) || left.phase==="retreat"))
    return lead+"缺少两侧的靠近或触纸记录，不能推定动作连续。";
  const a=pageMarks(left), b=pageMarks(right);
  if (!a?.delta || !b?.delta) return lead+"仅有阶段标签，证据不足。请在两帧标齐书脊、压边、纸角和同一指腹。";
  const change=gap(b.delta)-gap(a.delta);
  const label=lead+"页内指纸间距 "+gap(a.delta).toFixed(3)+" → "+gap(b.delta).toFixed(3)+"。";
  // Same normalized page-width/page-height tolerances as the manual contact report.
  if (distance(a.paper,b.paper)>.015) return label+"纸角相对书页改变，先核压边、同页和标点。";
  if (change>.06) return label+"指腹相对纸角疑似退回，切机位后请逐帧核对。";
  if (distance(a.delta,b.delta)>.06 && (held || change>=-.06))
    return label+"指腹与纸角的相对位置跳变，请核换指、重夹或机位误差。";
  return label+"仅比较标点，仍需回看接触过程和手势。";
}

export function releaseContinuity(rows:readonly Observation[], last:number) {
  const released=rows.find(o=>o.phase==="released");
  if (!released) return "待核松手与回探。请分别标出停稳、首次松手、回探（如有）和本镜末帧。";
  const tail=rows.filter(o=>o.frame>released.frame);
  const reach=tail.filter(o=>o.phase==="reach").at(-1);
  const repeat=tail.find(o=>["grip","pull","held","slipped","lifted","touch"].includes(o.phase));
  if (repeat) return "松手后第 "+repeat.frame+" 帧标为"+phases[repeat.phase]+"，请核对是否二次抽纸，另一次尝试须分开记录。";
  const origin=pageMarks(released);
  const lead=reach ? "第 "+reach.frame+" 帧回探。" : "";
  if (!released.anchor.trim() || !origin) return lead+"松手时纸角位置不明，不能排除二次抽纸。";
  let missing=false;
  for (const o of rows) {
    if (o.frame>=released.frame) break;
    const p=pageMarks(o);
    if (!p || o.phase!=="held" || o.anchor!==released.anchor || o.attempt!==released.attempt) missing=true;
    else if (distance(p.paper,origin.paper)>.015) return lead+"夹持至松手之间纸角相对压边移位，需核是否续抽。";
  }
  for (const o of tail) {
    const p=pageMarks(o);
    if (!p || o.anchor!==released.anchor || o.attempt!==released.attempt || !afterGrip.includes(o.phase)) {
      missing=true;
      continue;
    }
    if (distance(p.paper,origin.paper)>.015)
      return lead+"松手后第 "+o.frame+" 帧纸角相对压边移位，请核对二次抽纸或压页变化。";
  }
  if (missing || tail.at(-1)?.frame!==last || (reach && !tail.some(o=>o.frame>reach.frame && o.phase==="resting")))
    return lead+"回探后证据不足。请核对同次尝试，标出回探后的纸面及末帧。";
  return lead+"所标帧未见纸角明显移位，仍需回看松手至末帧，排除两次采样之间又抽又放。";
}

function supportNotes(input:Input,left:Observation|undefined,right:Observation|undefined,rows:Observation[],checkHand:boolean) {
  const result:string[]=[];
  const actor=(id?:string)=>input.film.outline?.entities.find(e=>e.kind==="character" && e.id===id)?.name;
  if (checkHand) {
    const a=left?.supportHand ?? "unknown", b=right?.supportHand ?? "unknown";
    const l=actor(left?.supporterId), r=actor(right?.supporterId);
    const detail="扶页手 · "+(l??"")+" "+supportHands[a]+" → "+(r??"")+" "+supportHands[b]+"。";
    if (a==="unknown" || b==="unknown" || left?.visibility!=="clear" || right?.visibility!=="clear" ||
        !left.anchor.trim() || left.anchor!==right.anchor || (a!=="none" && !l) || (b!=="none" && !r))
      result.push(detail+"依据不足，请核对同页、扶页人和实际手别，画外不能当作松手。");
    else if (a!==b || (a!=="none" && left.supporterId!==right.supporterId))
      result.push(detail+"核对换扶或交接动作，切机位不改变人物手别。");
    else result.push(detail+"人工标记一致，仍需复核袖口、纸页和入画方向。");
  }
  const entries=rows.filter(o=>o.arrival==="enters" || o.arrival==="present");
  if (!entries.length) result.push(rows.some(o=>o.arrival==="off")
    ? "所标帧未见人物入画，请复核其他帧和画外走位。"
    : "人物入画待核。若有新人物，请在首次可见帧标明身份和此前的动作、视线或声音依据。");
  for (const entry of entries) {
    const who=actor(entry.entrantId);
    const cue=entry.entranceCue?.trim();
    result.push("第 "+entry.frame+" 帧 · "+(who??"人物未确认")+" · "+arrivals[entry.arrival??"unknown"]+"。"+
      (who && cue ? "入画依据（人工记录）"+cue+"。请结合前镜和原声复核。" : "入画动机待核，请补人物和可见或可听的线索。"));
  }
  return result;
}

function evidence(input:Input,shot:DirectorShot,cut:CutState,clipId:string) {
  const review=findReview(input,shot);
  if (!review || review.basis!==cut.basis) return [];
  return review.observations.filter(o=>{
    const at=cut.at(o.frame);
    return at && !at.combined && !at.source.stale && at.source.takeId && at.source.sha256 &&
      at.source.retime?.kind!=="hold" && at.source.clipId===clipId;
  }).sort((a,b)=>a.frame-b.frame);
}

/** Only use an actual adjacent clip pair. A director's predicted next shot can differ after editing. */
export function seamNotes(input:Input,prev:DirectorShot,shot:DirectorShot,leftId:string,rightId:string) {
  const a=findPlan(input,prev), b=findPlan(input,shot);
  const newCharacter=shot.referenceEntityIds.some(id=>!prev.referenceEntityIds.includes(id) &&
    input.film.outline?.entities.some(e=>e.id===id && e.kind==="character"));
  if (!a && !b && !findReview(input,prev) && !findReview(input,shot))
    return newCharacter ? ["本镜新增角色参考，请核实是否实际入画、原站位与入画动机。"] : [];
  const upstream=cutState(input,prev), cut=cutState(input,shot);
  const end=upstream.end, first=cut.firstFrame===undefined ? undefined : cut.at(cut.firstFrame);
  if (!end || !first || end.frame+1!==first.frame || end.source.clipId!==leftId || first.source.clipId!==rightId ||
      [first,end].some(x=>x.combined || x.source.stale || !x.source.sha256 || !x.source.takeId || x.source.retime?.kind==="hold"))
    return ["切点混合、定格、来源失效或片段不直接相接，动作接续证据不足。"];
  const before=evidence(input,prev,upstream,leftId), rows=evidence(input,shot,cut,rightId);
  const left=before.find(o=>o.frame===end.frame), right=rows.find(o=>o.frame===first.frame);
  const contact=a?.plan.action==="touch" || b?.plan.action==="pull" || (left && handPhases.includes(left.phase)) ||
    (right && handPhases.includes(right.phase));
  const release=b?.plan.action==="release" || left?.phase==="held" || rows.some(o=>["released","reach"].includes(o.phase));
  const hand=a?.plan.action==="release" || before.some(o=>afterGrip.includes(o.phase)) || !!left?.supportHand || !!right?.supportHand;
  const notes:string[]=[];
  if (a && a.basis!==upstream.basis || b && b.basis!==cut.basis)
    notes.push("排练依据有变化，以下仅对照当前裁窗的有效观察。");
  const l=findReview(input,prev), r=findReview(input,shot);
  if (l && l.basis!==upstream.basis || r && r.basis!==cut.basis)
    notes.push("旧观察与当前画面不符，请重新记录剪点两侧的实帧。");
  if (contact || release) {
    if (!left || !right) notes.push("接续证据不足，请在前镜末帧 "+end.frame+" 和本镜首帧 "+first.frame+" 分别记录同一部位与指腹。");
    else notes.push(fingerContinuity(left,right,release));
    if (contact && !release) {
      const retreat=rows.find(o=>o.frame>first.frame && o.phase==="retreat");
      if (retreat) notes.push("本镜第 "+retreat.frame+" 帧记录到指腹退回，请核实是否重复靠近。");
    }
    if (release) notes.push(cut.spans.length===1 && cut.lastFrame!==undefined
      ? releaseContinuity(rows,cut.lastFrame) : "松手后存在多个片段，请分段复核回探与二次抽纸。");
  }
  if (hand || newCharacter || rows.some(o=>o.arrival)) notes.push(...supportNotes(input,left,right,rows,hand));
  return notes;
}
