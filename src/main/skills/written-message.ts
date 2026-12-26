// Reading a written quotation does not imply that anyone said it aloud.
// Only classify an explicit visual cue directly adjacent to the opening quote.
export function writtenMessageAt(line: string, index: number): boolean {
  const cue = line.slice(Math.max(0, index - 38), index).trimEnd();
  if (/(?:语音|录音|朗读|念出|读出声|大声读|出声读)[^。！？]{0,20}[。！？：:]?$/.test(cue)) return false;
  return /(?:读到|看到|看清|看见|默读)(?:了)?[^。！？：“”「」]{0,14}(?:留言|字条|便条|纸条|字迹|留字)[。！：:]?$/.test(cue) ||
    /(?:信纸|信封|信中|纸条|字条|便条|纸页|卡片)(?:上|里)?(?:清楚地)?(?:写着|写有|印着)[：:]?$/.test(cue);
}

export function writtenOnlyLines(script: string, spoken: string[], normalize: (s: string) => string): Set<string> {
  const written = new Set<string>();
  for (const line of script.split(/\r?\n/)) {
    for (const m of line.matchAll(/[“「]([^”」]{1,200})[”」]/g)) {
      if (writtenMessageAt(line, m.index)) written.add(normalize(m[1]!));
    }
  }
  for (const speech of spoken) written.delete(normalize(speech));
  written.delete("");
  return written;
}

export function isLikelyNonDialogueQuote(quoteText: string, fullLine: string, matchIndex: number): boolean {
  const trimmed = quoteText.trim();
  if (!trimmed || writtenMessageAt(fullLine, matchIndex)) return true;
  // Dialogue quotes with sentence punctuation are almost always speech
  if (/[。！？!?，,…；;]/.test(trimmed)) return false;
  const before = fullLine.slice(Math.max(0, matchIndex - 6), matchIndex);
  const after = fullLine.slice(matchIndex + quoteText.length + 2, matchIndex + quoteText.length + 8);
  // Proper nouns / shop names / signs (e.g. 那家“晚照书店” / 「晚照书店」的招牌 / 驶过「老渡口」木牌)
  if (/(那家|一家|这家|名叫|名为|叫做|牌子|招牌|写着|贴着|刻着|印着|挂着|驶过|路过|经过|穿过)$/.test(before)) return true;
  if (/^(的|这|那)?(招牌|木牌|石碑|牌匾|牌子|牌坊|路牌|站牌|标牌|灯牌|纸条|字样|大字|小字|二字|两字|三字|四字)/.test(after)) return true;
  // Onomatopoeia / sound effects (e.g. 门铃“叮”地响了一声 / 铁棍“当啷”落地)
  if (/^(地|的|一声|声|落地|作响|响)/.test(after) && trimmed.length <= 4) return true;
  if (/(门铃|铁棍|铃声|传来|发出)$/.test(before) && trimmed.length <= 4) return true;
  return false;
}
