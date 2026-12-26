import { beforeEach, expect, it, vi } from "vitest";
import { ProjectWorkspaceSchema, type ProjectWorkspace } from "@shared/types/domain";

const client = vi.hoisted(() => ({
  importProjectArchive: vi.fn(), openProject: vi.fn(), listProjects: vi.fn(), updateShot: vi.fn(), updateAsset: vi.fn(), updateEpisode: vi.fn(),
  toggleAssetLock: vi.fn(), importAssetImage: vi.fn(), selectAssetCandidate: vi.fn(),
  moveShot: vi.fn(), deleteShot: vi.fn(), createShot: vi.fn(), importProjectBgm: vi.fn(),
  clearProjectBgm: vi.fn(), updateProjectSettings: vi.fn(),
}));
vi.mock("../lib/desktop-client", () => ({ getDesktopClient: () => client }));
import { flushPendingSaves, useStudioStore } from "./useStudioStore";
import { useEditHistoryStore } from "./useEditHistoryStore";

function workspace(id: string, text = "original") {
  const time = "2026-12-20T00:00:00Z";
  return ProjectWorkspaceSchema.parse({
    project: { id, name: id, createdAt: time, updatedAt: time }, dirPath: "mock",
    episodes: ["ep", "more"].map((ep, i) => ({
      id: id + ep, projectId: id, orderIndex: i, title: ep, scriptText: text, updatedAt: time,
    })),
    assets: [{ id: "a", projectId: id, kind: "character", name: "actor", description: text, updatedAt: time }],
    scenes: [], jobs: [], takes: [],
    shots: ["s", "another"].map((shot, i) => ({
      id: shot, episodeId: id + (i ? "more" : "ep"), sceneId: "sc", title: shot,
      orderIndex: i, dialogue: text, updatedAt: time,
    })),
  });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (err: Error) => void;
  const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail; });
  return { resolve, reject, promise };
}

const store = useStudioStore.getState;
const current = () => store().workspace!;
const textOf = (ws: ProjectWorkspace) => [ws.shots[0]!.dialogue, ws.assets[0]!.description, ws.episodes[0]!.scriptText];
beforeEach(async () => {
  vi.resetAllMocks();
  client.listProjects.mockResolvedValue([]);
  client.openProject.mockImplementation(async (id: string) => workspace(id));
  await store().openProject("P");
  store().clearToast();
});

function editAll(text: string) {
  store().editShot({ shotId: "s", dialogue: text });
  store().editAsset({ assetId: "a", description: text });
  store().editEpisodeScript("Pep", text);
}

async function failEdits() {
  for (const write of [client.updateShot, client.updateAsset, client.updateEpisode]) {
    write.mockRejectedValueOnce(new Error("busy"));
  }
  editAll("local");
  expect(await flushPendingSaves()).toBe(false);
  expect(store().saveState).toBe("error");
}

function resolveEdits(ws: ProjectWorkspace) {
  client.updateShot.mockResolvedValueOnce(ws.shots[0]);
  client.updateAsset.mockResolvedValueOnce(ws.assets[0]);
  client.updateEpisode.mockResolvedValueOnce(ws.episodes[0]);
}

it("UI-02 clears acknowledged failed dialogue, asset and script before an external refresh and a trim-only edit", async () => {
  await failEdits();
  resolveEdits(workspace("P", "local"));
  expect(await store().retryFailedSaves()).toBe(true);
  store().applyIncomingWorkspace(workspace("P", "external"));
  expect.soft(textOf(current())).toEqual(["external", "external", "external"]);
  const next = workspace("P", "external");
  next.shots[0]!.trimInSec = 0.2;
  next.assets[0]!.name = "new";
  resolveEdits(next);
  store().editShot({ shotId: "s", trimInSec: 0.2 });
  store().editAsset({ assetId: "a", name: "new" });
  expect(await flushPendingSaves()).toBe(true);
  expect.soft(client.updateShot.mock.calls[2]![0]).toEqual({ projectId: "P", shotId: "s", trimInSec: 0.2, expectedFields: { trimInSec: 0 } });
  expect(client.updateAsset.mock.calls[2]![0]).toEqual({ projectId: "P", assetId: "a", name: "new", expectedFields: { name: "actor" } });
});

