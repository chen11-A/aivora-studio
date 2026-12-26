import { describe, expect, it } from "vitest";
import {
  initialStudyEdit, mergeStudyShots, studyAt, studyDraft, studyInterval, studyNoteSchema,
  studyRequest, validStudyEdit, type StudyEvidence,
} from "../../shared/reference-study";
import { measureStudyCuts } from "./reference-study";

const data: StudyEvidence = {
  sha256: "a".repeat(64), start: 12, end: 12.8, times: [12.01, 12.06, 12.2, 12.24, 12.7],
  candidates: [2, 3], audioState: "absent",
};

describe("local reference study", () => {
  it("retains both sides of a single-frame insert, including possible flash false positives", () => {
    const rgb = Buffer.concat([10, 12, 210, 11, 10].map(value => Buffer.alloc(32 * 32 * 3, value)));
    expect(measureStudyCuts(rgb, 5).candidates).toEqual([2, 3]);
    expect(() => measureStudyCuts(rgb, 4)).toThrow();
  });
  it("uses actual source timestamps for variable cadence and half-open boundaries", () => {
    const edit = initialStudyEdit(data);
    expect(studyInterval(data, edit.shots, 1)).toEqual({ first: 2, next: 3, key: 2, start: 12.2, end: 12.24 });
    expect(studyAt(data.times, 12.239)).toBe(2);
    expect(studyAt(data.times, 12.24)).toBe(3);
    edit.shots[0]!.keyframe = 1;
    expect(studyInterval(data, edit.shots, 0).key).toBe(1);
    expect(validStudyEdit(data, edit)).toBe(true);
    edit.shots[0]!.keyframe = 2;
    expect(validStudyEdit(data, edit)).toBe(false);
    edit.shots[0]!.keyframe = undefined;
    expect(validStudyEdit({ ...data, times: [12, 12, 12.2, 12.5] }, edit)).toBe(false);
    expect(validStudyEdit({ ...data, end: 12.7 }, edit)).toBe(false);
  });
  it("keeps separate sound and action marks across corrected cuts and rejects phantom audio", () => {
    const edit = initialStudyEdit(data);
    edit.shots[1]!.observation = "brief insert";
    edit.marks.push({ kind: "sound", from: 12.1, to: 12.6, note: "lead" });
    expect(validStudyEdit(data, edit)).toBe(false);
    const merged = mergeStudyShots(edit.shots, 1)!;
    expect(merged[0]!.observation).toBe("brief insert");
    expect(validStudyEdit({ ...data, audioState: "decoded" }, { ...edit, shots: merged })).toBe(true);
    expect(validStudyEdit(data, { ...edit, marks: [{ kind: "action", from: 12.1, to: 12.9, note: "late" }] })).toBe(false);
  });
  it("never accepts a renderer-specified file or a clip without explicit permission", () => {
    const request = { action: "pick", projectId: "p" };
    expect(studyRequest.safeParse(request).success).toBe(false);
    expect(studyRequest.safeParse({ ...request, permitted: true, sourceFilePath: "arbitrary.mp4" }).success).toBe(false);
    expect(studyRequest.safeParse({ ...request, permitted: true }).success).toBe(true);
  });
  it("restricts transfer to authored abstract fields and a generated locator", () => {
    const edit = { ...initialStudyEdit(data), technique: "切到反应", condition: "动作已结束", counterexample: "需要继续观察" };
    edit.shots[0]!.observation = "private text";
    const draft = studyDraft(data, edit);
    expect(draft).toEqual({ technique: edit.technique, condition: edit.condition, counterexample: edit.counterexample,
      evidence: "本机参考片 aaaaaaaaaaaa · 源 12.010–12.800 秒" });
    expect(studyDraft(data, { ...edit, technique: "file:///private/video.mp4" })).toBeNull();
    expect(studyNoteSchema.safeParse({ id: "3430652b-6b01-479f-b086-a38c2000ff25",
      revision: "a9440b3a-9c5e-4fe0-bc4e-3de422ab6c4f", savedAt: "2026-10-01T12:00:00Z",
      evidence: { ...data, images: ["forbidden"] }, edit }).success).toBe(false);
  });
});
