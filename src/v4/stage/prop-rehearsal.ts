import type { ProjectContent } from "../core/types";
import type { DirectorShot } from "../film";
import { propCues, type PropCue } from "../story/shot-cues";
import { stagedDraft } from "../story/staging-notes";
import type { WriterDraft, WriterShot } from "../story/writers-room";
import type { TimelineDocument } from "../timeline";

export type ItemKind = "parcel" | "comb" | "chain" | "other";
export type Item = PropCue & {
  kind: ItemKind; provisional: boolean; look: string;
  entrySupport?: {actor:string;clause:string};
};
type Node = { action:string; start:number; end:number };
export type Gesture = "untie" | "open" | "extract" | "ear" | "lower" | "offer" | "receive" | "release";
export interface PropPlan {
  shot: WriterShot;
  items: Item[];
  nodes: Node[];
  gestures: Partial<Record<Gesture, Node>>;
  issues: string[];
  cues: string[];
  direction: string;
}

export function boundWriter(input:ProjectContent<TimelineDocument>, shot:DirectorShot) {
  const { outline, writers, proposals, adoptedProposalId } = input.film;
  if (!outline || outline.scriptRevision!==input.film.scriptRevision) return;
  const entry = writers?.entries.find(e => "draft-"+e.requestId === outline.scriptRevision);
  const plan = proposals.find(p => p.id === adoptedProposalId);
  const index = plan?.shots.findIndex(s => s.id === shot.id) ?? -1;
  if (!entry || !("shots" in entry.result) || entry.result.round !== 2 || index < 0 ||
      plan?.outlineId!==outline.id || plan?.scriptRevision!==outline.scriptRevision ||
      shot.beatIds.length !== 1 || outline.beats[index]?.id !== shot.beatIds[0]) return;
  const adjustment = writers?.staging;
  const draft = adjustment?.draftId === entry.requestId ? stagedDraft(entry.result,adjustment.notes) : entry.result;
  if (draft.shots[index]) return {draft, index};
}

const comb = /梳子|发梳|木梳|玳瑁梳|梳齿|梳篦|一把[^，。]{0,6}梳|(?<=取)梳/u;
const chain = /表链|细链|链子|项链|银链|金链/u;
const parcel = /礼盒|纸盒|扁盒|包装盒|包裹|包装纸|纸包|盒盖|礼物盒|棉绳/u;
function kindOf(name:string):ItemKind {
  if (parcel.test(name) || /盒|包着/u.test(name)) return "parcel";
  if (comb.test(name) || name === "梳") return "comb";
  if (chain.test(name)) return "chain";
  return "other";
}

const signs:Record<Gesture,RegExp> = {
  untie: /(?:解|拉|松|拆|扯|抽)(?:开|掉|下|散|去)?[^，；。]{0,5}(?:绳|绸带|丝带|带结|蝴蝶结)/u,
  open: /拆封|开盒|(?:揭开|打开|撕开|掀开|拆开|展开|剥开|移开)[^，；。]{0,8}(?:礼|物|包|盖|盒|纸)/u,
  extract: /取出|拿出|抽出|取梳|露出[^，；。]{0,6}梳/u,
  ear: /(?:举|抬|移|比|贴|别|靠|放|停|戴|凑)[^，；。]{0,8}(?:耳|鬓|发际)/u,
  lower: /放低|垂下|落回|收回|放下/u,
  offer: /递出|递给|递向|递盒|交给|交到|伸向|换到|移交|换手|送到/u,
  receive: /接住|接过|托住|托牢|托稳|接稳|接下|握住|接手/u,
  release: /松手|撤手|松开手|放开|抽手/u,
};
const positive = (s:string) => !/不要|不可|没有|未曾|并未|未能|禁止|尚未|不能|不再|不许|下一镜|[未不](?:打开|拆|举|抽|取|解|接|松手|放开|开盒)/u.test(s);
const clauses = (text:string) => text.split(/[，。；、！？,;]+/u).map(k=>k.trim()).filter(Boolean);

function timing(shot:WriterShot) {
  const phrases = clauses(shot.action);
  const timed = shot.timing?.nodes;
  const nodes = timed ? timed.map((n,i) => ({action:n.action,start:(timed[i-1]?.endMs??0)/1000,end:n.endMs/1000}))
    : phrases.map((action,i) => ({action,start:i*shot.seconds/phrases.length,end:(i+1)*shot.seconds/phrases.length}));
  const gestures:PropPlan["gestures"]={};
  for (const n of nodes) {
    const pieces = clauses(n.action);
    pieces.forEach((phrase,j) => {
      if (!positive(phrase)) return;
      const keys = (Object.keys(signs) as Gesture[]).filter(k=>signs[k].test(phrase));
      keys.sort((a,b)=>phrase.search(signs[a])-phrase.search(signs[b]));
      keys.forEach((key,i)=>{
        const d=(n.end-n.start)/pieces.length;
        gestures[key] ??= {action:phrase,start:n.start+d*(j+i/keys.length),end:n.start+d*(j+(i+1)/keys.length)};
      });
    });
  }
  return {nodes,gestures};
}

