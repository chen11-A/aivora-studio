import { describe, it, expect } from "vitest";
import { eventPrompt } from "../film/events";
import type { Snapshot } from "../app/contracts";
import { writerPreview, type WriterEntry } from "./writer-session";
import { decodeWriter, writerArt, writerJob, writerFilm, type WriterDraft, type WriterShot } from "./writers-room";
import { carryProblems, checkCues, propCues, replaceLegacyTiming, timingProblems, writerDirection } from "./shot-cues";
import { stagedDraft } from "./staging-notes";

const give: WriterShot = {
  title:"回赠", cast:["德拉","吉姆"], location:"小屋", props:["礼盒"], holderIn:"吉姆", holderOut:"德拉",
  speaker:"", line:"", seconds:4, action:"吉姆把礼盒交给德拉。", camera:"正面固定", framing:"medium", focus:"礼盒",
  start:"吉姆拿着礼盒", end:"德拉托着礼盒", reveal:"交接", withhold:"尚未拆开", sourceQuote:"the parcel",
};
const open: WriterShot = {
  ...give, title:"拆盒", props:["手中礼物"], holderIn:"德拉", holderOut:"德拉", speaker:"德拉", line:"我会留长。",
  action:"德拉解开绳结再掀开盒盖。", focus:"手中礼物", start:give.end, end:"德拉打开礼盒", reveal:"已拆开", withhold:"",
};
const old:WriterDraft = {round:2, analysis:["先交接，后拆封。"], shots:[give,open],art:[{name:"礼盒",look:"浅蓝色细白绳"}]};
const notes = [
  "1|节点|800=吉姆递盒；1500=德拉托稳；1900=吉姆松手",
  "1|持物|礼盒=礼盒,吉姆,右手,系绳,德拉,双手,系绳",
  "2|持物|手中礼物=礼盒,德拉,双手,系绳,德拉,左手,已打开",
  "2|节点|400=解开绳结；900=掀开盒盖",
  "2|开口|之后,2,1000",
].join("\n");
const input={source:"the parcel", brief:"交接后拆开", targetSeconds:8};
function settings() {
  let n=0;
  return {scriptRevision:"draft-id",episodeId:"episode",targetSeconds:8,frameRate:{num:30,den:1},id:()=>"id-"+ ++n};
}

