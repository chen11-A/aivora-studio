import type { ProjectContent } from "../core/types";
import type { DirectorShot, FilmBeat, FilmOutline } from "../film/types";
import { currentDirectorProposal } from "../film/validation";
import { propCues, writerDirection, type PropCue } from "../story/shot-cues";
import type { WriterShot } from "../story/writers-room";
import type { TimelineDocument } from "../timeline";
import { boundWriter, propPlan } from "./prop-rehearsal";

type Review = { rows: string[]; issues: string[]; direction: string };
type Register = { cue: PropCue; id: string };
const unknown = (issue: string): Review => ({rows:[], issues:[issue], direction:""});

// The ordered beat inventory, rather than a translated prop name or a model's
// prose, identifies the physical item. A retimed or restaged draft may no
// longer agree with the event attached to the current director proposal.
function inventory(outline: FilmOutline, shot: DirectorShot, beat: FilmBeat | undefined, cue: WriterShot) {
  if (!beat || shot.beatIds.length!==1 || shot.beatIds[0]!==beat.id || beat.sceneId!==shot.sceneId ||
      beat.recallAfter || (beat.reveal?.withhold??"")!==cue.withhold ||
      (beat.reveal?.show!==writerDirection(cue) && beat.reveal?.show!==writerDirection(cue,true))) return;
  const cues=propCues(cue);
  if (cues.length!==(beat.props?.length??0) || cue.cast.some(name=>!outline.entities.some(e=>
    e.kind==="character" && e.name===name && beat.characterIds?.includes(e.id) &&
    shot.referenceEntityIds.includes(e.id)))) return;
  const out:Register[]=[];
  for (const [i,p] of cues.entries()) {
    const id=beat.props![i]!;
    if (!shot.referenceEntityIds.includes(id) || !outline.entities.some(e=>e.id===id && e.kind==="prop" &&
        e.name===p.key)) return;
    out.push({cue:p,id});
  }
  return out;
}

function grip(actor:string, side:string, state:string) {
  const role=actor ? actor+(actor==="桌面"?"":side||"（手别待核）") : "承载待核";
  return state ? role+"·"+state : role;
}

function checkMatch(c:PropCue, last:PropCue, issues:string[]) {
  if (last.holderOut && c.holderIn && last.holderOut!==c.holderIn)
    issues.push(c.name+" 在剪点处换了持有人。交接必须有接住和松手的依据。");
  else if (last.handOut && c.handIn && last.handOut!==c.handIn)
    issues.push(c.name+" 在剪点处换手。请核对转手过程，切机位不会改变人物自身的手别。");
  else if (last.holderOut!=="桌面" && c.holderIn!=="桌面" &&
           (!last.holderOut || !last.handOut || !c.holderIn || !c.handIn))
    issues.push(c.name+" 在剪点两侧的手别或持有人不全。先查前镜落幅和本镜起幅，不能推定已经换手。");
  if (last.stateOut && c.stateIn && last.stateOut!==c.stateIn)
    issues.push(c.name+" 的状态发生变化。核对中间拆装或放置动作。");
}

const hidden=/未露|未现|未出现|未展示|不可见|不出镜|不能出现|禁止出现|藏在|遮住|不入画/u;
const watch=/怀表|手表|表盘|表壳|表身|表头|腕表|挂表|表面刻度|整表|表体/u;
const watchChain=/表链|表用链/u;
const contents=/取出|拿出|抽出|揭开|拆开|打开|松开|解开|摘下|放下|移开/u;

/** Local cross-cut notes are deliberately separate from generation text.
 * Only fixed camera instructions justified by this shot can leave the editor.
 * Never send an adjacent shot, private line, secret, model inference or note. */
