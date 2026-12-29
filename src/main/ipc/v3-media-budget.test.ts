import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { V3_IPC_CHANNELS as channels } from "../../shared/types/v3-production";
import { mediaTestConfig } from "./v3-media-test-fixture";
import { ProjectStore } from "../storage/project-store";
import { registerV3IpcHandlers } from "./register-v3-ipc";
import { setProjectBudgetCap, settleBudgetEntry } from "../jobs/budget-ledger";
import type { SqliteDriver } from "../storage/sqlite-driver";

type Result = { ok: boolean; message: string };
const { handlers, afterReserve, mux } = vi.hoisted(() => ({
  handlers: new Map<string, (event: object, input: object) => Promise<Result>>(),
  afterReserve: vi.fn<(db: SqliteDriver, id: string) => void>(),
  mux: vi.fn<(p: { outputVideoAbsPath: string }) => { ok: boolean; durationSec: number }>(),
}));
// The files in this concurrency fixture are text stubs, not encoded images.
vi.mock("../media/masked-edit", async () => {
  const { readFileSync } = await import("node:fs");
  const { createHash } = await import("node:crypto");
  return {
    checkEditOrigin: () => undefined,
    confirmMaskedEdit: async () => ({ deadline: Date.now() + 900_000 }),
    prepareMaskedEdit: (_: unknown, path: string) => {
      const imageBytes = readFileSync(path);
      return { imageBytes, maskBytes: Buffer.from("mask"), sourceHash: createHash("sha256").update(imageBytes).digest("hex"),
        composite: (bytes: Buffer) => bytes };
    },
  };
});
vi.mock("electron", () => ({
  dialog: {}, ipcMain: { removeHandler: vi.fn(), handle: (key: string, fn: Parameters<typeof handlers.set>[1]) => handlers.set(key, fn) },
}));
vi.mock("./register-v3-extra-ipc", () => ({ registerV3ExtraIpcHandlers: vi.fn() }));
vi.mock("../storage/project-write-lock", async (importOriginal) => {
  const locks = await importOriginal<typeof import("../storage/project-write-lock")>();
  return { ...locks, acquireProjectWriteLock: (dir: string) => locks.acquireProjectWriteLock(dir, join(dir, ".test-lock")) };
});
vi.mock("../jobs/budget-ledger", async (importOriginal) => {
  const budget = await importOriginal<typeof import("../jobs/budget-ledger")>();
  return { ...budget, authorizeAndReserveBudget(...args: Parameters<typeof budget.authorizeAndReserveBudget>) {
    const entry = budget.authorizeAndReserveBudget(...args);
    // Inject a mutation between the real SQLite reservation and actual adapter dispatch.
    afterReserve(args[0], entry.id);
    return entry;
  } };
});
vi.mock("../media/motion-filters", () => ({ probeFileDurationSec: async () => 5 }));
vi.mock("../media/voice-stem-prep", () => ({
  extractCleanWavForSts: async ({ outputWavAbsPath }: { outputWavAbsPath: string }) => {
    writeFileSync(outputWavAbsPath, "source"); return { ok: true };
  },
  muxVoiceSwappedAudioLossless: mux,
}));

