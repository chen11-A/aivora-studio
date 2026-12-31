import { expect, it } from "vitest";
import { validateFilmOutline } from "../film/validation";
import { editBeat, lineApproval } from "../film/dialogue";
import { eventPrompt } from "../film/events";
import { compactDialogue } from "../director/compact";
import { prepareOutline } from "../ui/outline-draft";
import { alignProposalToMeasuredAudio, compileAnimatic, proposeDirector } from "../director";
import { prepareProseOutline } from "./prose-analyzer";
import { compileDirectorUnits } from "./director-units";
import { compileDirectorRequest } from "./director";

const rate = { num: 30, den: 1 };
let n = 0;
const id = () => "draft-" + ++n;
it("preserves the full row but speaks only the entire labelled part after a direction",()=>{
  const line="小晚，你终于回来了。那本夹着银杏叶的书，我替你留了整整三年。";
  const source="柜台后，陈伯整理旧书。 陈伯："+line;
  for(const outline of [prepareOutline(source,"r","ep",id),prepareProseOutline(source,"r","ep",id).outline]){
    const spoken=outline.beats.at(-1)!;
    expect(spoken).toMatchObject({kind:"dialogue",sourceStart:0,sourceEnd:source.length,text:line});
    expect(outline.entities.find(e=>e.id===spoken.speakerId)?.name).toBe("陈伯");
    expect(outline.beats[0]!.text).toBe("柜台后，陈伯整理旧书。");
    validateFilmOutline(outline,source);
    const single={...outline,beats:[spoken]};
    validateFilmOutline(single,source);
    spoken.text="小晚，你终于回来了。";
    expect(()=>validateFilmOutline(single,source)).toThrow("逐句批准");
    spoken.text=line;
    spoken.sourceStart=source.indexOf("陈伯：");
    validateFilmOutline(outline,source);
  }
});

it("keeps unlabelled delivery cues separate from complete speech and protects every explicitly named line", () => {
  const source = "甲：“终句：等等。”\r\n低声说再见";
  const o = prepareOutline(source, "r", "ep", id);
  const [first, second] = o.beats;
  expect(first!.text).toBe("终句：等等。");
  Object.assign(second!, {kind:"dialogue", speakerId:first!.speakerId, text:"再见"});
  validateFilmOutline(o,source);
  second!.text="见";
  expect(()=>validateFilmOutline(o,source)).toThrow("逐句批准");
  second!.text="再见";
  o.entities.push({id:"other",kind:"character",name:"乙"});
  first!.speakerId="other";
  expect(()=>validateFilmOutline(o,source)).toThrow("说话人");
});

it("deduplicates only an exact input state and retains other carried facts in a bounded unit", () => {
  const o=prepareOutline("甲：等等。\n甲：走吧。","r","ep",id);
  const person=o.entities[0]!.id;
  o.beats[0]!.stateAfter={[person]:"穿红袖"};
  o.beats[0]!.knowledge={characterId:person,channel:"heard",fact:"收到来信"};
  o.beats[1]!.stateBefore={[person]:"穿红袖"};
  const plan=compileDirectorUnits(o,[],rate,"test",{maxBeats:1,maxInputBytes:65536,maxReplyBytes:32768});
  const second=plan.units[1]!.request;
  const carried=second.data.unit!.inherited!.flatMap(item=>item.facts).join("");
  expect(carried).not.toContain("穿红袖");
  expect(carried).toContain("收到来信");
  expect(second.data.outline.beats[0]!.stateBefore).toEqual({[person]:"穿红袖"});
});

