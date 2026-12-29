import { describe, expect, it } from "vitest";
import { acceptsFrame, acceptsRender } from "./render-identity";

describe("preview identity at late completion", () => {
  it("accepts only the current project and committed version", () => {
    const request = { projectId: "A", revision: 10 };
    expect(acceptsRender({ project: { id: "A" }, revision: 10 }, request)).toBe(true);
    expect(acceptsRender({ project: { id: "B" }, revision: 10 }, request)).toBe(false);
    expect(acceptsRender(undefined, request)).toBe(false);
  });
  it("discards revision N after edit and Undo both create newer revisions", async () => {
    let complete!: () => void;
    const late = new Promise<void>(resolve => { complete = resolve; });
    let snapshot = { project: { id: "A" }, revision: 10 };
    const result = late.then(() => acceptsRender(snapshot, { projectId: "A", revision: 10 }));
    snapshot = { ...snapshot, revision: 11 }; // trim
    snapshot = { ...snapshot, revision: 12 }; // Undo restores content, not the old revision
    complete();
    expect(await result).toBe(false);
  });
  it("ignores superseded exact-frame seek even at the same revision", () => {
    const snapshot = { project: { id: "A" }, revision: 10 };
    const request = { projectId: "A", revision: 10 };
    expect(acceptsFrame(snapshot, request, 4, 5)).toBe(false);
    expect(acceptsFrame(snapshot, request, 5, 5)).toBe(true);
  });
});
