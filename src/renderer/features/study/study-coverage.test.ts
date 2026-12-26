import { describe, expect, it } from "vitest";
import { emptyStudyShot, initialStudyEdit, type StudyEvidence } from "@shared/reference-study";
import { cutDelta, sameMeasurement, studyCoverage } from "./study-coverage";

const scan: StudyEvidence = {sha256: "a".repeat(64), start: 0, end: 10, times: [0,1,2,3,4,5,6,7,8,9],
  candidates: [2,5,8], audioState: "decoded"};
const item = (start: number, end: number, sha256 = scan.sha256) => ({
  id: "test", revision: "r", savedAt: "t", evidence: {...scan, sha256, start, end}, edit: initialStudyEdit(scan),
});
describe("local study interval ownership", () => {
  it("merges coverage without joining authorship or trusting a short filename digest", () => {
    const notes = [item(0, 10), item(7, 20), item(75, 85), item(20, 75, "a".repeat(63) + "b")];
    const group = studyCoverage(notes, scan, 170);
    expect(group.covered).toBe(30);
    expect(group.next).toEqual({start:20, end:75});
    expect(group.overlap.length).toBe(2);
    expect(studyCoverage([item(0, 10)], scan, 170).next).toEqual({start:10,end:70});
    expect(sameMeasurement(notes[0]!, scan)).toBe(true);
    expect(sameMeasurement(notes[0]!, {...scan, audioState:"absent"})).toBe(false);
    expect(sameMeasurement(notes[0]!, {...scan, times: [0,2,4]})).toBe(false);
  });
  it("counts a crowded correction once and keeps the original detector list", () => {
    const delta = cutDelta(scan, [0,4,9].map(emptyStudyShot));
    expect(delta.shifts).toEqual([{auto:2, author:4},{auto:8, author:9}]);
    expect(delta.omitted).toEqual([5]);
    expect(scan.candidates).toEqual([2,5,8]);
  });
});