function design(shot:WriterShot, art:WriterDraft["art"], issues:string[]) {
  const cues = propCues(shot);
  let unlisted = false;
  const text = [shot.start,shot.action,shot.end,...(shot.timing?.nodes.map(n=>n.action)??[])].join("，");
  const visible = clauses(text).filter(positive).join("，");
  const items:Item[]=cues.map((cue,i)=>{
    const look=art?.find(e=>e.name===cue.name)?.look??art?.find(e=>e.name===cue.key)?.look??"";
    let kind = kindOf(cue.name);
    if (kind==="other") kind=kindOf(cue.key);
    if (kind==="other" && i===0 && !shot.propCues && parcel.test(shot.start+look)) kind="parcel";
    return {...cue,kind,provisional:false,look};
  });
  // Older scripts often mention a secondary item only in a visible action. Neither
  // invent an entity in the archived film nor infer its identity for dispatch.
  for (const [kind,pattern] of [["comb",comb],["chain",chain],["parcel",parcel]] as const) {
    const name=pattern.exec(visible)?.[0];
    if (!name || items.some(s=>s.kind===kind)) continue;
    // The structured inventory is exhaustive. Inherited prose can conflict
    // with it, but cannot assign a third object to already occupied hands.
    if (shot.propCues !== undefined) {
      unlisted = true;
      issues.push(name+" 见于起落或动作文字，但未列入本镜持物清单。请核对原文与道具，排练不自动补入。");
      continue;
    }
    const atStart=pattern.test(shot.start);
    const clause=clauses(visible).find(c=>pattern.test(c))??"";
    const holder=shot.cast.find(n=>clause.includes(n)) ?? (kind==="comb" && (items.some(i=>i.kind==="parcel") ||
      /左臂|右臂/u.test(clause)) ? shot.holderIn || shot.holderOut : shot.cast.length===1 ? shot.cast[0]! : "");
    const side=clause.match(/左手|右手|双手|左臂|右臂/u)?.[0] as PropCue["handIn"]|undefined;
    items.push({name,key:name,kind,provisional:true,look:"",holderIn:atStart?holder:"",holderOut:holder,
      handIn:atStart?side??"":"",handOut:side??"",stateIn:"",stateOut:""});
    issues.push(name+" 只见于动作文字，身份、手别和位置均为示意。请在道具表分件登记。");
  }
  return {items,unlisted};
}

// A legacy secondary prop has no dedicated holder fields. Use only a unique,
// explicit subject + holding verb + exact prop in the opening, confirmed by
// the immediately preceding shot. Never promote it into a saved prop cue.
function corroboratedEntry(shot:WriterShot,prior:PropCue[],item:Item) {
  if (shot.propCues || item.provisional || item.holderIn || item.holderOut ||
      shot.props.indexOf(item.name)<1) return;
  const previous=prior.filter(p=>p.key===item.key);
  if (previous.length!==1 || !previous[0]!.holderOut) return;
  const matching=clauses(shot.start).filter(c=>c.includes(item.name));
  if (matching.length!==1 || !positive(matching[0]!)) return;
  const clause=matching[0]!;
  const actors=shot.cast.filter(a=>clause.includes(a));
  if (actors.length!==1 || actors[0]!==previous[0]!.holderOut) return;
  const actor=actors[0]!;
  const verb=clause.slice(clause.indexOf(actor)+actor.length,clause.indexOf(item.name));
  if (!/^(?:的)?(?:手里|手中|[左右双]手|用[左右双]手)?(?:仍然|仍|还|正)?(?:有|拿|持|握|攥|捏|握住|捧|托)(?:着|住)?$/u.test(verb)) return;
  if (verb.endsWith("有") && !/手里|手中/u.test(verb)) return;
  return {actor,clause};
}

/** Review the current shot and the preceding cut only. Never use a private
 * note, another shot's prop or the locally inferred hand as a prompt. */
