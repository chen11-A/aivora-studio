import { DUCK_AMPLITUDE, type DialogueDuckingEvidence } from "../timeline";

/** Exact absolute sample n, after placement delay/padding. Balanced binary
 * decision tree avoids scanning every dialogue interval for every audio sample.
 * Commas are protected by the filter expression's quoted option.
 */
export function duckingFilter(evidence?: DialogueDuckingEvidence): string {
  if (!evidence?.ranges.length) return "";
  const g = DUCK_AMPLITUDE;
  const windows = evidence.ranges.map(({ startSample: start, endSample: end }) => {
    const attackStart = Math.max(0, start - evidence.attackSamples), releaseEnd = end + evidence.releaseSamples;
    const attack = start > attackStart ? `1-(1-${g})*(n-${attackStart})/${start - attackStart}` : String(g);
    const release = `${g}+(1-${g})*(n-${end})/${evidence.releaseSamples}`;
    return { attackStart, expression: `if(lt(n,${attackStart}),1,if(lt(n,${start}),${attack},if(lt(n,${end}),${g},if(lt(n,${releaseEnd}),${release},1))))` };
  });
  function tree(lo: number, hi: number): string {
    if (hi-lo===1) return windows[lo]!.expression;
    const mid=Math.floor((lo+hi)/2);
    return `if(lt(n,${windows[mid]!.attackStart}),${tree(lo,mid)},${tree(mid,hi)})`;
  }
  const envelope = tree(0, windows.length);
  return `,aeval='val(0)*(${envelope})|val(1)*(${envelope})':c=stereo`;
}