it("UI-02 preserves all three newer drafts typed during retry and stops carrying acknowledged fields forward", async () => {
  await failEdits();
  const release = deferred<void>();
  const old = workspace("P", "local");
  client.updateShot.mockImplementationOnce(async () => { await release.promise; return old.shots[0]; });
  client.updateAsset.mockImplementationOnce(async () => { await release.promise; return old.assets[0]; });
  client.updateEpisode.mockImplementationOnce(async () => { await release.promise; return old.episodes[0]; });
  const retry = store().retryFailedSaves();
  await vi.waitFor(() => expect(client.updateEpisode).toHaveBeenCalledTimes(2));
  const fresh = workspace("P", "local");
  fresh.episodes[0]!.scriptText = "newer";
  fresh.shots[0]!.trimInSec = 0.5;
  fresh.assets[0]!.name = "newer";
  resolveEdits(fresh);
  store().editShot({ shotId: "s", trimInSec: 0.5 });
  store().editAsset({ assetId: "a", name: "newer" });
  store().editEpisodeScript("Pep", "newer");
  store().applyIncomingWorkspace(workspace("P", "stale"));
  expect(textOf(current())).toEqual(["local", "local", "newer"]);
  expect(current().shots[0]?.trimInSec).toBe(0.5);
  expect(current().assets[0]?.name).toBe("newer");
  release.resolve();
  expect(await retry).toBe(true);
  expect(textOf(current())).toEqual(["local", "local", "newer"]);
  expect.soft(client.updateShot.mock.calls[2]![0]).toEqual({ projectId: "P", shotId: "s", trimInSec: 0.5, expectedFields: { trimInSec: 0 } });
  expect.soft(client.updateAsset.mock.calls[2]![0]).toEqual({ projectId: "P", assetId: "a", name: "newer", expectedFields: { name: "actor" } });
  expect(client.updateEpisode.mock.calls[2]![0]).toEqual({ projectId: "P", episodeId: "Pep", scriptText: "newer", expectedScriptText: "local" });
});

it("UI-02 neither replays a settled failure after editing again nor masks the new script", async () => {
  await failEdits();
  resolveEdits(workspace("P", "replacement"));
  editAll("replacement");
  expect(await store().retryFailedSaves()).toBe(true);
  expect(textOf(current())).toEqual(["replacement", "replacement", "replacement"]);
  for (const write of [client.updateShot, client.updateAsset, client.updateEpisode]) expect(write).toHaveBeenCalledTimes(2);
});

it("UI-02 ignores a refresh older than the latest receipt while accepting fresher external edits", async () => {
  const saved = workspace("P", "saved");
  const external = workspace("P", "external");
  for (const key of ["shots", "episodes", "assets"] as const) {
    saved[key][0]!.updatedAt = "2026-12-20T01:00:00Z";
    external[key][0]!.updatedAt = "2026-12-20T02:00:00Z";
  }
  resolveEdits(saved);
  editAll("saved");
  expect(await flushPendingSaves()).toBe(true);
  store().applyIncomingWorkspace(workspace("P", "stale"));
  expect(textOf(current())).toEqual(["saved", "saved", "saved"]);
  store().applyIncomingWorkspace(external);
  expect(textOf(current())).toEqual(["external", "external", "external"]);
});

it.each(["P", "B"])("UI-03 drops a late lock after going home and opening %s, even if IDs are reused", async (next) => {
  const lock = deferred<unknown>();
  client.toggleAssetLock.mockReturnValueOnce(lock.promise);
  const pending = store().toggleAssetLock("a");
  expect(await store().returnHome()).toBe(true);
  client.openProject.mockResolvedValueOnce(workspace(next, "new session"));
  await store().openProject(next);
  lock.resolve({ ...workspace("P").assets[0], lockedRef: true });
  await pending;
  expect(store()).toMatchObject({ activeEpisodeId: next + "ep", activeShotId: "s", saveState: "saved" });
  expect(current().project.id).toBe(next);
  expect(textOf(current())).toEqual(["new session", "new session", "new session"]);
  expect(current().assets[0]!.lockedRef).toBe(false);
});

