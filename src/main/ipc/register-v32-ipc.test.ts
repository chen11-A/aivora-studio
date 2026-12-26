import { previewTimelineSnapshotKey } from "../../shared/preview-timeline";
import { resolvePreviewVisualTake } from "../../shared/media-selection";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { IPC_INVOKE_SPEC } from "../../shared/ipc-bridge-spec";
import { IPC_CHANNELS } from "../../shared/ipc-contract";
import { OAuthManager } from "../auth/auth-manager";
import { BatchJobScheduler } from "../jobs/batch-scheduler";
import { GenerationJobQueue } from "../jobs/job-queue";
import { ExportWriteGuard } from "../media/export-guard";
import { DirectorService } from "../skills/director-service";
import { GlobalConfigStore } from "../storage/global-store";
import { ProjectStore } from "../storage/project-store";
import { registerIpcHandlers } from "./register-ipc";

const registrations = vi.hoisted(() => new Map<string, number>());
const handlers = vi.hoisted(() => new Map<string, (event: object, ...args: unknown[]) => unknown>());
vi.mock("electron", () => ({
  app: {
    once: vi.fn(),
    on: vi.fn(),
    getPath: vi.fn(() => tmpdir()),
  },
  ipcMain: {
    handle: (name: string, fn: (event: object, ...args: unknown[]) => unknown) => {
      registrations.set(name, (registrations.get(name) ?? 0) + 1);
      handlers.set(name, fn);
    },
    removeHandler: (name: string) => handlers.delete(name),
  },
  dialog: { showOpenDialog: vi.fn(), showSaveDialog: vi.fn() },
  shell: { showItemInFolder: vi.fn(), openExternal: vi.fn() },
}));

const cleanups: Array<() => void> = [];
afterEach(() => {
  handlers.clear();
  registrations.clear();
  while (cleanups.length) cleanups.pop()!();
});

function createHarness() {
  const root = mkdtempSync(path.join(tmpdir(), "aivora-v32-ipc-"));
  const projects = new ProjectStore(path.join(root, "ws"));
  const globalConfig = new GlobalConfigStore(path.join(root, "config"), {
    isAvailable: () => true,
    encryptToBase64: (plain: string) => Buffer.from(plain).toString("base64"),
    decryptFromBase64: (encoded: string) => Buffer.from(encoded, "base64").toString(),
  });
  const oauth = new OAuthManager(globalConfig, async () => undefined);
  const jobQueue = new GenerationJobQueue(projects, globalConfig, oauth);
  const director = new DirectorService(projects, globalConfig, oauth);
  const batchScheduler = new BatchJobScheduler(projects, jobQueue);
  const exportGuard = new ExportWriteGuard();
  cleanups.push(() => {
    projects.closeAll();
    globalConfig.close();
    rmSync(root, { recursive: true, force: true });
  });

  const fakeFrame = {};
  const fakeWebContents = { mainFrame: fakeFrame };
  const fakeWindow = { webContents: fakeWebContents } as unknown as Electron.BrowserWindow;
  const fakeEvent = { sender: fakeWebContents, senderFrame: fakeFrame };

  registerIpcHandlers({
    getWindow: () => fakeWindow,
    projects,
    globalConfig,
    oauth,
    director,
    jobQueue,
    batchScheduler,
    exportGuard,
    appVersion: "3.2.0",
  });

  return { root, projects, event: fakeEvent };
}