const actions = [channels.RUN_LIPSYNC_JOB, channels.RUN_STS_VOICE_SWAP, channels.INPAINT_FIRST_FRAME];
let base: string;
let projects: ProjectStore;
let globalConfig: ReturnType<typeof mediaTestConfig> | undefined;
afterEach(() => {
  globalConfig?.close();
  globalConfig = undefined;
  projects.closeAll();
  rmSync(base, { recursive: true, force: true });
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

function setup(channel: string, lipProtocol: "lipsync-worker" | "comfy-worker" = "lipsync-worker") {
  base = mkdtempSync(join(tmpdir(), "budget-v3-"));
  projects = new ProjectStore(base);
  const ws = projects.createProject({ name: "预算隔离", aspectRatio: "16:9" });
  const projectId = ws.project.id, shotId = ws.shots[0]!.id;
  const actor = projects.createAsset({ projectId, kind: "character", name: "林晚", voiceId: "actor-1" });
  projects.updateShot({ projectId, shotId, speaker: actor.name, speakerAssetId: actor.id, speakerStatus: "confirmed", dialogue: "你好", durationSec: 3 });
  for (const kind of ["video", "speech", "image"] as const) {
    const media = "assets/test." + ({ video: "mp4", image: "png", speech: "wav" })[kind];
    writeFileSync(join(ws.dirPath, media), kind);
    projects.withProjectDb(projectId, db => db.run(
      "INSERT INTO takes (id,shot_id,kind,version_number,media_path,media_sha256,prompt_snapshot,provider_info,is_selected,duration_sec,created_at) VALUES (?,?,?,1,?,?,'','test',0,5,?)",
      kind, shotId, kind, media, createHash("sha256").update(kind).digest("hex"), new Date().toISOString(),
    ));
    projects.selectTake({ projectId, shotId, kind, takeId: kind });
  }
  globalConfig = mediaTestConfig(base, lipProtocol);
  vi.stubGlobal("fetch", async () => { throw new Error("network disabled"); });
  mux.mockImplementation(({ outputVideoAbsPath }) => { writeFileSync(outputVideoAbsPath, "fake mux"); return { ok: true, durationSec: 5 }; });
  const send = vi.fn<typeof fetch>(async () => channel === channels.INPAINT_FIRST_FRAME
    ? Response.json({ data: [{ b64_json: "YQ==" }] })
    : new Response("fixture", { headers: { "content-type": channel === channels.RUN_LIPSYNC_JOB ? "video/mp4" : "audio/mpeg" } }));
  registerV3IpcHandlers({ projects, globalConfig, assertAuthorized: () => {}, getWindow: () => null,
    allowedRevealPaths: new Set(), fetcher: send });
  const submit = () => handlers.get(channel)!({}, { projectId, shotId, prompt: "test", maskPngDataUrl: "bWFzaw==" });
  const rows = () => projects.withProjectDb(projectId, db => db.all(
    "SELECT status, reserved_cents, settled_cents, dispatched_to_network, remote_task_id, note FROM budget_ledger",
  ));
  return { projectId, shotId, submit, send, rows, dir: ws.dirPath };
}

it("旧 ComfyUI 口型绑定不预占、不发送", async () => {
  const { submit, send, rows } = setup(channels.RUN_LIPSYNC_JOB, "comfy-worker");
  expect(await submit()).toMatchObject({ ok: false, message: expect.stringContaining("未验证正式口型能力") });
  expect(send).not.toHaveBeenCalled();
  expect(rows()).toHaveLength(0);
});

it.each(["mp4", "wav"])("口型输入 %s 在采用后被替换时，不预占也不派发", async ext => {
  const { submit, send, rows, dir } = setup(channels.RUN_LIPSYNC_JOB);
  writeFileSync(join(dir, "assets/test." + ext), "replaced");
  expect(await submit()).toMatchObject({ ok: false, message: expect.stringContaining("口型输入已变化") });
  expect(send).not.toHaveBeenCalled();
  expect(rows()).toHaveLength(0);
});

it("重绘预占后连接身份已变化，释放预算且不派发", async () => {
  const { submit, send, rows } = setup(channels.INPAINT_FIRST_FRAME);
  const route = globalConfig!.getSnapshot().routing.image!;
  afterReserve.mockImplementationOnce(() => globalConfig!.identity.rotate(route.source, route.sourceId));
  expect((await submit()).ok).toBe(false);
  expect(send).not.toHaveBeenCalled();
  expect(rows()).toMatchObject([{ status: "released", dispatched_to_network: 0 }]);
});

it.each(actions)("%s 预占后改价或冻结均不得派发", async channel => {
  const { projectId, submit, send, rows } = setup(channel);
  afterReserve.mockImplementationOnce((db, id) => db.run(
    "UPDATE budget_ledger SET quoted_cents = quoted_cents + 1, reserved_cents = reserved_cents + 1 WHERE id = ?", id,
  ));
  expect((await submit()).ok).toBe(false);
  afterReserve.mockImplementationOnce(db => setProjectBudgetCap(db, projectId, 0, { hardFreeze: true }));
  expect((await submit()).ok).toBe(false);
  expect(send).not.toHaveBeenCalled();
  expect(rows()).toHaveLength(2);
  for (const row of rows()) expect(row).toMatchObject({ status: "released", dispatched_to_network: 0 });
});

it.each(actions)("%s 遇到已派发待核实条目不得清零或重发", async channel => {
  const { submit, send, rows } = setup(channel);
  afterReserve.mockImplementationOnce((db, id) => settleBudgetEntry(db, id, "unknown", { remoteTaskId: "existing" }));
  expect((await submit()).ok).toBe(false);
  expect(rows()[0]).toMatchObject({ status: "unknown_hold", settled_cents: null, remote_task_id: "existing" });
  expect((await submit()).ok).toBe(false);
  expect(send).not.toHaveBeenCalled();
});

it.each(actions)("%s 收到 200 后下载、合成或解析失败仍保留待核实且同参不重发", async channel => {
  const { submit, send, rows } = setup(channel);
  if (channel === channels.RUN_LIPSYNC_JOB) {
    send.mockResolvedValueOnce(Response.json({ video_url: "out.mp4" })).mockResolvedValueOnce(new Response(null, { status: 404 }));
  } else if (channel === channels.RUN_STS_VOICE_SWAP) {
    mux.mockImplementationOnce(() => { throw new Error("mux failed"); });
  } else send.mockResolvedValueOnce(Response.json({ data: [] }));
  expect((await submit()).ok).toBe(false);
  expect(rows()[0]).toMatchObject({ status: "unknown_hold", dispatched_to_network: 1, settled_cents: null });
  expect((await submit()).ok).toBe(false);
  expect(send.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);
});

it.each(actions)("%s 正常回片只派发一次并按预估暂结", async channel => {
  const { submit, send, rows } = setup(channel);
  expect(await submit()).toMatchObject({ ok: true });
  expect(send).toHaveBeenCalledOnce();
  expect(rows()[0]).toMatchObject({ status: "settled_estimated", dispatched_to_network: 1, settled_cents: null });
});

it("准备首帧失败不记为派发，且不把文件路径写进台账", async () => {
  const { submit, send, rows, dir } = setup(channels.INPAINT_FIRST_FRAME);
  afterReserve.mockImplementationOnce(() => rmSync(join(dir, "assets/test.png")));
  expect((await submit()).ok).toBe(false);
  expect(send).not.toHaveBeenCalled();
  expect(rows()[0]).toMatchObject({ status: "released", dispatched_to_network: 0 });
  expect(JSON.stringify(rows())).not.toContain("test.png");
});

it("保留口型服务返回的查单号，不把异常文本写进台账", async () => {
  const { submit, send, rows } = setup(channels.RUN_LIPSYNC_JOB);
  send.mockResolvedValueOnce(Response.json({ task_id: "lip-42" }));
  expect((await submit()).ok).toBe(false);
  expect(rows()[0]).toMatchObject({ status: "unknown_hold", remote_task_id: "lip-42" });
});

it("服务方错误正文不进入台账和界面", async () => {
  const { submit, send, rows } = setup(channels.RUN_STS_VOICE_SWAP);
  send.mockResolvedValueOnce(new Response("sensitive-provider-body", { status: 408 }));
  const result = await submit();
  expect(result.ok).toBe(false);
  expect(rows()[0]).toMatchObject({ status: "unknown_hold" });
  expect(JSON.stringify([result, rows()])).not.toContain("sensitive-provider-body");
});

it("已核实的结算不被迟到的下载错误覆写", async () => {
  const { submit, send, rows, projectId } = setup(channels.RUN_LIPSYNC_JOB);
  send.mockImplementationOnce(async () => {
    projects.withProjectDb(projectId, db => {
      const row = db.get<{ id: string }>("SELECT id FROM budget_ledger")!;
      settleBudgetEntry(db, row.id, "succeeded", { actualCents: 3 });
    });
    throw new Error("late failure");
  });
  expect((await submit()).ok).toBe(false);
  expect(rows()[0]).toMatchObject({ status: "settled", settled_cents: 3 });
});

it.each(actions)("%s 锁定镜头不预占也不发送", async channel => {
  const { projectId, shotId, submit, send, rows } = setup(channel);
  projects.updateShot({ projectId, shotId, locked: true });
  expect(await submit()).toMatchObject({ ok: false, message: expect.stringContaining("锁定") });
  expect(send).not.toHaveBeenCalled();
  expect(rows()).toHaveLength(0);
});