it("UI-03 reconciles only the lock with current state and in-flight typing", async () => {
  const lock = deferred<unknown>();
  const saving = deferred<unknown>();
  client.toggleAssetLock.mockReturnValueOnce(lock.promise);
  client.updateAsset.mockReturnValueOnce(saving.promise);
  const pending = store().toggleAssetLock("a");
  const fresh = workspace("P", "external");
  store().applyIncomingWorkspace(fresh);
  store().editAsset({ assetId: "a", description: "typing" });
  await Promise.resolve();
  lock.resolve({ ...workspace("P").assets[0], lockedRef: true });
  await pending;
  expect.soft(textOf(current())).toEqual(["external", "typing", "external"]);
  expect.soft(current().assets[0]!.lockedRef).toBe(true);
  expect.soft(store().saveState).toBe("saving");
  saving.resolve({ ...fresh.assets[0], description: "typing" });
  expect(await flushPendingSaves()).toBe(true);
  expect(current().assets[0]!.lockedRef).toBe(true);
});

it("UI-03 disregards an earlier candidate reply delivered after the final choice", async () => {
  const slow = deferred<unknown>();
  client.selectAssetCandidate.mockReturnValueOnce(slow.promise)
    .mockResolvedValueOnce({ ...current().assets[0], mediaPath: "b.png" });
  const pending = store().selectAssetCandidate("a", "a.png");
  await store().selectAssetCandidate("a", "b.png");
  slow.resolve({ ...workspace("P").assets[0], mediaPath: "a.png" });
  await pending;
  expect(current().assets[0]!.mediaPath).toBe("b.png");
});

it.each([
  ["importAssetImage", () => store().importAssetImage("a"), { ok: true, asset: workspace("P").assets[0], message: "old" }],
  ["selectAssetCandidate", () => store().selectAssetCandidate("a", "a.png"), workspace("P").assets[0]],
  ["moveShot", () => store().moveShot("s", "down"), workspace("P")],
  ["deleteShot", () => store().deleteShot("s"), workspace("P")],
  ["createShot", () => store().createShot("sc"), { id: "old" }],
  ["importProjectBgm", () => store().importProjectBgm(), { ok: true, workspace: workspace("P"), message: "old" }],
  ["clearProjectBgm", () => store().clearProjectBgm(), workspace("P")],
  ["updateProjectSettings", () => store().updateProjectSettings({ name: "name" }), workspace("P")],
] as const)("UI-03 drops %s response after switching projects", async (method, start, reply) => {
  const delayed = deferred<unknown>();
  client[method].mockReturnValueOnce(delayed.promise);
  const pending = start();
  await vi.waitFor(() => expect(client[method]).toHaveBeenCalled());
  await store().returnHome();
  await store().openProject("B");
  delayed.resolve(reply);
  await pending;
  expect(current().project.id).toBe("B");
  expect(store()).toMatchObject({ activeEpisodeId: "Bep", activeShotId: "s", saveState: "saved", toast: null });
  expect(useEditHistoryStore.getState().undoStack).toHaveLength(0);
  expect(client.openProject).toHaveBeenCalledTimes(2);
});

it("UI-03 keeps a later episode selection and the new edit while applying a structural change", async () => {
  const move = deferred<unknown>();
  const save = deferred<unknown>();
  client.moveShot.mockReturnValueOnce(move.promise);
  client.updateShot.mockReturnValueOnce(save.promise);
  const pending = store().moveShot("s", "down");
  await vi.waitFor(() => expect(client.moveShot).toHaveBeenCalled());
  await store().selectEpisode("Pmore");
  store().editShot({ shotId: "another", dialogue: "still typing" });
  const updated = workspace("P");
  updated.shots[0]!.orderIndex = 2;
  client.openProject.mockResolvedValueOnce(updated);
  move.resolve(updated);
  await pending;
  expect.soft(store()).toMatchObject({ activeEpisodeId: "Pmore", activeShotId: "another", saveState: "saving" });
  expect.soft(current().shots[0]!.orderIndex).toBe(2);
  expect.soft(current().shots[1]!.dialogue).toBe("still typing");
  save.resolve({ ...updated.shots[1], dialogue: "still typing" });
  expect(await flushPendingSaves()).toBe(true);
  expect(store().saveState).toBe("saved");
});