describe("v3.2 unified IPC contract & round-trip wiring", () => {
  it("registers an ipcMain handler for every channel in IPC_INVOKE_SPEC", () => {
    createHarness();
    const missing = Object.entries(IPC_INVOKE_SPEC).filter(([, channel]) => !handlers.has(channel));
    expect(missing).toEqual([]);
    expect([...registrations].filter(([, count]) => count > 1)).toEqual([]);
    expect(IPC_INVOKE_SPEC.importShotTake).toBe(IPC_CHANNELS.IMPORT_SHOT_TAKE);
    expect(IPC_INVOKE_SPEC.importAssetImage).toBe(IPC_CHANNELS.IMPORT_ASSET_IMAGE);
  });

  it("protects added actions with the same frame check and refuses absent approval or target", async () => {
    const { projects, event } = createHarness();
    const ws = projects.createProject({ name: "核对 IPC", aspectRatio: "9:16" });
    const projectId = ws.project.id;
    for (const channel of [
      IPC_INVOKE_SPEC.prepareSceneSpatialWorld, IPC_INVOKE_SPEC.generateSceneSpatialWorld,
      IPC_INVOKE_SPEC.splitLongTakeMultiCut, IPC_INVOKE_SPEC.assignSharedTakeSegments,
      IPC_INVOKE_SPEC.rejectSeamCandidate, IPC_INVOKE_SPEC.importShotTake,
    ]) {
      expect(() => handlers.get(channel)!({ ...event, senderFrame: {} }, {})).toThrow("未授权");
    }
    for (const key of ["splitLongTakeMultiCut", "assignSharedTakeSegments"] as const) {
      await expect(handlers.get(IPC_INVOKE_SPEC[key])!(event, { projectId })).rejects.toThrow();
    }
    const request = { projectId, assetId: "missing", mode: "mesh" };
    expect(await handlers.get(IPC_INVOKE_SPEC.prepareSceneSpatialWorld)!(event, request)).toMatchObject({ ok: false });
    expect(await handlers.get(IPC_INVOKE_SPEC.generateSceneSpatialWorld)!(event, request)).toMatchObject({
      ok: false, message: expect.stringContaining("未确认"),
    });
    expect(await handlers.get(IPC_INVOKE_SPEC.rejectSeamCandidate)!(event, {
      projectId, episodeId: ws.episodes[0]!.id, nextShotId: ws.shots[0]!.id, candidateId: "missing",
    })).toMatchObject({ ok: false });
    expect(projects.openProject(projectId).takes).toEqual(ws.takes);
  });

  it("wires FinOps sandbox, budget hardFreeze, Jianying roundtrip, overseas QC, export options, and shot feedback end-to-end", async () => {
    const { root, projects, event } = createHarness();
    const { project, episodes, shots } = projects.createProject({ name: "v32 集成验收", aspectRatio: "9:16" });
    const epId = episodes[0]!.id;
    const shotId = shots[0]!.id;

    // 1. FinOps sandbox + hardFreeze toggle
    const sandbox = await handlers.get(IPC_CHANNELS.ESTIMATE_EPISODE_FINOPS_SANDBOX)!(event, {
      projectId: project.id,
      episodeId: epId,
    }) as { totalShots: number; hardFreeze: boolean };
    expect(sandbox.totalShots).toBeGreaterThanOrEqual(1);
    expect(sandbox.hardFreeze).toBe(false);

    const frozen = await handlers.get(IPC_CHANNELS.BUDGET_SET_CAP)!(event, {
      projectId: project.id,
      maxBudgetCents: 0,
      hardFreeze: true,
    }) as { hardFreeze: boolean; maxBudgetCents: number };
    expect(frozen.hardFreeze).toBe(true);
    expect(frozen.maxBudgetCents).toBe(0);

    // 2. Project export options save & read
    const initialOpts = await handlers.get(IPC_CHANNELS.GET_PROJECT_EXPORT_OPTIONS)!(event, {
      projectId: project.id,
    }) as { revision: number; options: { aigcLabeling: boolean } };
    expect(initialOpts.revision).toBe(0);
    const savedOpts = await handlers.get(IPC_CHANNELS.SAVE_PROJECT_EXPORT_OPTIONS)!(event, {
      projectId: project.id,
      options: { aigcLabeling: true, aigcLabelText: "AI生成内容", autoRoomTone: true, encoderPreference: "auto" },
    }) as { revision: number; options: { aigcLabeling: boolean } };
    expect(savedOpts.revision).toBe(1);
    expect(savedOpts.options.aigcLabeling).toBe(true);

    // 3. Overseas QC + Shot feedback + Director/Budget review lists
    const qc = await handlers.get(IPC_CHANNELS.RUN_EPISODE_OVERSEAS_QC)!(event, {
      projectId: project.id,
      episodeId: epId,
    }) as { ok: boolean; failCount: number; items: unknown[] };
    expect(qc.ok).toBe(false);
    expect(qc.failCount).toBeGreaterThan(0);
    expect(qc.items.length).toBeGreaterThan(0);

    const fbSaved = await handlers.get(IPC_CHANNELS.SAVE_SHOT_FEEDBACK)!(event, {
      projectId: project.id,
      episodeId: epId,
      shotId,
      note: "台词节奏不错，注意安全区字号",
    }) as { ok: boolean; id: string };
    expect(fbSaved.ok).toBe(true);
    expect(fbSaved.id).toBeTruthy();

    const fbList = await handlers.get(IPC_CHANNELS.LIST_SHOT_FEEDBACK)!(event, {
      projectId: project.id,
      shotId,
    }) as { items: Array<{ note: string }>; aiTurns: unknown[] };
    expect(fbList.items.some((item) => item.note.includes("安全区"))).toBe(true);

    const current = projects.openProject(project.id);
    const anchor = {
      episodeTimeSec: 0.25, sourceTimeSec: 0.5,
      expectedEpisodeDigest: previewTimelineSnapshotKey(current, epId),
      expectedTakeId: resolvePreviewVisualTake(current.shots[0]!, current.takes)?.id ?? null,
    };
    const anchored = { projectId: project.id, episodeId: epId, shotId, anchor, note: "在这里慢一点" };
    await handlers.get(IPC_CHANNELS.SAVE_SHOT_FEEDBACK)!(event, anchored);
    const readBack = await handlers.get(IPC_CHANNELS.LIST_SHOT_FEEDBACK)!(event, { projectId: project.id, shotId });
    expect(readBack).toMatchObject({ items: expect.arrayContaining([
      expect.objectContaining({ note: anchored.note, episodeTimeSec: 0.25, sourceTimeSec: 0.5 }),
    ]) });
    await expect(handlers.get(IPC_CHANNELS.SAVE_SHOT_FEEDBACK)!(event, {
      ...anchored, anchor: { ...anchor, expectedEpisodeDigest: "stale" },
    })).rejects.toThrow(/版本已变化/);

    // 4. Encrypted Jianying >=6.0 draft triggers fallback cleanly without decryption
    const encryptedDraftDir = path.join(root, "jy_v6");
    mkdirSync(encryptedDraftDir, { recursive: true });
    writeFileSync(path.join(encryptedDraftDir, "draft_content.json"), Buffer.from([0x17, 0x00, 0x99, 0xaa, 0x41, 0x42]));
    const jyCheck = await handlers.get(IPC_CHANNELS.INSPECT_JIANYING_DRAFT_DIFF)!(event, {
      projectId: project.id,
      episodeId: epId,
      draftDir: encryptedDraftDir,
    }) as { encryptedDetected: boolean; fallbackSuggested: string | null };
    expect(jyCheck.encryptedDetected).toBe(true);
    expect(jyCheck.fallbackSuggested).toBe("fcpxml_srt");

    const interrupted = await handlers.get(IPC_CHANNELS.LIST_INTERRUPTED_DIRECTOR_SCENES)!(event, {
      projectId: project.id,
      episodeId: epId,
    }) as unknown[];
    expect(interrupted).toEqual([]);

    const unknownLedger = await handlers.get(IPC_CHANNELS.LIST_UNKNOWN_TEXT_LEDGER)!(event, {
      projectId: project.id,
    }) as unknown[];
    expect(unknownLedger).toEqual([]);
  });
});
