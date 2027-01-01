import { bandBytes, bandHeight, bandWidth, measureLetterBand } from "./letter-motion-edge";

type Hit = { start:number; stable:number; from:number; to:number; earlyFrame:number; driftPx:number };
export type MainPull = { status:"unknown"; reason:string } |
  (Hit & { status:"measured"; startRange:number[]; stableRange:number[]; holdFrames:number });

const median = (a:number[]) => a.sort((x,y)=>x-y)[Math.floor(a.length/2)]!;
const range = (a:number[]) => [Math.min(...a),Math.max(...a)];
const spread = (a:number[]) => Math.max(...a)-Math.min(...a);

// Same 640-wide coordinates as the first-motion detector. Require stronger row
// agreement before trying to distinguish slow paper drift from a pull.
function track(raw:Uint8Array, threshold:number) {
  const xs:number[]=[];
  for (let f=0;f<raw.length;f+=bandBytes) {
    const rows:number[]=[];
    for (let y=0;y<bandHeight;y++) {
      const offset=f+y*bandWidth;
      let run=0;
      for (let x=0;x<bandWidth;x++) {
        run=raw[offset+x]!>threshold ? run+1 : 0;
        if (run!==5) continue;
        if (x>=8) rows.push(x-4);
        break;
      }
    }
    if (rows.length<bandHeight*.88) return;
    const center=median(rows);
    if (rows.filter(x=>Math.abs(x-center)<=8).length<bandHeight*.82) return;
    xs.push(center);
  }
  return xs;
}

function phase(xs:number[],fps:number,hold:number,stopPx:number): Hit | undefined {
  const n=xs.length;
  const head=xs.slice(0,hold),tail=xs.slice(-hold);
  const from=median(head),to=median(tail),distance=from-to;
  if (distance<48 || spread(head)>2 || spread(tail)>2) return;
  const departures=[3,5,8].map(px=>xs.findIndex(x=>from-x>=px));
  // No second interpretation if the ordinary onset thresholds already agree.
  const earlyFrame=departures[0]!;
  if (earlyFrame<hold || spread(departures)<=Math.max(2,Math.ceil(fps*.2))) return;
  let stable=n;
  while (stable && Math.abs(xs[stable-1]!-to)<=stopPx) stable--;
  if (n-stable<hold) return;

  // First distinctly moving frame of a sustained run, not the instant the
  // displacement crosses a fixed distance. Test speed on both sides.
  const window=Math.max(3,Math.round(.125*fps));
  const minTravel=Math.max(6,distance*.045);
  const steps=xs.map((x,i)=>i ? xs[i-1]!-x : 0);
  let start=-1;
  for (let i=earlyFrame+1;i+window<=stable;i++) {
    const travel=xs[i-1]!-xs[i+window-1]!;
    if (steps[i]!<2 || travel<minTravel || steps.slice(i,i+window).some(v=>v<1)) continue;
    const prior=xs[i-window]!-xs[i-1]!;
    if (travel<3*Math.max(1,prior)) return;
    start=i;
    break;
  }
  if (start<0) return;
  const driftPx=Math.max(...xs.slice(0,start).map(x=>Math.abs(x-from)));
  if (driftPx>Math.min(12,distance*.1) || driftPx<3) return;
  let left=from;
  for (let i=0;i<n;i++) {
    const x=xs[i]!;
    if (x>left+2 || x<to-2 || Math.abs(steps[i]!)>distance*.2) return;
    left=Math.min(left,x);
    // An earlier tug, a pause within the pull, or a second acceleration
    // after a stop cannot be collapsed into one attempt.
    if (i<start && (steps[i]!>2 || (i>=window && xs[i-window]!-x>=minTravel*.6))) return;
    if (i>=start && i+window<=stable && xs[i-1]!-xs[i+window-1]!<3) return;
    if (i>=start && i+1<stable && steps[i]!<=0 && steps[i+1]!<=0) return;
  }
  return {start,stable,from,to,driftPx,earlyFrame};
}

/** Supplement only. Never substitutes for first movement, grip or acceptance. */
export function measureMainPull(raw:Uint8Array,fps:number):MainPull {
  const unknown=(reason:string):MainPull=>({status:"unknown",reason});
  const n=raw.length/bandBytes,hold=Math.max(4,Math.ceil(.18*fps));
  if (!Number.isSafeInteger(n) || !Number.isFinite(fps) || fps<=0 || n>720 || n<2*hold+3)
    return unknown("无法核对前后稳定段。");
  if (measureLetterBand(raw,fps).status==="measured")
    return unknown("原首动测量已有结果，无需另估主平移。");
  const hits:Hit[]=[];
  let previous:number[]|undefined;
  for (const threshold of [110,125,140]) {
    const xs=track(raw,threshold);
    if (!xs || xs.some((x,i)=>previous && Math.abs(previous[i]!-x)>3))
      return unknown("遮挡或纸边位置不一致，不能区分前漂和主平移。");
    previous??=xs;
    for (const stop of [2,4]) {
      const hit=phase(xs,fps,hold,stop);
      if (!hit) return unknown("未能确认微漂后只有一次连续平抽并停稳。");
      hits.push(hit);
    }
  }
  const starts=hits.map(h=>h.start),stops=hits.map(h=>h.stable);
  const tolerance=Math.max(2,Math.ceil(fps*.1));
  if (spread(starts)>tolerance || spread(stops)>tolerance || spread(hits.map(h=>h.earlyFrame))>tolerance)
    return unknown("多组阈值对前漂、主平移或停稳的时点分歧较大。");
  const central=hits[2]!; // brightness 125, within 2px of the resting position
  return {status:"measured",...central,startRange:range(starts),stableRange:range(stops),
    holdFrames:n-central.stable};
}
