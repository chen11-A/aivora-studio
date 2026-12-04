import { describe, expect, it } from "vitest";
import { IPC_EVENT_SPEC, IPC_INVOKE_SPEC } from "../../shared/ipc-bridge-spec";
import type {
  Asset,
  Episode,
  ProjectWorkspace,
  Shot,
} from "../../shared/types/domain";
import { createBrowserPreviewApi } from "../lib/browser-preview-api";
import { createPersistenceQueue } from "../lib/persistence-queue";
import {
  createEntitySyncController,
  type EntitySyncStoreSlice,
} from "./studio-entity-sync";

function makeFixtureWorkspace(): ProjectWorkspace {
  const now = "2026-01-01T00:00:00.000Z";
  return {
    dirPath: "/tmp/prj_sync",
    project: {
      id: "prj_sync",
      name: "状态同步回归",
      aspectRatio: "16:9",
      stylePreset: "电影",
      coverAssetPath: null,
      subtitleStyle: "white",
      loudnessNormalize: true,
      bgmAssetId: null,
      bgmVolumeDb: -14,
      createdAt: now,
      updatedAt: now,
    },
    episodes: [
      {
        id: "ep_1",
        projectId: "prj_sync",
        orderIndex: 0,
        title: "第1集",
        scriptText: "原始剧本",
        sourceAnchors: [],
        updatedAt: now,
      },
    ],
    assets: [
      {
        id: "ast_1",
        projectId: "prj_sync",
        kind: "character",
        name: "林晚",
        description: "主角",
        mediaPath: null,
        mediaSha256: null,
        candidatePaths: [],
        lockedRef: false,
        voiceId: "nova",
        updatedAt: now,
      },
    ],
    scenes: [
      {
        id: "sc_1",
        episodeId: "ep_1",
        orderIndex: 0,
        title: "第一场",
        locationAssetId: null,
        summary: "",
        paragraphStart: 0,
        paragraphEnd: 0,
      },
    ],
    shots: [
      {
        id: "sh_1",
        sceneId: "sc_1",
        episodeId: "ep_1",
        orderIndex: 0,
        title: "镜 01",
        scale: "中景",
        cameraMove: "固定",
        durationSec: 3,
        trimInSec: 1,
        trimOutSec: 4,
        visualPrompt: "初始画面",
        negativePrompt: "",
        dialogue: "",
        speaker: "",
        speakerAssetId: null,
        speakerStatus: "none",
        subtitle: "",
        sourceSpan: null,
        keyBeat: false,
        keyBeatReason: "",
        videoPlanMode: "paid_video",
        characterAssetIds: [],
        selectedImageTakeId: null,
        selectedVideoTakeId: null,
        selectedSpeechTakeId: null,
        updatedAt: now,
      },
    ],
    takes: [],
    jobs: [],
    deliveryRecords: [],
    signedOffEpisodeDigests: {},
  };
}

