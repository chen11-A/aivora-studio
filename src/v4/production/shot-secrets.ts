import type { FilmBeat, FilmOutline } from "../film";

/** Translate a negative visibility note into a positive, observable instruction.
 * Do not leak the name of the prop inside a closed parcel into this shot. */
export function shotSecrets(outline:FilmOutline,beats:FilmBeat[],text:string) {
  for(const b of beats) {
    const rule=b.reveal?.withhold;
    if(!rule)continue;
    const m=/^(包内|盒内|袋中|包装内|盒中)?([^，。；、：:\s]+?)(?:未现|未出现|尚未出现|尚未露出|尚未展示)[。]?$/u.exec(rule.trim());
    if(!m)continue;
    const hidden=outline.entities.find(x=>x.kind==="prop"&&x.name===m[2]);
    if(hidden&&b.props?.includes(hidden.id))throw Error("道具同时列为可见和隐藏，请核对出场时点。");
    const replacement=m[1]?"包装保持封闭不透光，只能看到外包装":
      "画面只保留已交代的可见物品，不增加隐藏道具";
    // A withheld attachment can be deliberately absent from the inventory.
    // Resolve only the explicit chain/body relationship, never a person's absence.
    if(!m[1]&&!hidden){
      if(!/^(?:怀表|手表|表身|表盘|表壳|表体)$/u.test(m[2]!)||
         outline.entities.some(x=>x.name===m[2])||
         !outline.entities.some(x=>x.kind==="prop"&&b.props?.includes(x.id)&&x.name.includes("表链")))continue;
      text=text.replace("禁止提前揭示 "+rule,"只保留已交代的可见物件，按原有配件呈现");
      continue;
    }
    text=text.replace("禁止提前揭示 "+rule,replacement);
  }
  return text;
}
