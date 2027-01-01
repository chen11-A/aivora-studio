import {expect,it} from "vitest";
import type {FilmBeat,FilmOutline} from "../film";
import {shotSecrets} from "./shot-secrets";
it("只替换明确的隐藏道具说明，原稿仍保留，实际出镜冲突不放行",()=>{
  const outline={entities:[{kind:"prop",name:"印章",id:"s"}]} as unknown as FilmOutline;
  const beat={props:["box"],reveal:{show:"递出礼盒",withhold:"盒内印章未现"}} as unknown as FilmBeat;
  const source="递出礼盒；禁止提前揭示 盒内印章未现";
  expect(shotSecrets(outline,[beat],source)).toBe("递出礼盒；包装保持封闭不透光，只能看到外包装");
  expect(beat.reveal?.withhold).toBe("盒内印章未现");
  expect(()=>shotSecrets(outline,[{...beat,props:["s"]}],source)).toThrow();
  expect(shotSecrets(outline,[beat],"台词：印章")).toBe("台词：印章");
});
