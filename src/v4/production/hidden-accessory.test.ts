import {expect,it} from "vitest";
import {shotSecrets} from "./shot-secrets";
import type {FilmOutline,FilmBeat} from "../film";
it("摄影说明不引入被隐藏且未登记的表体，保留人物和对白信息",()=>{
  const outline={entities:[{kind:"prop",name:"表链",id:"chain"}]} as unknown as FilmOutline;
  const text="递出表链；禁止提前揭示 怀表未出现";
  const beat={props:["chain"],reveal:{show:"递出表链",withhold:"怀表未出现"}} as unknown as FilmBeat;
  expect(shotSecrets(outline,[beat],text)).not.toContain("怀表");
  expect(shotSecrets(outline,[{...beat,props:[]}],text)).toBe(text);
  expect(shotSecrets(outline,[beat],"他说：怀表未出现")).toBe("他说：怀表未出现");
  const s="禁止提前揭示 老师尚未出现";
  expect(shotSecrets(outline,[{...beat,reveal:{withhold:"老师尚未出现"}}],s)).toBe(s);
});
