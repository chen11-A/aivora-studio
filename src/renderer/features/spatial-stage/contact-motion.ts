import { sampleContactAction, type ContactActionPlan } from "@shared/contact-action";

/** Inspect the exact same time function as the player. Do not prescribe another
 * turn if the page was open already or assume the slip must always come halfway. */
export function contactCheckpoints(plan:ContactActionPlan) {
  const marks:{label:string;at:number}[]=[];
  const turn=plan.steps.filter(s=>s.kind==="turn").at(-1);
  if(plan.insert) marks.push({label:turn?"露角":"起态",at:turn?.endSec??0});
  const runs:ContactActionPlan["steps"][]=[[]];
  for(const step of plan.steps){
    runs.at(-1)!.push(step);
    if(step.kind==="release") runs.push([]);
  }
  const attempts=runs.filter(parts=>parts.some(s=>s.kind==="pinch" || s.kind==="touch" || s.kind==="pull"));
  attempts.forEach((parts,index)=>{
    const prefix=attempts.length>1 ? "第"+(index+1)+"次 · " : "";
    const mark=(label:string,at:number)=>marks.push({label:prefix+label,at});
    const touch=parts.find(s=>s.kind==="touch" || s.kind==="pinch");
    const pinch=parts.find(s=>s.kind==="pinch");
    const pull=parts.find(s=>s.kind==="pull");
    const last=parts.filter(s=>s.kind==="pull").at(-1);
    if(touch) mark("接触",touch.kind==="pinch"?(touch.startSec+touch.endSec)/2:touch.endSec);
    if(pinch) mark("夹持",pinch.endSec);
    if(pull && pinch && pinch.endSec<=pull.startSec) mark("跟手",(pull.startSec+pull.endSec)/2);
    if(last) {
      const end=sampleContactAction(plan,last.endSec);
      mark(Math.abs(end.exposureCm-6)<.01 && !plan.gaps.length?"半抽":"抽取末态",last.endSec);
      const hold=parts.find(s=>s.kind==="hold" && s.startSec>=last.endSec);
      if(hold) mark("停留",(hold.startSec+hold.endSec)/2);
    }
    const release=parts.find(s=>s.kind==="release");
    if(release) mark("脱离",release.endSec);
  });
  return marks;
}

export function contactProblems(plan:ContactActionPlan) {
  const problems=new Set<string>();
  for(const step of plan.steps) {
    if(step.kind!=="pull" && step.kind!=="pinch") continue;
    const start=sampleContactAction(plan,step.startSec);
    const end=sampleContactAction(plan,step.endSec);
    if(step.kind==="pinch") {
      if(end.exposureCm<.5 || end.contact!==1 || end.pinch!==1)
        problems.add("纸角未露出或未夹紧，请调整接触时点。");
    } else {
      if(start.pinch!==1 || end.pinch!==1 || start.contact!==1 || end.contact!==1)
        problems.add("抽取区间未持续夹紧，请核对手与纸的接触。");
      if(end.pullCm<=start.pullCm || end.exposureCm>12)
        problems.add("纸张位移反向或超过剩余纸长，请核对距离。");
      if(/半张|一半|50%/.test(step.text) && Math.abs(end.exposureCm-6)>.01)
        problems.add("简模没有停在半张位置，请核对初始露出和位移。");
    }
  }
  return [...problems];
}
