import { expect, it } from "vitest";
import { retakeNote, sourceWindows } from "./retake-credit";
import type { Take } from "./types/domain";

const video = (id: string) => ({ id, shotId: "s", durationSec: 4, kind: "video", mediaSha256: id.repeat(64) }) as Take;
const base = video("a"), patch = video("b"), out = video("c");
out.providerInfo = "FFmpeg 无损帧级拼接";
out.promptSnapshot = retakeNote("本镜", "p", base, out.mediaSha256!, {
  first: 18, choice: {
    fps: 24, frames: 96, targetFirst: 52, length: 45, token: "not-saved", label: "test",
    source: { takeId: patch.id, sha: patch.mediaSha256!, revision: 2, confirmedLocalUse: true },
  },
});
const index = new Map([base, patch, out].map(t => [t.id, t]));
const clip = { shotId: "s", takeId: "c", hash: out.mediaSha256, from: 0, to: 4,
  rate: 1, freeze: 0, start: 18.4, end: 22.4, audio: null };

it("reports 51 protected frames and the 45 used source frames without extending the patch to the hold", () => {
  const parts = sourceWindows("p", clip, index);
  expect(parts.map(p => p.source)).toEqual(["a", "b"]);
  expect(parts[0]?.to).toBe(51 / 24);
  expect(parts[1]?.from).toBeCloseTo(17 / 24);
  expect(parts[1]?.to).toBeCloseTo(62 / 24);
  expect(parts[1]?.end).toBeCloseTo(22.4);
  expect(out.promptSnapshot).not.toContain("not-saved");
});

it("maps trimmed and retimed use without crediting a discarded source or inferring a missing parent", () => {
  const trimmed = { ...clip, from: 2.5, to: 3.5, rate: 2, freeze: 1, end: 19.9 };
  const parts = sourceWindows("p", trimmed, index);
  expect(parts.map(p => p.source)).toEqual(["b"]);
  expect(parts[0]?.end).toBeCloseTo(18.9);
  expect(sourceWindows("other", clip, index)).toEqual([]);
  const stale = new Map(index).set("b", {...patch, mediaSha256: "d".repeat(64)});
  expect(sourceWindows("p", clip, stale)).toEqual([]);
});
