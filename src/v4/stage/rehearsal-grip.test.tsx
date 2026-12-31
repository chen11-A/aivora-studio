// @vitest-environment happy-dom
import * as React from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { RevisionEdit, Snapshot } from "../app/contracts";
import type { DirectorShot } from "../film";
import { TICKS_PER_SECOND } from "../timeline";
import { StageContinuity } from "../ui/StageContinuity";
import { emptyObservation, type Observation } from "./contact";
import { cutState } from "./cut-state";
import { initialRehearsal, localRehearsal, validateRehearsal, type Rehearsal } from "./rehearsal";
import { applyStudioChange, findPlan, joinIssues, shotStudio, validateStudio } from "./studio";

vi.mock("../ui/StageView", () => ({ ThreePreview: () => null }));

const durationTick = 5 * TICKS_PER_SECOND;
const anchor = "摊开书的左页外沿";
const gap: Rehearsal = { ...initialRehearsal("touch", 5, 1/30), anchor, contactMode: "leave-gap" };
const pull: Rehearsal = { ...initialRehearsal("pull", 5), anchor, contactMode: "first-touch", touchSec: .35 };
const release: Rehearsal = { ...initialRehearsal("release", 5), anchor };
const pose = (plan: Rehearsal, frame: number) => localRehearsal("room", plan, frame * TICKS_PER_SECOND / 30, durationTick);

it("keeps the legacy lower pose and mirrors only the working fingers and cuff in page coordinates", () => {
  for (const plan of [gap, pull, release]) {
    expect(plan).not.toHaveProperty("gripEnd");
    for (const frame of [0, 10, 11, 98, 99, 120, 149]) {
      const legacy = pose(plan, frame);
      expect(pose({ ...plan, gripEnd: "bottom" }, frame)).toEqual(legacy);
      const upper = pose({ ...plan, gripEnd: "top" }, frame);
      expect(upper.camera).toEqual(legacy.camera);
      expect(pose({ ...plan, gripEnd: "top", camera: "back" }, frame).objects).toEqual(upper.objects);
      const moving = ["食指", "拇指", "袖口"];
      expect(upper.objects.filter(o => moving.includes(o.id))).toHaveLength(3);
      for (const item of legacy.objects) {
        const actual = upper.objects.find(o => o.id === item.id)!;
        if (!moving.includes(item.id)) expect(actual).toEqual(item);
        else {
          const [x, y, z] = item.position;
          expect(z).toBeGreaterThan(0);
          expect(actual.position).toEqual([x, y, -z]);
          if (item.id === "食指") expect(actual.rotation[0]).toBe(-item.rotation[0]);
        }
      }
    }
  }
  const upper = (p: Rehearsal, n: number) => pose({ ...p, gripEnd: "top" }, n).objects;
  expect(upper(gap, 149)).toEqual(upper(pull, 0));
  expect(upper(pull, 149)).toEqual(upper(release, 0));
  expect(() => validateRehearsal({ ...pull, gripEnd: "left" } as unknown as Rehearsal, durationTick)).toThrow(/夹点/);
  expect(() => validateRehearsal({ ...initialRehearsal("ticket", 5), gripEnd: "top" }, durationTick)).toThrow(/夹点/);
});

const shots: DirectorShot[] = ["17", "18", "19"].map(id => ({
  id, sceneId: "room", title: id, durationTick, lines: [], beatIds: [], referenceEntityIds: [],
}));
const a = shots[0]!, b = shots[1]!, c = shots[2]!;
function project(): Snapshot {
  const scenes = [{ id: "room", episodeId: "e", title: "书店" }];
  const base = { scriptRevision: "r", outlineId: "o" };
  const clips = [a, b].map((shot, index) => ({
    id: shot.id, shotId: shot.id, takeId: "v" + shot.id, assetId: "movie", sourceInTick: 0,
    sourceOutTick: durationTick, timelineStartTick: durationTick * index,
  }));
  return {
    schemaVersion: 1, revision: 1, canUndo: false, canRedo: false,
    project: { id: "p", title: "测试", scriptText: "夹住纸角" }, episodes: [{ id: "e", title: "练习" }], scenes, shots,
    stage: { worlds: [], bindings: [] },
    assets: [{ id: "movie", kind: "video", name: "片", relativePath: "v.mp4", sha256: "1".repeat(64), byteLength: 1, durationTick }],
    timeline: { version: 1, frameRate: { num: 30, den: 1 }, width: 640, height: 360, audioMode: "tracks",
      tracks: [{ id: "video", kind: "video", clips }] },
    production: { activeEpisodeId: "e", jobs: [], episodeTimelines: [], episodeOverlays: [], subtitleDocuments: [],
      takes: clips.map(clip => ({ ...base, ...clip, id: clip.takeId, proposalId: "script", referenceCandidateIds: [] })),
      takeSelections: clips.map(({ shotId, takeId }) => ({ shotId, takeId, locked: false })) },
    film: { scriptRevision: "r", scriptSources: [], previousOutlines: [], variants: [], candidates: [], adoptions: [],
      outline: { scriptRevision: "r", id: "o", scenes, entities: [], beats: [] },
      proposals: [{ ...base, id: "script", shots }], adoptedProposalId: "script" },
  };
}
function put(s: Snapshot, shot: DirectorShot, plan: Rehearsal) {
  applyStudioChange(s, { kind: "plan", shotId: shot.id, plan, basis: cutState(s, shot).basis });
}
function see(s: Snapshot, shot: DirectorShot, frame: number, phase: Observation["phase"], x = .37) {
  applyStudioChange(s, { kind: "observe", shotId: shot.id, basis: cutState(s, shot).basis,
    observation: { ...emptyObservation(frame), phase, anchor, visibility: "clear", length: 1,
      marks: { spineTop:[.7,.1], spineBottom:[.7,.9], edgeTop:[.4,.1], edgeBottom:[.4,.9], corner:[x,.4], finger:[x+.02,.4] } } });
}

