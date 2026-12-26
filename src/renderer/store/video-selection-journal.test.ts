// @vitest-environment happy-dom
import { beforeEach, expect, it } from "vitest";
import { takeSelectionSnapshot } from "@shared/take-selection-history";
import type { ProjectWorkspace, Shot } from "@shared/types/domain";
import type { EditHistoryCommand } from "./useEditHistoryStore";
import { loadSelections, saveSelections } from "./video-selection-journal";

function fixture(selected = "b") {
  const ws = {
    project: { id: "p" }, dirPath: "one",
    shots: [{ id: "s", episodeId: "e", durationSec: 4, trimInSec: 0, trimOutSec: 4,
      selectedVideoTakeId: selected, selectedSpeechTakeId: null }],
    takes: ["a", "b", "c"].map(id => ({ id, kind: "video", shotId: "s", mediaSha256: id })),
  } as unknown as ProjectWorkspace;
  const state = (id: string) => takeSelectionSnapshot({ ...ws.shots[0], selectedVideoTakeId: id } as Shot);
  const command = (a: string, b: string): EditHistoryCommand => ({
    kind: "take_select", takeKind: "video", projectId: "p", shotId: "s", episodeId: "e",
    beforeTakeId: a, afterTakeId: b, beforeState: state(a), afterState: state(b), label: "采用", timestampMs: 1,
  });
  return { ws, command };
}
beforeEach(() => localStorage.clear());
it("round trips a chain and scopes redo to the actual selected version", () => {
  const { ws, command } = fixture("c");
  const a = command("a", "b"), b = command("b", "c");
  expect(saveSelections(ws, { undoStack: [a, b], redoStack: [] })).toBe(true);
  expect(loadSelections(ws).undoStack).toEqual([a, b]);
  ws.shots[0]!.selectedVideoTakeId = "b";
  saveSelections(ws, { undoStack: [a], redoStack: [b] });
  expect(loadSelections(ws)).toEqual({ undoStack: [a], redoStack: [b] });
});
it.each(["dir", "episode", "media", "audio", "trim", "removed", "corrupt"])("drops stale or invalid %s", reason => {
  const { ws, command } = fixture();
  saveSelections(ws, { undoStack: [command("a", "b")], redoStack: [] });
  if (reason === "dir") ws.dirPath = "two";
  if (reason === "episode") ws.shots[0]!.episodeId = "two";
  if (reason === "media") ws.takes[0]!.mediaSha256 = "changed";
  if (reason === "audio") ws.shots[0]!.nativeAudioEnabled = false;
  if (reason === "trim") ws.shots[0]!.trimOutSec = 3;
  if (reason === "removed") ws.takes.shift();
  if (reason === "corrupt") localStorage.setItem(localStorage.key(0)!, "{");
  expect(loadSelections(ws).undoStack).toHaveLength(0);
});
