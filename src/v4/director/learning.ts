import type { StudySegment } from "../film/types";
import type { TimelineClip } from "../timeline";
import { originalSpan } from "../timeline/window";

type Window = { startTick: number; endTick: number };
export function unionWindows(rows: Window[]) {
  const ranges: Window[] = [];
  for (const row of [...rows].sort((a,b) => a.startTick-b.startTick)) {
    const last = ranges.at(-1);
    if (!last || row.startTick > last.endTick) ranges.push({startTick:row.startTick,endTick:row.endTick});
    else last.endTick = Math.max(last.endTick, row.endTick);
  }
  return ranges;
}
export function studyCoverage(segments:readonly StudySegment[], sha256:string) {
  return unionWindows(segments.filter(s=>!s.revoked && s.localOnly && s.sha256===sha256));
}

/** Source usage only. Without actual delivery, mixed or retimed clips are not preference,
 * model-success or cost evidence. A locked soundtrack follows its own time mapping. */
export function sourceContributions(clips:readonly TimelineClip[]) {
  const sets = new Map<string,{key:string;layer:string;takeId:string;windows:Window[]}>();
  function add(layer:string,c:TimelineClip) {
    if (!c.takeId) return;
    const key = JSON.stringify([layer,c.takeId,c.assetId]);
    const row = sets.get(key) ?? {key,layer,takeId:c.takeId,windows:[] as Window[]};
    row.windows.push({startTick:c.sourceInTick,endTick:c.sourceOutTick});
    sets.set(key,row);
  }
  for (const clip of clips) {
    add("画面源窗",clip);
    if (clip.lockedSource) add("保留原声源窗",originalSpan(clip));
  }
  return Array.from(sets.values(),row=>{
    const windows = unionWindows(row.windows);
    return {...row,windows,durationTick:windows.reduce((n,w)=>n+w.endTick-w.startTick,0)};
  });
}
