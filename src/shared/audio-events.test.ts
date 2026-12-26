import { describe, expect, it } from "vitest";
import { actionEventTable, requireActionEvents, speechEventTable } from "./audio-events";

describe("one timeline for onset events", () => {
  const clip = (offsetSec: number) => ({ id: "s", title: "门口",
    actionSfxCues: [{ id: "a", kind: "door" as const, offsetSec, volumeDb: -8 }] });
  const windows = [{ shotId: "s", startSec: 3, endSec: 4 }];
  it("keeps zero, 950ms and the last millisecond, never moves an invalid onset earlier", () => {
    for (const offset of [0, 0.95, 0.999]) {
      expect(requireActionEvents([clip(offset)], windows)[0]?.atSec).toBe(3 + offset);
    }
    for (const offset of [-0.01, 1, Infinity]) {
      expect(actionEventTable([clip(offset)], windows).errors).toHaveLength(1);
      expect(() => requireActionEvents([clip(offset)], windows)).toThrow("门口");
    }
    expect(() => requireActionEvents([clip(0)], [])).toThrow("门口");
  });
  it("overlaps explicit starts, follows the latest end and preserves a gap", () => {
    const turns = [{id: "a"}, {id: "b", offsetSec: 0}, {id: "c"}, {id: "d", offsetSec: 5}];
    expect(speechEventTable(turns, [2, 1, 1, 2]).map(cue => cue.startSec)).toEqual([0, 0, 2, 5]);
    expect(() => speechEventTable([{id: "bad", offsetSec: -1}], [1])).toThrow();
  });
});
