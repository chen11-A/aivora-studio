const BEAT_MARKER = /^【必拍】\s*/;
const BRIEF_MARKER = /^【必保】\s*/;

export function stripStoryBeatMarker(line: string): string {
  return line.replace(BEAT_MARKER, "");
}

export function collectStoryObligations(paragraphs: readonly string[], offset = 0) {
  return paragraphs.flatMap((line, i) => {
    const text = stripStoryBeatMarker(line).trim();
    return BEAT_MARKER.test(line) && text ? [{ paragraphIndex: i + offset, text }] : [];
  });
}

// Only literal evidence is checked here. Equivalent rewrites require human review.
export function normalizeStoryEvidence(text: string): string {
  return text.normalize("NFKC").toLowerCase().replace(/[\p{P}\p{S}\s]/gu, "");
}

export function checkBriefFacts(brief: string, screenplay: string): void {
  const evidence = screenplayActionLines(screenplay).flatMap((scene) => scene.beats).map(normalizeStoryEvidence).join("\n");
  const required = brief.split(/\r?\n/).map((line) => line.trim()).filter((line) => BRIEF_MARKER.test(line))
    .map((line) => line.replace(BRIEF_MARKER, "").trim()).filter(normalizeStoryEvidence);
  const missing = required.filter((text) => !evidence.includes(normalizeStoryEvidence(text)));
  if (missing.length) throw new Error(`剧本缺少明确标注的必保事实：${missing.join("；")}。请补入对应「必拍」段。`);
  let cursor = 0;
  for (const text of required) {
    const fact = normalizeStoryEvidence(text);
    const start = evidence.indexOf(fact, cursor);
    if (start < 0) throw new Error(`「${text}」没有按必保顺序出现。请检查先发生什么、人物如何选择、结果是什么。`);
    cursor = start + fact.length;
  }
}

export const screenplayHeading = /^第[零一二三四五六七八九十百\d]+\s*[场幕][\s·:：—-]+\S/;

// Expose the actual beats, not a guess at narrative quality from verbs or word count.
export function screenplayActionLines(draft: string) {
  const scenes: { title: string; beats: string[] }[] = [];
  for (const line of draft.split(/\r?\n/).map((s) => s.trim())) {
    if (screenplayHeading.test(line)) scenes.push({ title: line, beats: [] });
    else if (BEAT_MARKER.test(line) && stripStoryBeatMarker(line)) scenes.at(-1)?.beats.push(stripStoryBeatMarker(line));
  }
  return scenes;
}
