// @vitest-environment happy-dom
import { beforeEach, expect, it } from "vitest";
import type { ProjectWorkspace } from "../../shared/types/domain";
import { readResumePosition, saveResumePosition } from "./resume-position";

const workspace = (id: string) => ({ project: { id }, episodes: [{ id: "ep" }], shots: [
  { id: "a", episodeId: "ep", sceneId: "scene", orderIndex: 0 },
  { id: "b", episodeId: "ep", sceneId: "scene", orderIndex: 2 },
  { id: "other", episodeId: "ep", sceneId: "other", orderIndex: 1 },
] }) as unknown as ProjectWorkspace;

beforeEach(() => localStorage.clear());
it("restores only the matching project and falls back to the nearest shot in the same scene", () => {
  const ws = workspace("one");
  saveResumePosition(ws, "ep", "b", "editor");
  expect(readResumePosition(workspace("two"))).toBeNull();
  expect(readResumePosition(ws)).toMatchObject({ episodeId: "ep", shotId: "b", stage: "editor", warning: null });
  ws.shots = ws.shots.filter((s) => s.id !== "b");
  expect(readResumePosition(ws)).toMatchObject({ shotId: "a", warning: expect.stringContaining("同场最近") });
  ws.shots = ws.shots.filter((s) => s.id !== "a");
  expect(readResumePosition(ws)).toMatchObject({ shotId: null, warning: expect.stringContaining("同场没有") });
});

it("ignores malformed, wrong-project and removed-episode positions", () => {
  const ws = workspace("one");
  localStorage.setItem("aivora.resume.v1.one", "{");
  expect(readResumePosition(ws)).toBeNull();
  localStorage.setItem("aivora.resume.v1.one", JSON.stringify({ projectId: "two", episodeId: "ep", stage: "editor" }));
  expect(readResumePosition(ws)).toBeNull();
  localStorage.setItem("aivora.resume.v1.one", JSON.stringify({ projectId: "one", episodeId: "removed", stage: "editor" }));
  expect(readResumePosition(ws)).toBeNull();
});
