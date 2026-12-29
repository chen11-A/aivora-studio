import { z } from "zod";
import type { Take } from "./types/domain";
import type { DeliveryUsage } from "./types/delivery-usage";
import type { RetakeChoice } from "./retake-window";

// Keep the normal readable edit note first. Local lineage is never a permission,
// a new model prompt, an approval or a reason to alter the original review.
const tag = "\n[原速来源] ";
const restricted = "仅限另批片段";
const key = z.string().min(1).max(128);
const sha = z.string().regex(/^[0-9a-f]{64}$/i);
const ref = z.object({ id: key, hash: sha }).strict();
const schema = z.object({
  v: z.literal(1), project: key, shot: key, output: sha, base: ref, patch: ref,
  fps: z.number().positive().max(240), target: z.number().int().nonnegative(),
  first: z.number().int().nonnegative(), count: z.number().int().positive(),
  release: z.object({ attemptId: key, revision: z.number().int().positive() }).strict().optional(),
}).strict();
type Edit = { choice: RetakeChoice; first: number; releasedAttemptId?: string };
type Clip = DeliveryUsage[number];
export type SourceSpan = { source: string; from: number; to: number; start: number; end: number };

export function retakeNote(note: string, project: string, base: Take, output: string, edit?: Edit) {
  const patch = edit?.choice.source;
  const limited = edit?.releasedAttemptId !== undefined;
  const missing = "另批片段缺少可复核的来源、动作或授权版本，请重新试排。";
  if (limited && (!patch || !base.mediaSha256)) throw Error(missing);
  if (!edit || !patch || !base.mediaSha256) return note;
  const result = schema.safeParse({ v: 1, project, shot: base.shotId, output,
    base: { id: base.id, hash: base.mediaSha256 }, patch: { id: patch.takeId, hash: patch.sha },
    ...(limited ? { release: { attemptId: edit.releasedAttemptId, revision: patch.revision } } : {}),
    fps: edit.choice.fps, target: edit.choice.targetFirst - 1, first: edit.first - 1, count: edit.choice.length });
  if (limited) {
    if (!result.success || !result.data.release) throw Error(missing);
    const payload = JSON.stringify(result.data);
    if (payload.length > 2048) throw Error(missing);
    const label = note.includes(restricted) ? note : "【" + restricted + "】" + note;
    return label.replaceAll(tag, " ") + tag + payload;
  }
  return result.success ? note + tag + JSON.stringify(result.data) : note;
}

// Older ordinary edits can have a missing or unreadable lineage footer. Only
// explicitly limited edits depend on it, even if their footer was damaged.
export function isRestrictedRetake(take: Pick<Take, "kind" | "providerInfo" | "promptSnapshot">) {
  if (take.kind !== "video" || take.providerInfo !== "FFmpeg 无损帧级拼接") return false;
  const text = typeof take.promptSnapshot === "string" ? take.promptSnapshot : "";
  return text.includes(restricted) || (text.includes(tag) && /"release"\s*:/.test(text));
}

export function readRetakeEdit(take: Take) {
  if (typeof take.promptSnapshot !== "string") return null;
  const parts = take.promptSnapshot?.split(tag);
  if (parts?.length !== 2 || !parts[1] || parts[1].length > 2048) return null;
  try { return schema.parse(JSON.parse(parts[1])); } catch { return null; }
}

export function retakeLabel(take: Take) {
  if (take.providerInfo !== "FFmpeg 无损帧级拼接") return take.promptSnapshot;
  return take.promptSnapshot.split(tag)[0] ?? take.promptSnapshot;
}

// One verified local splice only. Do not infer missing parents from timestamps,
// version numbers, similar pixels or filenames. Film ranges are half-open.
export function sourceWindows(project: string, clip: Clip, takes: ReadonlyMap<string, Take>) {
  const out = takes.get(clip.takeId);
  if (!out || out.kind !== "video" || out.providerInfo !== "FFmpeg 无损帧级拼接" ||
      !out.mediaSha256 || out.mediaSha256 !== clip.hash || out.shotId !== clip.shotId ||
      !out.durationSec || clip.from < 0 || clip.to > out.durationSec + .005 || clip.from >= clip.to ||
      clip.rate <= 0 || clip.end <= clip.start) return [];
  const edit = readRetakeEdit(out);
  if (!edit) return [];
  const spans: SourceSpan[] = [];
  try {
    const base = takes.get(edit.base.id), patch = takes.get(edit.patch.id);
    if (edit.output !== clip.hash || project !== edit.project || edit.shot !== clip.shotId ||
        !base?.durationSec || !patch?.durationSec || base.kind !== "video" || patch.kind !== "video" ||
        base.shotId !== edit.shot || patch.shotId !== edit.shot || base.mediaSha256 !== edit.base.hash ||
        patch.mediaSha256 !== edit.patch.hash || new Set([base.id, patch.id, out.id]).size !== 3 ||
        Math.abs(base.durationSec - out.durationSec) > .005) return [];
    const start = edit.target / edit.fps, end = (edit.target + edit.count) / edit.fps;
    if (end > out.durationSec + .005 || (edit.first + edit.count) / edit.fps > patch.durationSec + .005) return [];
    const add = (source: string, a: number, b: number, delta: number) => {
      const left = Math.max(a, clip.from);
      const right = Math.min(b, clip.to, clip.from + (clip.end - clip.start) * clip.rate);
      if (left < right) spans.push({ source, from: left + delta, to: right + delta,
        start: clip.start + (left - clip.from) / clip.rate, end: clip.start + (right - clip.from) / clip.rate });
    };
    add(base.id, 0, start, 0);
    add(patch.id, start, end, edit.first / edit.fps - start);
    add(base.id, end, out.durationSec, 0);
  } catch { return []; }
  return spans;
}