it("checks both joins against explicit endpoints even when a switch of camera and all observations are valid", () => {
  const s = project();
  put(s, a, gap);
  see(s, a, 149, "approach");
  const upper: Rehearsal = { ...pull, gripEnd: "top", camera: "back", relation: "reverse" };
  const issues = (shot: DirectorShot, p: Rehearsal) => joinIssues(s, shot, p, cutState(s, shot));
  expect(findPlan(s, a)!.plan).not.toHaveProperty("gripEnd");
  expect(issues(b, upper)).toEqual([]);
  put(s, a, { ...gap, gripEnd: "top" });
  expect(issues(b, upper)).toEqual([]);
  expect(issues(b, { ...upper, gripEnd: "bottom" }).join()).toContain("上下端");
  put(s, b, upper);
  see(s, b, 150, "approach");
  see(s, b, 161, "touch");
  see(s, b, 242, "grip");
  see(s, b, 263, "pull", .31);
  see(s, b, 299, "held", .25);
  expect(issues(c, release)).toEqual([]);
  expect(issues(c, { ...release, gripEnd: "bottom" }).join()).toContain("上下端");
  put(s, c, { ...release, gripEnd: "top" });
  validateStudio(s.stage.studio);
  expect(shotStudio(s, c).issues).toEqual([]);
  put(s, a, { ...gap, gripEnd: "bottom" });
  expect(shotStudio(s, b).issues.join()).toContain("上下端");
  expect(shotStudio(s, c).issues.join()).toContain("上游");
});

it("copies an explicit end and requires a new preview before saving through the local rehearsal editor", async () => {
  const snapshot = project();
  put(snapshot, a, { ...gap, gripEnd: "top" });
  put(snapshot, b, pull);
  const edit = vi.fn<(command: RevisionEdit, description: string) => void>();
  const container = document.createElement("div");
  const root = createRoot(container);
  const byId = (id: string) => container.querySelector<HTMLButtonElement>(`[data-testid="stage-${id}"]`)!;
  const change = (id: string, value: string) => React.act(() => {
    const select = container.querySelector<HTMLSelectElement>(`[data-testid="stage-${id}"]`)!;
    select.value = value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  try {
    await React.act(() => root.render(<StageContinuity snapshot={snapshot} shots={shots} busy={false} edit={edit}/>));
    await React.act(() => { container.querySelector("details")!.open = true; });
    await change("shot", b.id);
    expect(byId("grip-end").value).toBe("");
    await change("grip-end", "bottom");
    expect(byId("issues").textContent).toContain("上下端");
    await React.act(() => [...container.querySelectorAll("button")].find(x => x.textContent === "沿用上镜计划位置")!.click());
    expect(byId("grip-end").value).toBe("top");
    expect(byId("save").disabled).toBe(true);
    await React.act(() => byId("rehearse").click());
    await React.act(() => byId("save").click());
    expect(edit.mock.calls[0]?.[0]).toMatchObject({ type: "editStudio", change: { kind: "plan", shotId: b.id,
      plan: { ...pull, angleIn: gap.angleOut, crossingIn: gap.crossingOut, gripEnd: "top" } } });
    await change("action", "door");
    expect(byId("grip-end")).toBeNull();
  } finally {
    await React.act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});
