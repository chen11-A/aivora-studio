import { describe, expect, it } from "vitest";
import type { Asset, Episode, ProjectWorkspace, Shot } from "../../shared/types/domain";
import { createPersistenceQueue } from "../lib/persistence-queue";
import {
  createEntitySyncController,
  type EntitySyncClient,
  type EntitySyncStoreSlice,
} from "./studio-entity-sync";

function buildMockWorkspace(): ProjectWorkspace {
  const episode: Episode = {
    id: "ep_1",
    projectId: "proj_1",
    orderIndex: 0,
    title: "第 1 集",
    scriptText: "旧剧本内容",
    sourceAnchors: [],
    updatedAt: "2026-12-20T00:00:00.000Z",
  };
  const shot: Shot = {
    id: "sh_1",
    sceneId: "sc_1",
    episodeId: "ep_1",
    orderIndex: 0,
    title: "镜 1",
    scale: "中景",
    cameraMove: "固定",
    durationSec: 4,
    trimInSec: 0,
    trimOutSec: 0,
    visualPrompt: "旧提示词",
    negativePrompt: "",
    dialogue: "旧台词",
    speaker: "林晚",
    speakerAssetId: "as_1",
    speakerStatus: "confirmed",
    subtitle: "旧台词",
    sourceSpan: null,
    keyBeat: false,
    keyBeatReason: "",
    videoPlanMode: "paid_video",
    characterAssetIds: ["as_1"],
    selectedImageTakeId: null,
    selectedVideoTakeId: null,
    selectedSpeechTakeId: null,
    updatedAt: "2026-12-20T00:00:00.000Z",
  };
  const asset: Asset = {
    id: "as_1",
    projectId: "proj_1",
    kind: "character",
    name: "林晚",
    description: "旧角色设定",
    mediaPath: null,
    mediaSha256: null,
    candidatePaths: [],
    lockedRef: false,
    voiceId: null,
    updatedAt: "2026-12-20T00:00:00.000Z",
  };
  return {
    dirPath: "/tmp/mock-proj",
    project: {
      id: "proj_1",
      name: "测试工程",
      aspectRatio: "16:9",
      stylePreset: "电影写实",
      coverAssetPath: null,
      subtitleStyle: "white",
      loudnessNormalize: true,
      bgmAssetId: null,
      bgmVolumeDb: -14,
      createdAt: "2026-12-20T00:00:00.000Z",
      updatedAt: "2026-12-20T00:00:00.000Z",
    },
    episodes: [episode],
    scenes: [
      {
        id: "sc_1",
        episodeId: "ep_1",
        orderIndex: 0,
        title: "渡口",
        locationAssetId: null,
        summary: "",
        paragraphStart: 0,
        paragraphEnd: 0,
      },
    ],
    shots: [shot],
    assets: [asset],
    takes: [],
    jobs: [],
  };
}

