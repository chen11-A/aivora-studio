import { STUDY_LIMIT, type StudyEvidence, type StudyNote, type StudyShot } from "@shared/reference-study";

type Window = Pick<StudyEvidence, "start" | "end">;
const epsilon = 1e-7;

export function studyCoverage(notes: StudyNote[], scan: StudyEvidence, duration: number) {
  const same = notes.filter(n => n.evidence.sha256 === scan.sha256);
  const ranges = same.map(n => n.evidence).filter(r => r.end <= duration + epsilon)
    .sort((a, b) => a.start - b.start || b.end - a.end);
  const merge: Window[] = [];
  for (const r of ranges) {
    const prev = merge.at(-1);
    if (!prev || r.start > prev.end + epsilon) merge.push({ start: r.start, end: r.end });
    else prev.end = Math.max(prev.end, r.end);
  }
  const gaps: Window[] = [];
  let cursor = 0;
  for (const r of merge) {
    if (r.start > cursor + epsilon) gaps.push({ start: cursor, end: r.start });
    cursor = r.end;
  }
  if (duration > cursor + epsilon) gaps.push({ start: cursor, end: duration });
  const gap = gaps.find(r => r.start + epsilon >= scan.end) ?? gaps[0];
  return {
    same,
    covered: merge.reduce((sum, w) => sum + w.end - w.start, 0),
    next: gap && { start: gap.start, end: Math.min(gap.end, gap.start + STUDY_LIMIT) },
    overlap: same.filter(n => n.evidence.start < scan.end && n.evidence.end > scan.start),
  };
}

export function sameMeasurement(note: StudyNote, scan: StudyEvidence) {
  const old = note.evidence;
  return old.sha256 === scan.sha256 && old.start === scan.start && old.end === scan.end &&
    old.audioState === scan.audioState && JSON.stringify(old.times) === JSON.stringify(scan.times) &&
    JSON.stringify(old.candidates) === JSON.stringify(scan.candidates);
}

/** Compare immutable detector positions with the editable shot list. One cut can be used once.
 * Both lists are sorted and use the same source-frame index. No later correction becomes a detector hit. */
export function cutDelta(scan: StudyEvidence, shots: StudyShot[]) {
  const authored = shots.slice(1).map(s => s.frame);
  const omitted: number[] = [], added: number[] = [];
  const shifts: { auto: number; author: number }[] = [];
  let i = 0, j = 0;
  while (i < scan.candidates.length && j < authored.length) {
    const a = scan.candidates[i]!, b = authored[j]!;
    if (a < b - 2) { omitted.push(a); i++; }
    else if (b < a - 2) { added.push(b); j++; }
    else { shifts.push({auto: a, author: b}); i++; j++; }
  }
  return { shifts, omitted: [...omitted, ...scan.candidates.slice(i)], added: [...added, ...authored.slice(j)] };
}