it("splits repeated speakers in a single source row, guards literal text and strips rejected text from the approved plan", () => {
  const source = "林晚：哪一本？沈叔：没有走。沈叔：没有走。";
  for (const o of [prepareOutline(source,"r","ep",id),prepareProseOutline(source,"r","ep",id).outline]) {
    expect(o.beats.map(b => b.text)).toEqual(["哪一本？","没有走。","没有走。"]);
    expect(o.beats.map(b => o.entities.find(e=>e.id===b.speakerId)?.name)).toEqual(["林晚","沈叔","沈叔"]);
    expect(o.beats[1]!.sourceEnd).toBe(o.beats[2]!.sourceStart);
    o.beats[1]!.text = "走。";
    expect(()=>validateFilmOutline(o,source)).toThrow("逐句批准");
    o.beats[1]!.lineApproval = lineApproval(o,o.beats[1]!,source);
    validateFilmOutline(o,source);
    const request = compileDirectorRequest({outline:o,scriptRevision:"r",frameRate:rate,planId:"p",selectedReferences:[],maxOutputTokens:1024});
    expect(request.job.prompt).not.toContain("lineApproval");
    o.beats[1]!.speakerId = o.beats[0]!.speakerId;
    expect(()=>validateFilmOutline(o,source)).toThrow();
  }
});
it("discards derived old动作, but an author lock requires a new choice", () => {
  const source = "掀起纸。";
  const o = prepareProseOutline(source,"r","ep",id).outline;
  o.beats[0] = editBeat(o.beats[0]!,{ text:"3.28秒贴页平抽。" });
  expect(o.beats[0]!.mustShowAction).toBeUndefined();
  validateFilmOutline(o,source);
  o.beats[0] = {...o.beats[0]!,mustShowAction:"手指停住",actionSource:"author",actionForText:o.beats[0]!.text};
  o.beats[0] = editBeat(o.beats[0]!,{text:"放开"});
  expect(()=>validateFilmOutline(o,source)).toThrow("必演动作");
});
it("carries a grip across scenes and empty shots, respects recall and never infers knowledge from seeing a corner",()=>{
  const source = "拿起。\n空镜。\n换手。\n回忆。\n回到室内。";
  const o = prepareOutline(source,"r","ep",id);
  o.scenes.push({id:"shop",episodeId:"ep2",title:"店内"});
  o.entities = [{kind:"character",id:"lin",name:"林晚"},{kind:"prop",id:"p",name:"玉佩"},{kind:"prop",id:"q",name:"玉佩"}];
  for (const [i,b] of o.beats.entries()) {
    if(i) b.sceneId="shop";
    if(i!==1) { b.characterIds=["lin"]; b.props=["p"]; }
  }
  const right = {holderId:"lin",hand:"right"} as const, left = {holderId:"lin",hand:"left"} as const;
  o.beats[0]!.handoff={propId:"p",before:null,after:right,event:"take"};
  o.beats[0]!.knowledge={characterId:"lin",channel:"saw",fact:"纸角"};
  o.beats[2]!.handoff={propId:"p",before:right,after:left,event:"change-hand"};
  o.beats[2]!.knowledge={characterId:"lin",channel:"heard",fact:"落款爸"};
  o.beats[3]!.recallAfter=o.beats[0]!.id;
  o.beats[3]!.handoff={propId:"p",before:right,after:right,event:"hold"};
  o.beats[4]!.handoff={propId:"p",before:left,after:left,event:"hold"};
  validateFilmOutline(o,source);
  const proposal = proposeDirector(o,{frameRate:rate,id:"p"});
  const flash = proposal.shots.find(s=>s.beatIds.includes(o.beats[3]!.id))!;
  expect(eventPrompt(o,flash)).toContain("右手");
  expect(eventPrompt(o,flash)).not.toContain("落款");
  const units=compileDirectorUnits(o,[],rate,"p",{maxBeats:1,maxInputBytes:65536,maxReplyBytes:32768});
  expect(units.units[2]!.request.job.prompt).toContain("纸角");
  expect(units.units[3]!.request.job.prompt).not.toContain("落款");
  o.beats[4]!.handoff={propId:"p",before:right,after:right,event:"hold"};
  expect(()=>validateFilmOutline(o,source)).toThrow("不连续");
});
it("keeps per-line timing, independent boundaries and a local four-shot alternative",()=>{
  const source = ["甲：甲。","乙：乙。","甲：甲。","乙：乙。","甲：甲。","乙：乙。"].join("\n");
  const o=prepareOutline(source,"r","ep",id);
  const p=proposeDirector(o,{frameRate:rate,id:"orig"});
  const alt=compactDialogue(o,p,"alt");
  expect(alt.shots).toHaveLength(4);
  expect(alt.shots.flatMap(s=>s.lines)).toEqual(p.shots.flatMap(s=>s.lines));
  const measured = 2400000;
  const timed = alignProposalToMeasuredAudio(o,alt,rate,"long",[{shotId:alt.shots[0]!.id,beatId:o.beats[0]!.id,durationTick:measured}]);
  expect(compileAnimatic(o,timed,rate).cues[0]!.endTick).toBeGreaterThanOrEqual(measured);
  const manual=prepareOutline("先触。\n再夹。\n后抽。","r","ep",id);
  manual.beats[1]!.separateShot=true;
  expect(proposeDirector(manual,{frameRate:rate,id:"m"}).shots).toHaveLength(3);
});
