import { REVIEW_PHASES, validPage, visibleRetainingEdge, type PageAlignment, type PagePoint as Point } from "@shared/spatial-calibration";
import { scopeIssue } from "@shared/contact-observation";
import type { ActionAttempt } from "@shared/types/candidate-video-review";
import type { GreyFrame } from "./contact-corners";
import { inPicture, pageTransform } from "./contact-projection";

export type Sight = Pick<PageAlignment,"real"|"witnesses"|"motion">;
export type Landmark = "spine" | "paper";
const gap=(a:Point,b:Point,aspect:number)=>Math.hypot((b[0]-a[0])*aspect,b[1]-a[1]);

export function priorMarks(list:PageAlignment[],phase:PageAlignment["phase"],preview:number,at:number,row?:ActionAttempt) {
  // The caller has already filtered project, source bytes, mirror and framing.
  if (row && scopeIssue(row,phase,at)) return;
  return list.filter(m=>m.attempt?.id===row?.id && (!row || !scopeIssue(row,m.phase,m.sourceSec)) &&
    REVIEW_PHASES.indexOf(m.phase)<REVIEW_PHASES.indexOf(phase) &&
    m.previewSec<preview && m.sourceSec<at).sort((a,b)=>b.sourceSec-a.sourceSec)[0];
}

// Matching is sparse and intentionally conservative. An ambiguous patch of text, a
// uniform page or a single edge is not an identifiable physical landmark.
const radius=5, search=12, count=(radius*2+1)**2;
function findPatch(a:GreyFrame,b:GreyFrame,x:number,y:number) {
  const {w,h}=a;
  if(x<radius || x>=w-radius || y<radius || y>=h-radius) return;
  const patch=new Float32Array(count);
  let k=0,total=0,energy=0;
  for(let j=-radius;j<=radius;j++) for(let i=-radius;i<=radius;i++){
    const v=a.light[x+i+(y+j)*w]!;
    total+=v; energy+=v*v; patch[k++]=v;
  }
  const variance=energy-total*total/count;
  if(variance<64*count) return;
  for(let i=0;i<count;i++) patch[i]=patch[i]!-total/count;
  const width=search*2+1;
  const scores=new Float32Array(width*width);
  let best=-1,dx=0,dy=0;
  for(let v=-search;v<=search;v++) for(let u=-search;u<=search;u++){
    if(x+u<radius || x+u>=w-radius || y+v<radius || y+v>=h-radius) continue;
    let index=0,dot=0,sum=0,square=0;
    for(let j=-radius;j<=radius;j++) for(let i=-radius;i<=radius;i++){
      const p=b.light[x+u+i+(y+v+j)*w]!;
      dot+=p*patch[index++]!; sum+=p; square+=p*p;
    }
    const spread=square-sum*sum/count;
    if(spread<64*count) continue;
    const score=dot/Math.sqrt(variance*spread);
    scores[u+search+(v+search)*width]=score;
    if(score>best){ best=score;dx=u;dy=v; }
  }
  if(best<.86 || Math.max(Math.abs(dx),Math.abs(dy))===search) return;
  for(let i=0;i<scores.length;i++) if(scores[i]!>best-.06 &&
    Math.max(Math.abs(i%width-search-dx),Math.abs(Math.floor(i/width)-search-dy))>2) return;
  return {dx,dy};
}

export function followPoint(a:GreyFrame,b:GreyFrame,point?:Point):Point|undefined {
  if(!point || !inPicture(point) || a.w!==b.w || a.h!==b.h || a.light.length!==a.w*a.h || b.light.length!==a.light.length) return;
  const x=Math.floor(point[0]*a.w),y=Math.floor(point[1]*a.h);
  const forward=findPatch(a,b,x,y);
  if(!forward) return;
  const back=findPatch(b,a,x+forward.dx,y+forward.dy);
  if(!back || Math.hypot(back.dx+forward.dx,back.dy+forward.dy)>1) return;
  return [point[0]+forward.dx/a.w,point[1]+forward.dy/a.h];
}

export function advanceSight(a:GreyFrame,b:GreyFrame,from:Sight):Sight {
  const page=from.real.map(p=>followPoint(a,b,p));
  // Never close an incomplete polygon or rename a page edge as a lost fingertip.
  const real=page.every((p):p is Point=>!!p) && validPage(page) ? page : [];
  const witnesses:Point[]=[];
  for(const p of from.witnesses) {
    const next=followPoint(a,b,p);
    if(!next) break;
    witnesses.push(next);
  }
  if(witnesses.length===2 || !visibleRetainingEdge(witnesses)) witnesses.splice(1);
  return {real,witnesses,motion:{
    spine:followPoint(a,b,from.motion?.spine),paper:followPoint(a,b,from.motion?.paper),
  }};
}

