const range = /^(\d+(?:\.\d+)?)\s*(?:s|秒)?\s*[-–—~～至到]\s*(\d+(?:\.\d+)?)\s*(?:s|秒)?$/i;

// Do not trust an otherwise plausible paraphrase to preserve an approved performance.
export function keepApprovedPrefix(
  previous: readonly { timeRange: string; action: string }[],
  proposed: readonly string[],
): string[] | null {
  if (previous.length < 3 || previous.length !== proposed.length) return null;
  let end = 0;
  const locked: string[] = [];
  for (const [index, beat] of previous.entries()) {
    const before = range.exec(beat.timeRange.trim());
    const item = proposed[index]?.trim().match(/^([^｜|:：]+)[｜|:：](.+)$/su);
    const after = item && range.exec(item[1]!.trim());
    if (!before || !item || !after || Number(before[1]) !== end || Number(before[2]) <= end ||
        Number(after[1]) !== end || Number(after[2]) !== Number(before[2])) return null;
    const action = index < previous.length - 2 ? beat.action : item[2]!.trim();
    if (!action.trim()) return null;
    locked.push(end + "-" + Number(before[2]) + "s｜" + action);
    end = Number(before[2]);
  }
  return locked;
}

