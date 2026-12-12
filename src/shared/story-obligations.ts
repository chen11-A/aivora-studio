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

export function findMissingBriefFacts(brief: string, screenplay: string): string[] {
  const scenes = screenplay.split(/\r?\n/).map((line) => line.trim());
  const renderedText = collectStoryObligations(scenes).map(({ text }) => normalizeStoryEvidence(text));
  return brief.split(/\r?\n/).map((line) => line.trim()).filter((line) => BRIEF_MARKER.test(line))
    .map((line) => line.replace(BRIEF_MARKER, "").trim())
    .filter((text) => normalizeStoryEvidence(text) && !renderedText.some((evidence) => evidence.includes(normalizeStoryEvidence(text))));
}
