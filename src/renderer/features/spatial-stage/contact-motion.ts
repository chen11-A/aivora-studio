import { sampleContactAction, type ContactActionPlan } from "@shared/contact-action";

/** Inspect the exact same time function as the player. Do not prescribe another
 * turn if the page was open already or assume the slip must always come halfway. */
export function contactCheckpoints(plan:ContactActionPlan) {
  const marks:{label:string;at:number}[]=[];
  const turn=plan.steps.filter(s=>s.kind==="turn").at(-1);
  const touch=plan.steps.find(s=>s.kind==="touch" || s.kind==="pinch");
  const pinch=plan.steps.find(s=>s.kind==="pinch");
  const pull=plan.steps.find(s=>s.kind==="pull");
  const last=plan.steps.filter(s=>s.kind==="pull").at(-1);
  if(plan.insert) marks.push({label:turn?"露角":"起态",at:turn?.endSec??0});
  if(touch) marks.push({label:"接触",at:touch.kind==="pinch"?(touch.startSec+touch.endSec)/2:touch.endSec});
  if(pinch) marks.push({label:"夹持",at:pinch.endSec});
  if(pull) marks.push({label:"跟手",at:(pull.startSec+pull.endSec)/2});
  if(last) {
    const end=sampleContactAction(plan,last.endSec);
    marks.push({label:Math.abs(end.exposureCm-6)<.01?"半抽":"抽取末态",at:last.endSec});
    const hold=plan.steps.find(s=>s.kind==="hold" && s.startSec>=last.endSec);
    if(hold) marks.push({label:"停留",at:(hold.startSec+hold.endSec)/2});
  }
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