describe("M2 optimistic patch overlay & error-preserving persistence state", () => {
  it("preserves in-flight script, shot, and asset user typing when a background refresh snapshot arrives mid-save", async () => {
    const queue = createPersistenceQueue();
    let state: EntitySyncStoreSlice = {
      workspace: buildMockWorkspace(),
      saveState: "idle",
      saveError: null,
    };

    let resolveShotWrite!: () => void;
    let resolveScriptWrite!: () => void;

    const client: EntitySyncClient = {
      updateEpisode: (input) =>
        new Promise<Episode>((resolve) => {
          resolveScriptWrite = () =>
            resolve({
              ...state.workspace!.episodes[0]!,
              scriptText: input.scriptText ?? "",
              updatedAt: "2026-12-20T01:00:00.000Z",
            });
        }),
      updateShot: (input) =>
        new Promise<Shot>((resolve) => {
          resolveShotWrite = () =>
            resolve({
              ...state.workspace!.shots[0]!,
              ...input,
              id: input.shotId,
              updatedAt: "2026-12-20T01:00:00.000Z",
            });
        }),
      updateAsset: async (input) => ({
        ...state.workspace!.assets[0]!,
        ...input,
        id: input.assetId,
      }),
    };

    const sync = createEntitySyncController({
      queue,
      client,
      getState: () => state,
      setState: (partial) => {
        const next = typeof partial === "function" ? partial(state) : partial;
        state = { ...state, ...next };
      },
    });

    // User types new script & edits two different fields on shot sh_1 while IPC write is still in-flight
    sync.editEpisodeScript("ep_1", "正在输入的新剧本第2版");
    sync.editShot({ shotId: "sh_1", dialogue: "刚改了一半的新台词" });
    sync.editShot({ shotId: "sh_1", visualPrompt: "雨夜提灯特写" });

    // Simulate a background batch job poll returning a stale DB snapshot (with old script & old shot fields, plus a new take)
    const stalePollSnapshot: ProjectWorkspace = {
      ...buildMockWorkspace(),
      takes: [
        {
          id: "tk_bg_1",
          shotId: "sh_1",
          kind: "video",
          versionNumber: 1,
          mediaPath: "assets/new.mp4",
          mediaSha256: "abc",
          promptSnapshot: "x",
          providerInfo: "seedance:v1",
          isSelected: false,
          durationSec: 4,
          createdAt: "2026-12-20T00:30:00.000Z",
        },
      ],
    };

    // Yield one microtask so PersistenceQueue starts the queued task callbacks
    await Promise.resolve();

    const merged = sync.overlayIncomingWorkspace(stalePollSnapshot);
    expect(merged.takes).toHaveLength(1);
    expect(merged.episodes[0]!.scriptText).toBe("正在输入的新剧本第2版");
    expect(merged.shots[0]!.dialogue).toBe("刚改了一半的新台词");
    expect(merged.shots[0]!.visualPrompt).toBe("雨夜提灯特写");

    // Complete in-flight writes and flush coalesced follow-ups
    resolveScriptWrite();
    resolveShotWrite();
    await new Promise((r) => setTimeout(r, 10));
    resolveShotWrite();
    const flushed = await queue.flushAll();
    expect(flushed.ok).toBe(true);
    expect(state.saveState).toBe("saved");
  });

  it("never masks an unrecovered save error on key A when key B finishes saving, and preserves failed field patches for retry", async () => {
    const queue = createPersistenceQueue();
    let state: EntitySyncStoreSlice = {
      workspace: buildMockWorkspace(),
      saveState: "idle",
      saveError: null,
    };

    let failShotOnce = true;
    const sentShotPayloads: Array<Record<string, unknown>> = [];

    const client: EntitySyncClient = {
      updateEpisode: async (input) => ({
        ...state.workspace!.episodes[0]!,
        scriptText: input.scriptText ?? "",
      }),
      updateShot: async (input) => {
        sentShotPayloads.push({ ...input });
        if (failShotOnce) {
          failShotOnce = false;
          throw new Error("SQLITE_BUSY: 模拟瞬时锁冲突");
        }
        return {
          ...state.workspace!.shots[0]!,
          ...input,
          id: input.shotId,
        };
      },
      updateAsset: async (input) => ({
        ...state.workspace!.assets[0]!,
        ...input,
        id: input.assetId,
      }),
    };

    const sync = createEntitySyncController({
      queue,
      client,
      getState: () => state,
      setState: (partial) => {
        const next = typeof partial === "function" ? partial(state) : partial;
        state = { ...state, ...next };
      },
    });

    // Key A (shot:sh_1) fails
    sync.editShot({ shotId: "sh_1", dialogue: "不能丢的台词" });
    await new Promise((r) => setTimeout(r, 15));
    expect(state.saveState).toBe("error");
    expect(queue.hasErrors()).toBe(true);

    // Key B (episode:ep_1) succeeds -> MUST NOT overwrite saveState back to "saved" while sh_1 still has an error!
    sync.editEpisodeScript("ep_1", "另一处剧本保存成功");
    await new Promise((r) => setTimeout(r, 15));
    expect(state.saveState).toBe("error");

    // Subsequent edit on another field of sh_1 merges with the unpersisted `dialogue` patch so both get written!
    sync.editShot({ shotId: "sh_1", durationSec: 6 });
    const flushed = await queue.flushAll();
    expect(flushed.ok).toBe(true);
    expect(state.saveState).toBe("saved");
    const lastSent = sentShotPayloads[sentShotPayloads.length - 1]!;
    expect(lastSent.dialogue).toBe("不能丢的台词");
    expect(lastSent.durationSec).toBe(6);
  });
});
