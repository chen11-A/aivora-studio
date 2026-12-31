// @vitest-environment happy-dom
import * as React from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { DesktopRequest, DesktopResponse, Snapshot, VisionReview } from "../app/contracts";
import type { ObservationSelection } from "../app/extra-contracts";
import type { ObservationManifest } from "../observations/contracts";
import { ObservationPanel } from "./ObservationPanel";

const seam = (previousClipId: string, nextClipId: string): ObservationSelection =>
  ({ purpose: "seam", previousClipId, nextClipId });
const first = seam("17", "18");
const other = seam("16", "17");
let container: HTMLDivElement, root: ReturnType<typeof createRoot>;
let request: ReturnType<typeof vi.fn<(req: DesktopRequest) => Promise<DesktopResponse>>>;

function observed(id: string): DesktopResponse {
  const basis = { projectId: "p", revision: 167, purpose: "seam",
    targets: id.split("-").map((clipId, i) => ({ clipId, role: i ? "next" : "previous" })) };
  const frames = Array.from({ length: 6 }, (_, i) =>
    ({ id: "f" + i, targetIndex: i < 3 ? 0 : 1, frameIndex: i, sourceTick: i * 8000 }));
  return { kind: "observation", projectId: "p", revision: 167, observationId: id,
    directory: id, url: id, manifest: { basis, frames } as ObservationManifest };
}

function quote(): DesktopResponse {
  const review: VisionReview = { projectId: "p", revision: 167, observationId: "17-18", digest: "quote-17",
    evidenceDigest: "evidence", requestId: "one", bodySha256: "body", account: "模拟", accountId: "a",
    remoteProjectId: "remote", billingScope: "mock", model: "offline", modelVersion: "v1",
    checkedAt: Date.now(), maxOutputTokens: 1024, priceSource: "mock", layout: "frames",
    prompt: "上一接缝提问", paid: true, ceilingMicrosUsd: 1000, frames: [], images: [],
    expiresAt: Date.now() + 60_000 };
  return { kind: "visionReview", review };
}

beforeEach(() => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  request = vi.fn(async (req: DesktopRequest): Promise<DesktopResponse> => {
    if (req.kind === "observe" && req.selection.purpose === "seam")
      return observed(req.selection.previousClipId + "-" + req.selection.nextClipId);
    if (req.kind === "cloudVision" && req.phase === "prepare") return quote();
    if (req.kind === "cloudVision" && req.phase === "cancel") return { kind: "cancelled" };
    throw Error("意外请求");
  });
  vi.stubGlobal("aivoraV4", { request });
});

afterEach(async () => {
  await React.act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

async function show(selection: ObservationSelection, revision = 167, project = "p", extra: ObservationSelection[] = []) {
  const snapshot = { project: { id: project }, revision, production: { activeEpisodeId: "e" } } as Snapshot;
  const choices = [selection, ...extra].map(s => ({ selection: s, label: "观察" }));
  await React.act(async () => root.render(React.createElement(ObservationPanel, { snapshot, choices, busy: false })));
}
const control = (id: string) => container.querySelector<HTMLButtonElement>('[data-testid="' + id + '"]');
const observe = () => container.querySelector("button")!;
const click = async (node: HTMLElement) => React.act(async () => node.click());
const fill = async (selector: string, value: string) => React.act(async () => {
  const field = container.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector)!;
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!.call(field, value);
  field.dispatchEvent(new Event("input", { bubbles: true }));
});
async function prepare() {
  await show(first);
  await click(observe());
  await click(container.querySelector<HTMLInputElement>('input[type="checkbox"]')!);
  await fill('[aria-label="人工看片意见"]', "旧稿");
  await click(control("vision-prepare")!);
  await fill('[data-testid="vision-limit"]', "0.01");
  await click(control("vision-consent")!);
  expect(control("vision-confirm")?.disabled).toBe(false);
}

it("keeps an identical rerender but clears frames, annotations and approval when 17→18 changes to 16→17", async () => {
  await prepare();
  await show(seam("17", "18"));
  expect(control("vision-confirm")?.disabled).toBe(false);
  await show(other);
  expect(control("observation-result")).toBeNull();
  expect(control("vision-prepare")).toBeNull();
  expect(control("vision-confirm")).toBeNull();
  expect(request).toHaveBeenCalledWith(expect.objectContaining({ phase: "cancel", digest: "quote-17" }));
  await show(first);
  expect(control("observation-result")).toBeNull();
  await click(observe());
  expect(container.querySelector<HTMLTextAreaElement>('[aria-label="人工看片意见"]')!.value).toBe("");
  expect(container.querySelector('input:checked')).toBeNull();
});

it("ignores late evidence even after a round trip through a different seam", async () => {
  let resolve!: (value: DesktopResponse) => void;
  request.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
  await show(first);
  await click(observe());
  await show(other);
  await show(first);
  await React.act(async () => resolve(observed("17-18")));
  expect(control("observation-result")).toBeNull();
  await show(other);
  await click(observe());
  expect(control("observation-result")?.textContent).toContain("16-17");
});

it("does not release a pending approval when navigating via an unavailable seam", async () => {
  await prepare();
  let resolve!: (value: DesktopResponse) => void;
  request.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
  await click(control("vision-confirm")!);
  try {
    await show(other);
    expect(control("observation-result")).toBeNull();
    await React.act(async () => root.render(null));
    await show(first);
    expect(observe().disabled).toBe(true);
    await click(observe());
  } finally {
    await React.act(async () => resolve({ kind: "cancelled" }));
  }
  expect(observe().disabled).toBe(false);
  expect(control("observation-result")).toBeNull();
  expect(request.mock.calls.filter(([r]) => r.kind === "cloudVision" && r.phase === "confirm")).toHaveLength(1);
  expect(request.mock.calls.filter(([r]) => r.kind === "observe")).toHaveLength(1);
});

it("discards a late quote while keeping the new seam locked until the request finishes", async () => {
  await show(first);
  await click(observe());
  let resolve!: (value: DesktopResponse) => void;
  request.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
  await click(control("vision-prepare")!);
  try {
    await show(other);
    expect(observe().disabled).toBe(true);
  } finally {
    await React.act(async () => resolve(quote()));
  }
  expect(control("vision-confirm")).toBeNull();
  expect(control("observation-result")).toBeNull();
  await click(observe());
  expect(control("observation-result")?.textContent).toContain("16-17");
  expect(control("vision-confirm")).toBeNull();
});

it("invalidates evidence for either endpoint, the full selection list, revision and project", async () => {
  for (const change of [
    () => show(seam("17", "18-b")), () => show(seam("17-b", "18")),
    () => show(first, 167, "p", [other]), () => show(first, 168), () => show(first, 167, "p2"),
  ]) {
    await show(first);
    await click(observe());
    expect(control("observation-result")).toBeTruthy();
    await change();
    expect(control("observation-result")).toBeNull();
    await show(first);
    expect(control("observation-result")).toBeNull();
  }
});
