import {describe, it, expect} from "vitest";
import { initialRehearsal } from "./rehearsal";
import { rehearsalDirection } from "./direction";

describe("排练动作对接视频", () => {
  const p = {...initialRehearsal("pull",5),contactMode:"first-touch" as const,touchSec:.5,anchor:"内部锚点"};
  it("留缝单次触纸与相对书本的左右分开",()=>{
    const cue=rehearsalDirection(p);
    expect(cue).toContain("0.5秒首次贴住");
    expect(cue).toContain("3.28秒至4秒");
    expect(cue).toContain("右手在书本自身左页");
    expect(cue).not.toMatch(/内部锚点|画左/);
  });
  it("续拍不重复已经完成的动作",()=>{
    expect(rehearsalDirection(p,2)).toContain("1.28秒至2秒");
    expect(rehearsalDirection(p,3.5)).not.toMatch(/首次|托入/);
    expect(rehearsalDirection(p,4)).not.toMatch(/平抽/);
  });
  it("反打余摆不能再撞铃",()=>{
    expect(rehearsalDirection({...initialRehearsal("door",5),camera:"back",ring:"tail"})).toContain("不再撞击");
  });
});