describe("编导交接与镜内时序",()=>{
  it("requests structured cues and uses the same opening and visible identities for review and filming",()=>{
    const draft=stagedDraft(old,notes);
    expect(writerJob(1,input).schema).toMatchObject({properties:{shots:{items:{
      required:expect.arrayContaining(["timing","propCues"]),
    }}}});
    const prompt=writerJob(3,{...input,previous:draft}).prompt;
    expect(JSON.parse(prompt.split("\n").at(-1)!).previous.shots[1].timing).toEqual(draft.shots[1]!.timing);
    const {outline,proposal}=writerFilm(draft,settings());
    const [a,b]=outline.beats;
    const key=a!.props![0]!;
    expect(key).toBe(b!.props![0]);
    expect(a?.handoff).toMatchObject({event:"transfer",before:{hand:"right"},after:{hand:"both"}});
    expect(b?.handoff).toMatchObject({event:"change-hand",before:{hand:"both"},after:{hand:"left"}});
    expect(b?.stateBefore?.[key]).toBe(a?.stateAfter?.[key]);
    expect(b?.stateAfter?.[key]).toBe("已打开");
    expect(writerArt(draft,1)).toContain("手中礼物（浅蓝色细白绳）");
    const event=eventPrompt(outline,proposal.shots[1]!);
    expect(event).toContain("第2个动作完成后才开口");
    expect(event).toContain("1000毫秒");
    expect(event).not.toContain("说话时");
    expect(old.shots[1]).not.toHaveProperty("timing");
    expect(open.props).toEqual(["手中礼物"]);
  });

  it("checks the available speech interval and catches impossible ordering even if a model passes it",()=>{
    const draft=stagedDraft(old,notes);
    const shot=draft.shots[1]!;
    const timing=shot.timing!;
    const at=(speech:"before"|"during"|"after",speechMs:number)=>({...shot,timing:{...timing,speech,speechMs}});
    expect(timingProblems(at("before",0),400)).toEqual([]);
    expect(timingProblems(at("before",1),400).join("")).toContain("开始前");
    expect(timingProblems(at("during",400),400)).toEqual([]);
    expect(timingProblems(at("during",900),400).join("")).toContain("不在");
    expect(timingProblems(at("after",900),400)).toEqual([]);
    expect(timingProblems(at("after",899),400).join("")).toContain("早于");
    const previous={...draft,shots:[draft.shots[0]!,at("after",3750)]};
    const verdict=decodeWriter(3,{...input,previous},{round:3,pass:true,analysis:["可拍"],blockers:[]});
    expect(verdict.pass).toBe(false);
    expect(verdict.blockers.join("")).toContain("仅余 250 毫秒");
    expect(()=>stagedDraft(old,notes.replace("之后,2,1000","之后,2,600"))).toThrow(/早于/u);
    expect(()=>stagedDraft(old,notes.replace("900=","400="))).toThrow(/严格递增/u);
    expect(()=>stagedDraft(old,notes.replace("之后,2,1000","之后,3,1000"))).toThrow(/本镜节点/u);
  });

  it("distinguishes aliases, hand changes, disappearances and secondary props without filling unknowns",()=>{
    expect(propCues(open)[0]).toMatchObject({key:"手中礼物",handIn:"",stateIn:""});
    expect(()=>stagedDraft(old,notes.replace("双手,系绳,德拉","右手,系绳,德拉"))).toThrow(/换手/u);
    expect(()=>stagedDraft(old,notes.replace("双手,系绳,德拉","双手,已打开,德拉"))).toThrow(/状态变化/u);
    const draft=stagedDraft(old,notes);
    const withoutKey=stagedDraft(old,notes.replace("手中礼物=礼盒","手中礼物=第二件礼物"));
    expect(writerArt(withoutKey,1)).toBe("");
    const withComb=(shot:WriterShot,who:string)=>({
      ...shot,props:[...shot.props,"发梳"],propCues:[...propCues(shot),{
        name:"发梳",key:"发梳",holderIn:who,holderOut:who,handIn:"" as const,handOut:"" as const,stateIn:"",stateOut:"",
      }],
    });
    const [a,b]=draft.shots;
    expect(carryProblems({...draft,shots:[withComb(a!,"吉姆"),withComb(b!,"德拉")]}).join("")).toContain("发梳从吉姆直接转到德拉");
    expect(carryProblems({...draft,shots:[withComb(a!,""),withComb(b!,"德拉")]})).toEqual([]);
    expect(()=>checkCues({...a!,propCues:[]})).toThrow(/漏项/u);
    expect(()=>stagedDraft(draft,"1|持物|礼盒=礼盒,桌面,右手,系绳,德拉,双手,系绳")).toThrow(/手别/u);
    expect(()=>stagedDraft(draft,"2|表演|德拉慢慢掀开盒盖")).toThrow(/同步更新/u);
  });

  it("replays the original adopted receipt with or without staging while removing only the historical generated prefix on dispatch",()=>{
    const work={timeline:{width:1280,height:720,frameRate:{num:30,den:1}},film:{scriptRevision:"source"}} as unknown as Snapshot;
    const entry:WriterEntry={requestId:"id",responseId:"res",model:"model",bodyDigest:"digest",createdAt:1,
      projectBasis:"base",parentId:"1",sourceId:"source",episodeId:"episode",targetSeconds:8,brief:input.brief,result:old};
    const reviewed=writerPreview(work,entry);
    expect(reviewed.film.outline.beats[1]?.reveal?.show).not.toContain("说话时");
    for(const change of [undefined,"2|机位|侧面近景\n2|落幅|德拉托住盒底"]) {
      const applied=writerPreview(work,entry,change);
      const stored=structuredClone(applied.film.outline);
      const beat=stored.beats[1]!;
      const shot=applied.draft.shots[1]!;
      beat.reveal!.show=writerDirection(shot,true);
      const original={...work,film:{...work.film,outline:stored}};
      const replay=writerPreview(original,entry);
      expect(replay.layout.review).toBe(reviewed.layout.review);
      expect(replay.film.warnings).toEqual(reviewed.film.warnings);
      const expected=writerPreview(original,entry,change);
      expect(expected.film.outline).toEqual(stored);
      expect(expected.film.proposal).toEqual(applied.film.proposal);
      expect(expected.layout.worlds).toEqual(applied.layout.worlds);
      const raw=eventPrompt(stored,expected.film.proposal.shots[1]!);
      expect(raw).toContain("说话时德拉");
      expect(replaceLegacyTiming(raw,shot)).toBe(eventPrompt(applied.film.outline,applied.film.proposal.shots[1]!));
      expect(replaceLegacyTiming(raw+"（另注）",shot)).toBe(raw+"（另注）");
      expect(replaceLegacyTiming("说话时德拉打开盒盖。",shot)).toBe("说话时德拉打开盒盖。");
      expect(beat.reveal?.show).toContain("说话时德拉");
    }
  });
});