// Signed perpendicular distance to the marked retaining edge. This measures only
// the observed corner, never the hidden length or percentage of the entire letter.
function exposure(witnesses:Point[],paper:Point|undefined,aspect:number) {
  const [grip,a,b]=witnesses;
  if(!grip || !a || !b || !paper || !visibleRetainingEdge(witnesses)) return;
  const d=(p:Point)=>aspect*((p[0]-a[0])*(b[1]-a[1])-(p[1]-a[1])*(b[0]-a[0]))/gap(a,b,aspect);
  if(Math.abs(d(grip))<.005 || d(paper)*d(grip)<=0) return;
  return d(paper);
}

export function trackReport(from:Sight,to:Sight,aspect:number) {
  // Undo book-plane motion first. A pan of a stationary book must not count as a pull.
  const warp=pageTransform(to.real,from.real);
  if(!warp || !Number.isFinite(aspect) || aspect<=0) return;
  const project=(p?:Point)=>{
    const q=p && warp.project(p);
    return q && inPicture(q) ? q : undefined;
  };
  const pageDrift=Math.max(...from.real.map((p,i)=>gap(p,to.real[i]!,aspect)));
  const spine=project(to.motion?.spine);
  const spineResidual=from.motion?.spine && spine ? gap(from.motion.spine,spine,aspect) : undefined;
  const toGrip=project(to.witnesses[0]),fromGrip=from.witnesses[0];
  const fromPaper=from.motion?.paper,toPaper=project(to.motion?.paper);
  const distinct=fromGrip && toGrip && fromPaper && toPaper &&
    gap(fromGrip,fromPaper,aspect)>.005 && gap(toGrip,toPaper,aspect)>.005;
  const travel=(a:Point,b:Point):Point=>[b[0]-a[0],b[1]-a[1]];
  const hand=fromGrip && toGrip ? travel(fromGrip,toGrip) : undefined;
  const paper=distinct && fromPaper && toPaper ? travel(fromPaper,toPaper) : undefined;
  const slip=hand && paper ? gap(hand,paper,aspect) : undefined;
  const a=project(to.witnesses[1]),b=project(to.witnesses[2]);
  const edge=toGrip && a && b ? [toGrip,a,b] : [];
  const edgeDrift=visibleRetainingEdge(from.witnesses) && visibleRetainingEdge(to.witnesses) && a && b ?
    Math.max(gap(from.witnesses[1]!,a,aspect),gap(from.witnesses[2]!,b,aspect)) : undefined;
  const first=exposure(from.witnesses,fromPaper,aspect),last=exposure(edge,toPaper,aspect);
  const reveal=paper && first!==undefined && last!==undefined && first*last>0 && edgeDrift!==undefined &&
    edgeDrift<.02 && spineResidual!==undefined && spineResidual<=.02 ? Math.abs(last)-Math.abs(first) : undefined;
  return {pageDrift,spineResidual,hand,paper,slip,edgeDrift,reveal};
}

/** Observations are transient. Neither a projection nor a template match grants approval. */
export function trajectoryWarnings(origin:Sight,samples:Sight[],aspect:number) {
  const flags=new Set<string>();
  let furthest=0;
  let observed=0;
  for(const frame of samples){
    const report=trackReport(origin,frame,aspect);
    if(report?.spineResidual!==undefined && report.spineResidual>.02){
      flags.add("固定点与页角不一致，请检查转面或运镜。");
      continue;
    }
    if(!report || report.reveal===undefined || report.spineResidual===undefined || report.slip===undefined){
      flags.add("夹持、书脊或压边证据不连续，纸角行程未知。");
      continue;
    }
    if(report.slip>.025) flags.add("手指和纸角位移不一致，可能滑脱或跟错点。");
    if(report.reveal<furthest-.02) flags.add("纸角曾向压边回退，请排查掀起又落回。");
    furthest=Math.max(furthest,report.reveal);
    observed++;
  }
  if(observed && furthest<=.005) flags.add("未观察到纸角相对书页抽出。");
  if(!observed) flags.add("没有能同时复核手纸与机位的采样点。");
  if(flags.size) flags.add("不要用首尾位置相符抵消中途的缺口。若后来重新夹稳，须按新一次观察核对。");
  return [...flags];
}
