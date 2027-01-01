import type { WriterShot } from "./writers-room";
import { propCues, propCue, type CueTiming } from "./shot-cues";

const integer = (value: string | undefined) => value && /^(?:0|[1-9]\d*)$/u.test(value) ? Number(value) : NaN;
const parts = (s: string) => s.split(/[，,]/u).map(v=>v.trim());
const modes = { 之前:"before", 同时:"during", 之后:"after" } as const;

export function noteProp(value: string) {
  const [name, spec, ...rest] = value.split(/[=＝]/u).map(s=>s.trim());
  if (!name || !spec || rest.length) throw Error("持物请填写「名称=稳定名,起持,起手,起态,落持,落手,落态」，未知填 -。");
  const values=parts(spec);
  if (values.length!==7 || values.some(v=>!v) || values[0]==="-") throw Error("持物需要一个稳定名及六项起落信息，未知填 -。");
  const [key,holderIn,handIn,stateIn,holderOut,handOut,stateOut]=values.map(v=>v==="-"?"":v);
  const parsed=propCue.safeParse({ name,key,holderIn,handIn,stateIn,holderOut,handOut,stateOut });
  if (!parsed.success) throw Error("手别请填左手、右手、双手、左臂、右臂或 -。");
  return parsed.data;
}

function nodesFrom(value: string) {
  return value.split(/[;；]/u).map(part=>{
    const [ms, action, ...rest]=part.split(/[=＝]/u).map(s=>s.trim());
    if (!action || rest.length || !Number.isSafeInteger(integer(ms)))
      throw Error("节点按「400=松开绳结；900=拿起梳子」填写，时间是该动作完成时的毫秒数。");
    return {action,endMs:integer(ms)};
  });
}

function speechFrom(value: string): Omit<CueTiming,"nodes"> {
  if (value==="未定" || value==="无") return {speech:value==="未定"?"unknown":"none",node:0,speechMs:-1};
  const [mode,node,ms,...rest]=parts(value);
  if (!mode || !Object.hasOwn(modes,mode) || rest.length)
    throw Error("开口按「之后,2,1000」填写。依次为之前、同时或之后，节点序号，开口毫秒数。");
  return {speech:modes[mode as keyof typeof modes],node:integer(node),speechMs:integer(ms)};
}

interface CueRow {field:string;value:string}

/** Apply after visible names, lines and main holders are settled. Never silently
 * keep a hand or an action schedule that belonged to an edited away object. */
export function editCues(shot: WriterShot, rows: readonly CueRow[]) {
  const read=(field:string)=>rows.find(r=>r.field===field)?.value;
  const props=rows.filter(r=>r.field==="持物").map(r=>noteProp(r.value));
  if (props.length || shot.propCues) {
    const old=propCues(shot);
    if (props.some(p=>!shot.props.includes(p.name))) throw Error("持物清单只能指定当前可见道具。");
    if (shot.propCues && read("道具") && shot.props.some(n=>!props.some(p=>p.name===n)))
      throw Error("已改道具，请逐件重填持物，避免沿用旧状态。");
    shot.propCues=shot.props.map(name=>{
      const data=props.find(p=>p.name===name) ?? old.find(p=>p.name===name);
      if(!data) throw Error("缺少持物清单中的道具。");
      return {...data};
    });
    const main=shot.propCues[0];
    if(main && props.some(p=>p.name===main.name)){
      if(!read("起持"))shot.holderIn=main.holderIn;
      if(!read("落持"))shot.holderOut=main.holderOut;
    }
  }
  const nodes=read("节点"), voice=read("开口");
  if (shot.timing && read("表演") && !nodes) throw Error("已改表演，请同步更新动作节点。");
  if (!nodes && !voice) return;
  const list=nodes? nodesFrom(nodes): shot.timing?.nodes;
  if (!list) throw Error("请先填写动作节点。");
  if (shot.line && nodes && !voice) throw Error("已改动作节点，请同步确认开口顺序，未定时写「未定」。");
  shot.timing={nodes:list,...speechFrom(voice??"无")};
}
