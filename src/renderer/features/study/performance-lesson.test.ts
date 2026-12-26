import { expect, it } from "vitest";
import type { Draft } from "./techniques";
import type { ProjectWorkspace, Take } from "@shared/types/domain";
import { performanceLessonIssue } from "./performance-lesson";

const clip = {id:"t",shotId:"s",mediaSha256:"a"} as Take;
const card = {role:"正例",candidate:{excerpt:{property:"停顿",attempt:"a",from:1,to:2,releaseId:"first"}},
  lesson:{kind:"本剧偏好"}} as unknown as Draft;
const trial = (reason:string,hash:string, release:string, status:string) => {
  const order = [{takeId:"t",hash:"a"},{takeId:"other",hash}];
  const t = {...clip,candidateReview:{verdict:{viewing:{reason,order}}}} as unknown as Take;
  const ws = {project:{id:"p"},takes:[t,{...clip,id:"other",mediaSha256:hash}],deliveryRecords:[
    {projectId:"p",episodeId:"e",createdAt:"2026-01-01",id:release,outputSha256:"ok",exportMode:"formal",
      techQcOk:true,contentQcOk:true,status:"published",usage:[{shotId:"s",takeId:"splice"}]}]} as unknown as ProjectWorkspace;
  const rows = [{take:"t", attempts:[{a:{id:"a",pauseFrom:1,start:2},status}]}] as unknown as
    NonNullable<Parameters<typeof performanceLessonIssue>[3]>;
  return performanceLessonIssue(ws,t,card,rows);
};
it("limits preferences to active comparisons with matching releases and retained pauses", () => {
  const used = "动作和停顿均入片";
  expect(trial("主动比选","b","first",used)).toBeUndefined();
  expect(trial("主动比选","a","first",used)).toBeTruthy();
  expect(trial("主动比选","b","later",used)).toBeTruthy();
  expect(trial("主动比选","b","first","动作入片，停顿未完整保留")).toBeTruthy();
  for (const reason of ["唯一可用","预算妥协","临时占位","系统默认","本次表演例外"])
    expect(trial(reason,"b","first",used)).toBeTruthy();
});