export function propContinuity(input:ProjectContent<TimelineDocument>, shotId:string):Review {
  const proposal=currentDirectorProposal(input.film);
  const shot=proposal?.shots.find(s=>s.id===shotId);
  const outline=input.film.outline;
  if (!proposal || !shot || !outline) return unknown("当前采用分镜与本镜无法对应，持物关系待核。");
  const bound=boundWriter(input,shot);
  if (!bound) return unknown("缺少与当前镜头对应的编剧持物表，请查看本镜剧情节拍。");
  const {draft,index}=bound;
  const cue=draft.shots[index]!;
  const listed=inventory(outline,shot,outline.beats[index],cue);
  if (!listed) return unknown("持物清单、出场范围或剧情时点与采用稿不符，未自动添加道具指令。");

  const rows:string[]=[],issues:string[]=[];
  const prev=proposal.shots[index-1];
  const before=draft.shots[index-1];
  const adjacent=prev && before && prev.sceneId===shot.sceneId &&
    shot.continuityMode!=="cross-scene" && before.location===cue.location;
  const prior=adjacent ? inventory(outline,prev,outline.beats[index-1],before) : undefined;
  if (adjacent && !prior) issues.push("前镜的实物身份或剧情时点待核，本镜不继承前镜落持。");
  const plan=propPlan(draft,index);
  const inferred=plan.items.filter(p=>p.provisional);
  const incomplete=inferred.length>0 || plan.issues.some(i=>i.includes("未列入本镜持物清单"));
  const byId=new Map(prior?.map(p=>[p.id,p.cue]));
  const rules=new Set<string>();
  for (const {cue:c,id} of listed) {
    const last=byId.get(id);
    const start=grip(c.holderIn,c.handIn,c.stateIn);
    const end=grip(c.holderOut,c.handOut,c.stateOut);
    const source=last ? grip(last.holderOut,last.handOut,last.stateOut) :
      prior ? "前镜未列" : adjacent ? "前镜待核" : "本场起点";
    rows.push(c.name+(c.name!==c.key?"（"+c.key+"）":"")+"　"+source+" → "+start+" → "+end);
    const item=plan.items.find(i=>i.key===c.key && !i.provisional);
    if (last) checkMatch(c,last,issues);
    else if (prior) {
      const entry=plan.nodes.some(n=>[c.name,c.key].some(label=>n.action.includes(label)) &&
        contents.test(n.action) && !/未|没有|禁止|不可|不要|下一镜/u.test(n.action));
      issues.push(c.name+(entry?" 为新入画道具，核对取出位置与支撑物。":
        " 前镜未列，核对首次露出、从哪里取出或是否有意省略。"));
    }
    if (item?.kind==="comb") issues.push("对照梳背装饰、梳齿朝向和收起位置。");
    const delayed=cue.withhold.split(/[。；，]/u).some(s=>hidden.test(s) &&
      (s.includes(c.name)||s.includes(c.key)));
    if (delayed) {
      issues.push(c.name+" 同时列为本镜道具且受隐藏限制。先核对何时允许出现。");
      continue;
    }
    // An unregistered second object cannot add a prop to the request. A
    // separately listed lead can still carry its own verified shape.
    if (incomplete && (c!==listed[0]?.cue || ![cue.action,cue.start,cue.end].some(text=>
        text.includes(c.name) || text.includes(c.key)))) continue;
    if (watchChain.test(c.name) || watchChain.test(c.key)) {
      const look=item?.look??"";
      // A watch and its chain can legitimately appear together. Do not impose
      // a detached-chain instruction on such a shot, even if its title says otherwise.
      const material=[...listed.flatMap(p=>[p.cue.key,p.cue.name]),cue.start,cue.end,cue.action,look,
        c.stateIn,c.stateOut,...plan.nodes.map(n=>n.action)].join("，");
      if (watch.test(material.replaceAll("怀表链","表链")) || listed.some(p=>p.cue.key==="表"||p.cue.name==="表"))
        issues.push("表链与表体可能同场，请核对它们是分离还是相连。");
      else {
        issues.push("表链收拢时核对两端与链节，检查掌心的高光是否被误看成表壳。");
        if (!hidden.test(c.stateIn+c.stateOut))
          rules.add("表链弯曲或收拢时仍可辨认链节和两端，" +
            (/无坠|不带挂件|无挂件/u.test(look) ? "从头到尾只见同一条链身和原有收口。" : "保持原有轮廓与配件。"));
      }
    }
    const a=c.holderIn,b=c.holderOut;
    if (a && b && a!==b && cue.cast.includes(a) && cue.cast.includes(b)) {
      const offer=plan.gestures.offer;
      if (offer && ((!incomplete && listed.length===1) || offer.action.includes(c.name) || offer.action.includes(c.key)) &&
          !/画外|不可见|省略|遮住|未接|不接|不松|未松|不能|不得|下一镜|未递|不递/u.test(
            [cue.action,cue.start,cue.end,cue.withhold,c.stateIn,c.stateOut,...plan.nodes.map(n=>n.action)].join("，")))
        rules.add("交接时让接物的手、递物的手和同一件实物同时可见，接稳再松手。");
      else issues.push(c.name+" 起落持有人不同，核实交接是否需要在画内完成。");
    }
  }
  for (const p of prior??[]) {
    if (listed.some(v=>v.id===p.id) || !p.cue.holderOut || p.cue.holderOut==="桌面") continue;
    issues.push("前镜由"+p.cue.holderOut+"持有的"+p.cue.name+"本镜未列，核对放置、收纳或出画位置。");
  }
  if (cue.withhold) rows.push("本镜有暂缓揭示要求，请核对道具外形、附属物与首次可见时刻。");
  for (const p of inferred)
    issues.push(p.name+" 只见于动作文字，请核对实物、持有人与换手过程，未据此追加拍摄指令。");
  if (incomplete && !inferred.length) issues.push("动作提到未登记物件，需核对持物清单。");
  return {rows,issues:[...new Set(issues)],direction:[...rules].join("")};
}
