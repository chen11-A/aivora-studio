import { z } from "zod";

export const STUDY_LIMIT = 60;
export const STUDY_SHOTS = 120;
export const STUDY_MARKS = 160;
const text = z.string().max(240);
const frame = z.number().int().min(0).max(4095);
const sec = z.number().finite().min(0).max(86400);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const boundary = z.object({
  frame, keyframe: frame.optional(), scene: z.boolean(), observation: text, hypothesis: text, narrative: text.optional(),
}).strict();
const mark = z.object({
  kind: z.enum(["action", "sound"]), from: sec, to: sec, note: text,
}).strict();
const edit = z.object({
  shots: z.array(boundary).min(1).max(STUDY_SHOTS),
  marks: z.array(mark).max(STUDY_MARKS),
  technique: text, condition: text, counterexample: text, confirmed: z.boolean(),
}).strict();
const evidence = z.object({
  sha256: digest, start: sec, end: sec, times: z.array(sec).min(1).max(4096),
  candidates: z.array(frame).max(STUDY_SHOTS - 1), audioState: z.enum(["absent", "unreadable", "decoded"]),
}).strict();
export type StudyEvidence = z.infer<typeof evidence>;
export type StudyEdit = z.infer<typeof edit>;
export type StudyShot = z.infer<typeof boundary>;
export type StudyMark = z.infer<typeof mark>;
export type StudyDraft = Pick<StudyEdit, "technique" | "condition" | "counterexample"> & { evidence: string };
export type StudySource = {
  token: string; shortHash: string; duration: number; width: number; height: number; hasAudio: boolean;
};
// The analysis inputs never enter the persisted evidence or the transfer object.
export type StudyFrameMetrics = {
  light: number; contrast: number; rightMinusLeft: number;
  gutter: "horizontal" | "vertical" | null;
  dx: number; dy: number; changedPercent: number; hotspot: number; localDelta: number;
};
export type StudyScan = StudyEvidence & {
  metrics?: StudyFrameMetrics[]; audioDuration?: number;
  images: string[]; differences: number[]; audio?: string; rms: number[]; warning: string;
};

export function validStudyEdit(data: StudyEvidence, value: StudyEdit): boolean {
  const { shots, marks } = value;
  return data.times.length > 0 && data.end > data.start && data.end - data.start <= STUDY_LIMIT + 1e-7 &&
    data.times.every((t, i) => t >= data.start && t < data.end && (!i || t > data.times[i - 1]!)) &&
    data.candidates.every((n, i) => n > (data.candidates[i - 1] ?? 0) && n < data.times.length) &&
    shots[0]?.frame === 0 && shots[0].scene &&
    shots.every((shot, i) => shot.frame < data.times.length && (!i || shot.frame > shots[i - 1]!.frame) &&
      (shot.keyframe === undefined || (shot.keyframe >= shot.frame && shot.keyframe < (shots[i + 1]?.frame ?? data.times.length)))) &&
    marks.every(m => m.from >= data.start && m.to > m.from && m.to <= data.end &&
      (m.kind !== "sound" || data.audioState === "decoded")) &&
    (!value.confirmed || Boolean(shots.some(s => s.observation.trim()) && studyDraft(data, value)));
}

export const studyNoteSchema = z.object({
  id: z.string().uuid(), revision: z.string().uuid(), savedAt: z.string().datetime(),
  evidence, edit,
}).strict().refine(note => validStudyEdit(note.evidence, note.edit));
export type StudyNote = z.infer<typeof studyNoteSchema>;

const projectId = z.string().min(1).max(256);
const token = z.string().uuid();
export const studyRequest = z.discriminatedUnion("action", [
  z.object({ projectId, action: z.literal("list") }).strict(),
  z.object({ projectId, action: z.literal("pick"), permitted: z.literal(true), expectedSha: digest.optional() }).strict(),
  z.object({ projectId, action: z.literal("scan"), token, start: sec, end: sec }).strict(),
  z.object({ projectId, action: z.literal("release"), token }).strict(),
  z.object({ projectId, action: z.literal("save"), token, scanId: token, edit,
    existing: z.object({ id: token, revision: token }).strict().optional() }).strict(),
  z.object({ projectId, action: z.literal("withdraw"), id: token, revision: token }).strict(),
  z.object({ projectId, action: z.literal("draft"), id: token, revision: token }).strict(),
  z.object({ projectId, action: z.literal("remove"), id: token, revision: token }).strict(),
]);
export type StudyRequest = z.infer<typeof studyRequest>;
export type StudyResult =
  | { state: "error"; message: string }
  | { state: "draft"; draft: StudyDraft }
  | { state: "released" | "cancelled" }
  | { state: "picked"; source: StudySource }
  | { state: "scanned"; scanId: string; scan: StudyScan }
  | { state: "notes"; scope?: string; notes: StudyNote[]; saved?: StudyNote };

export function emptyStudyShot(index: number): StudyShot {
  return { frame: index, scene: index === 0, observation: "", hypothesis: "" };
}

export function initialStudyEdit(data: StudyEvidence): StudyEdit {
  return { shots: [0, ...data.candidates].map(emptyStudyShot), marks: [],
    technique: "", condition: "", counterexample: "", confirmed: false };
}

// Intervals use source seconds. A cut belongs to the shot that opens on that frame.
export function studyInterval(data: StudyEvidence, shots: StudyShot[], index: number) {
  const first = shots[index]!.frame;
  const next = shots[index + 1]?.frame ?? data.times.length;
  const start = data.times[first]!, end = data.times[next] ?? data.end;
  const center = (start + end) / 2;
  let key = first;
  for (let i = first + 1; i < next; i++) {
    if (Math.abs(data.times[i]! - center) < Math.abs(data.times[key]! - center)) key = i;
  }
  return { first, next, start, end, key: shots[index]!.keyframe ?? key };
}

export function studyAt(times: number[], time: number): number {
  let left = 0, right = times.length;
  while (right - left > 1) {
    const mid = Math.floor((left + right) / 2);
    if (times[mid]! <= time) left = mid;
    else right = mid;
  }
  return left;
}

export function mergeStudyShots(shots: StudyShot[], index: number): StudyShot[] | undefined {
  const a = shots[index - 1], b = shots[index];
  if (!a || !b) return;
  const observation = [a.observation, b.observation].filter(Boolean).join(" / ");
  const hypothesis = [a.hypothesis, b.hypothesis].filter(Boolean).join(" / ");
  const narrative = [a.narrative, b.narrative].filter(Boolean).join(" / ");
  if (observation.length > 240 || hypothesis.length > 240 || narrative.length > 240) return;
  return [...shots.slice(0, index - 1), { ...a, observation, hypothesis, ...(narrative ? { narrative } : {}) },
    ...shots.slice(index + 1)];
}

// The transfer surface is deliberately narrow. No observation, filename, media, transcript,
// scene labels or machine-generated interpretation are passed to the learning editor.
export function studyDraft(data: StudyEvidence, input: StudyEdit): StudyDraft | null {
  const fields = [input.technique, input.condition, input.counterexample].map(item => item.trim());
  if (fields.some(s => !s || /[\\/\r\n"“”「」<>]|(?:data|file|https?|blob):|\.(?:mp4|webm|mkv|mov|m4v|wav|jpg|png)\b/i.test(s))) return null;
  return {
    technique: fields[0]!, condition: fields[1]!, counterexample: fields[2]!,
    evidence: "本机参考片 " + data.sha256.slice(0, 12) + " · 源 " +
      data.times[0]!.toFixed(3) + "–" + data.end.toFixed(3) + " 秒",
  };
}