describe("Phase 1 Renderer Persistence Queue & Entity Sync (BUG-A + BUG-C)", () => {
  it("BUG-A + Write Coalescing: coalesces 25 rapid edits into <= 2 IPC writes and recovers via retryFailed / clearErrors", async () => {
    const queue = createPersistenceQueue();
    const executedValues: number[] = [];
    let unblockFirst!: () => void;
    const firstGate = new Promise<void>((r) => {
      unblockFirst = r;
    });

    const promises: Array<Promise<number>> = [];
    for (let i = 1; i <= 25; i += 1) {
      const val = i;
      promises.push(
        queue.enqueueLatest("shot:sh_1", async () => {
          if (val === 1) await firstGate;
          executedValues.push(val);
          return val;
        }),
      );
    }

    unblockFirst();
    const results = await Promise.all(promises);
    expect(executedValues).toEqual([1, 25]);
    expect(results[0]).toBe(1);
    expect(results.slice(1).every((r) => r === 25)).toBe(true);
    expect(await queue.flushAll()).toEqual({ ok: true });

    // Transient error -> retryFailed recovers cleanly without permanent deadlock
    let shouldFail = true;
    await expect(
      queue.enqueueLatest("shot:sh_err", async () => {
        if (shouldFail) throw new Error("临时磁盘忙");
        return "ok";
      }),
    ).rejects.toThrow("临时磁盘忙");
    expect((await queue.flushAll()).ok).toBe(false);

    shouldFail = false;
    expect(await queue.retryFailed()).toEqual({ ok: true });
    expect(await queue.flushAll()).toEqual({ ok: true });

    // Unrecoverable error -> clearErrors on discard unblocks navigation
    await expect(
      queue.enqueue("shot:sh_discard", async () => {
        throw new Error("只读目录");
      }),
    ).rejects.toThrow("只读目录");
    expect((await queue.flushAll()).ok).toBe(false);
    queue.clearErrors();
    expect(await queue.flushAll()).toEqual({ ok: true });
  });

  it("BUG-C: merges rapid multi-field shot patches and syncs server-normalized trimOutSec & speakerStatus back to store", async () => {
    const queue = createPersistenceQueue();
    let state: EntitySyncStoreSlice = {
      workspace: makeFixtureWorkspace(),
      saveState: "saved",
      saveError: null,
    };

    let serverShot: Shot = structuredClone(state.workspace!.shots[0]!);
    let updateShotCalls = 0;

    const sync = createEntitySyncController({
      queue,
      client: {
        updateEpisode: async (input): Promise<Episode> => ({
          ...state.workspace!.episodes[0]!,
          scriptText: input.scriptText ?? "",
        }),
        updateAsset: async (input): Promise<Asset> => ({
          ...state.workspace!.assets[0]!,
          name: input.name ?? state.workspace!.assets[0]!.name,
        }),
        updateShot: async (input): Promise<Shot> => {
          updateShotCalls += 1;
          await new Promise((r) => setTimeout(r, 15));
          const trimOutReset =
            input.durationSec !== undefined && input.trimOutSec === undefined
              ? 0
              : (input.trimOutSec ?? serverShot.trimOutSec);
          const nextDialogue = input.dialogue ?? serverShot.dialogue;
          const nextSpeaker = input.speaker ?? serverShot.speaker;
          const speakerStatus: Shot["speakerStatus"] =
            nextDialogue.trim() && nextSpeaker.trim()
              ? "confirmed"
              : nextDialogue.trim()
                ? "unconfirmed"
                : "none";
          serverShot = {
            ...serverShot,
            ...input,
            trimOutSec: trimOutReset,
            speakerStatus,
          };
          return serverShot;
        },
      },
      getState: () => state,
      setState: (partial) => {
        const next = typeof partial === "function" ? partial(state) : partial;
        state = { ...state, ...next };
      },
    });

    sync.editShot({ shotId: "sh_1", durationSec: 6 });
    sync.editShot({ shotId: "sh_1", dialogue: "门外是谁？" });
    sync.editShot({ shotId: "sh_1", speaker: "林晚" });

    expect(await queue.flushAll()).toEqual({ ok: true });
    expect(updateShotCalls).toBeLessThanOrEqual(2);

    const synced = state.workspace!.shots[0]!;
    expect(synced.durationSec).toBe(6);
    expect(synced.dialogue).toBe("门外是谁？");
    expect(synced.speaker).toBe("林晚");
    // Server-normalized fields MUST be reflected in renderer state!
    expect(synced.trimOutSec).toBe(0);
    expect(synced.speakerStatus).toBe("confirmed");
    expect(state.saveState).toBe("saved");
  });

  it("Phase 2 Browser-Preview Parity: createBrowserPreviewApi implements 100% of IPC_INVOKE_SPEC and IPC_EVENT_SPEC methods", async () => {
    const previewApi = createBrowserPreviewApi();
    for (const method of Object.keys(IPC_INVOKE_SPEC) as Array<keyof typeof IPC_INVOKE_SPEC>) {
      expect(typeof previewApi[method]).toBe("function");
    }
    for (const method of Object.keys(IPC_EVENT_SPEC) as Array<keyof typeof IPC_EVENT_SPEC>) {
      expect(typeof previewApi[method]).toBe("function");
    }
    const demo = await previewApi.openDemoProject();
    expect(demo.shots.length).toBeGreaterThanOrEqual(3);
  });
});