export function propPlan(draft:WriterDraft,index:number):PropPlan {
  const shot=draft.shots[index]!;
  const issues:string[]=[];
  const {items,unlisted}=design(shot,draft.art,issues);
  const {nodes,gestures}=timing(shot);
  const prev=draft.shots[index-1];
  const prior=prev && prev.location===shot.location ? propCues(prev):[];
  const cues:string[]=[];
  const instructions=new Set<string>();
  if (items.length && !shot.timing) issues.push("本稿未标秒点，按动作分句估时。请核接触、松手和首次露出帧。");
  for (const item of items.filter(i=>!i.provisional)) {
    const {key,name,holderIn:a,holderOut:b,handIn:u,handOut:v,stateIn:s,stateOut:e}=item;
    const before=prior.find(c=>c.key===key);
    const entry=corroboratedEntry(shot,prior,item);
    if (entry) {
      item.entrySupport=entry;
      issues.push(name+" 起持依据为上镜落持与本镜“"+entry.clause+"”。仅示意起幅，手别、落持待核。");
    } else if (!a || !b) issues.push(name+" 起止承载者不全。核对桌面、落点与起手。");
    if (a && a!=="桌面" && !u || b && b!=="桌面" && !v) issues.push(name+" 手别不全。指定人物自身的手，反打不换手。");
    if (!item.look) issues.push(name+" 缺统一外观。补材质、颜色和形状，核对裁后实帧。");
    if (!before && prior.length && prior.some(c=>c.holderOut===a && a && a!=="桌面"))
      issues.push(name+" 与上镜同持有人但实物身份未接上。核对是否改名或换物。");
    if (before) {
      const oldLook=draft.art?.find(r=>r.name===before.name)?.look;
      if (oldLook && item.look && oldLook!==item.look) issues.push(key+" 同一实物出现两套定妆，核对包装和材质。");
      if ((before.holderOut && a && before.holderOut!==a) || (before.handOut && u && before.handOut!==u) ||
          (before.stateOut && s && before.stateOut!==s)) issues.push(key+" 与上镜落幅不符。核对换手、拆封或另补过渡。");
    }
    const show=(actor:string,side:string,state:string)=>[actor||"承载待定",side,state].filter(Boolean).join("·");
    cues.push(name+"　"+(entry?entry.actor+"（上镜与起幅互证，手别待核）":show(a,u,s))+" → "+show(b,v,e));
    if (a && b && ![a,b].includes("桌面") && (a!==b || (u && v && u!==v))) {
      if (!gestures.receive || !gestures.release || gestures.receive.end>gestures.release.end)
        issues.push(name+" 缺先接稳再松开的独立时点。补出双方同时接触的瞬间。");
      else if (shot.propCues) instructions.add("易手时同一实物先接稳再松开，交接不断开。");
    }
    if (item.kind==="parcel" && gestures.open && /系着|系绳|打结/u.test(s+shot.start) && !gestures.untie)
      issues.push(name+" 起幅系绳，但未排解绳节点。");
  }
  for (const actor of shot.cast) {
    if (!draft.art?.some(a=>a.name===actor)) issues.push(actor+" 缺统一人物定妆，核对发型、衣袖和外观。");
    for (const phase of ["In","Out"] as const) {
      const set=new Set<string>();
      for (const p of items.filter(x=>(phase==="In"?x.holderIn:x.holderOut)===actor && !x.provisional)) {
        const hand=phase==="In"?p.handIn:p.handOut;
        for (const side of hand==="双手"?["左手","右手"]:hand?[hand]:[]) {
          if (set.has(side)) issues.push(actor+side+(phase==="In"?"起幅":"落幅")+"同时占用多个道具，核对收纳或换手。");
          set.add(side);
        }
      }
    }
  }
  if (items.length>1 && items.every(i=>!i.provisional) && shot.propCues)
    instructions.add("各件外观与持物关系分开保持，不复制、不互换。");
  if (gestures.ear && gestures.extract && gestures.ear.end<=gestures.extract.end)
    issues.push("耳侧动作早于取出。先核露出的物件和持物手。");
  if (items.some(i=>i.kind==="parcel") && gestures.extract && !gestures.open && !/已(?:经)?打?开/u.test(shot.start))
    issues.push("取物前未排开盖或展开包装，首次露出待核。");
  if (items.filter(i=>i.kind==="parcel").length>1 && (gestures.open || gestures.untie))
    issues.push("出现多件包装，拆封对象不唯一。请拆分动作或逐件核对。");
  return {shot,items,nodes,gestures,issues:[...new Set(issues)],cues,direction:unlisted?"":[...instructions].join("")};
}

export function revealTime(plan:PropPlan,item:Item) {
  const hidden=/盒内|包内|藏在|封在|未露|不可见/u.test(item.stateIn);
  const box=plan.items.some(p=>p.kind==="parcel" && p.key!==item.key);
  if (box && item.kind==="comb" && !/手中|已取出|已露出/u.test(item.stateIn) &&
      (hidden || plan.gestures.extract || (!item.holderIn && plan.gestures.open)))
    return plan.gestures.extract?.start??plan.gestures.open?.end??Infinity;
  return hidden ? Infinity : 0;
}

export function propReview(input:ProjectContent<TimelineDocument>,shot:DirectorShot) {
  const bound=boundWriter(input,shot);
  if (!bound) return {issues:[] as string[],cues:[] as string[],direction:""};
  const {issues,cues,direction}=propPlan(bound.draft,bound.index);
  const entities=input.film.outline!.entities;
  const names=new Set(entities.filter(e=>shot.referenceEntityIds.includes(e.id)).map(e=>e.name));
  const data=bound.draft.shots[bound.index]!;
  return {issues,cues,direction:[...data.cast,...propCues(data).map(p=>p.key)].every(n=>names.has(n)) ? direction : ""};
}