it("UI-03 detaches late failures from the reopened project queue even with identical IDs", async () => {
  const old = deferred<unknown>();
  client.updateShot.mockReturnValueOnce(old.promise);
  store().editShot({ shotId: "s", dialogue: "prior session" });
  await vi.waitFor(() => expect(client.updateShot).toHaveBeenCalledOnce());
  await store().openProject("P");
  client.updateShot.mockResolvedValueOnce(workspace("P", "reopened").shots[0]);
  store().editShot({ shotId: "s", dialogue: "reopened" });
  await vi.waitFor(() => expect(client.updateShot).toHaveBeenCalledTimes(2));
  old.reject(new Error("late failure"));
  expect(await flushPendingSaves()).toBe(true);
  expect(current().shots[0]?.dialogue).toBe("reopened");
  expect(store()).toMatchObject({ saveState: "saved", saveError: null });
});

it("UI-03 keeps a failed draft and its error badge when an asset operation completes", async () => {
  const done = deferred<unknown>();
  client.selectAssetCandidate.mockReturnValueOnce(done.promise);
  const pending = store().selectAssetCandidate("a", "b.png");
  await failEdits();
  done.resolve({ ...workspace("P").assets[0], mediaPath: "b.png", lockedRef: true });
  await pending;
  expect.soft(store().saveState).toBe("error");
  expect.soft(textOf(current())).toEqual(["local", "local", "local"]);
  expect.soft(current().assets[0]!.mediaPath).toBe("b.png");
  resolveEdits(current());
  expect(await store().retryFailedSaves()).toBe(true);
});

it("UI-03 ignores an earlier failed discard after reopening the same project", async () => {
  await failEdits();
  const old = deferred<unknown>();
  client.openProject.mockReturnValueOnce(old.promise);
  const pending = store().discardFailedSaves();
  await store().openProject("P");
  old.reject(new Error("old read"));
  await pending;
  expect(store()).toMatchObject({ saveState: "saved", saveError: null });
});

it("a stale archive import cannot replace a subsequently opened project", async () => {
  const delayed = deferred<unknown>();
  client.importProjectArchive.mockReturnValueOnce(delayed.promise);
  const pending = store().importArchive();
  await store().openProject("B");
  delayed.resolve({ ok: true, project: workspace("imported"), message: "stale" });
  expect(await pending).toMatchObject({ ok: false, canceled: true });
  expect(current().project.id).toBe("B");
  expect(await store().selectEpisode("Pep")).toBe(false);
  expect(store().activeEpisodeId).toBe("Bep");
});

it("a stale component response cannot overwrite an identical project after reopen", async () => {
  const { captureWorkspaceReply } = await import("./studio-session");
  const reply = captureWorkspaceReply();
  await store().openProject("P");
  expect(reply.apply(workspace("P", "late"))).toBe(false);
  expect(reply.update(() => workspace("P", "late"))).toBe(false);
  expect(textOf(current())).toEqual(["original", "original", "original"]);
});

it("retains the first field basis and local draft across a conflicting MCP refresh and retry", async () => {
  client.updateShot.mockRejectedValue(new Error("其他操作已更改字段 dialogue"));
  store().editShot({ shotId: "s", dialogue: "local" });
  expect(await flushPendingSaves()).toBe(false);
  store().applyIncomingWorkspace(workspace("P", "MCP"));
  expect(await store().retryFailedSaves()).toBe(false);
  expect(client.updateShot.mock.calls[1]?.[0]).toMatchObject({
    dialogue: "local", expectedFields: { dialogue: "original" },
  });
  expect(current().shots[0]?.dialogue).toBe("local");
  expect(store().saveState).toBe("error");
  client.openProject.mockResolvedValueOnce(workspace("P", "MCP"));
  await store().discardFailedSaves();
  expect(current().shots[0]?.dialogue).toBe("MCP");
});
