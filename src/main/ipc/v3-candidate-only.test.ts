import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { V3_IPC_CHANNELS as channels } from "../../shared/types/v3-production";
import type { ProjectWorkspace } from "../../shared/types/domain";
import type { GlobalConfigStore } from "../storage/global-store";
import { ProjectStore } from "../storage/project-store";
import { registerV3IpcHandlers } from "./register-v3-ipc";

type Result = { ok: boolean; message: string; takeId: string; workspace: ProjectWorkspace };
const { handlers, wait } = vi.hoisted(() => ({
  handlers: new Map<string, (event: object, input: object) => Promise<Result>>(),
  wait: vi.fn<(name: string) => Promise<void>>(),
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
vi.mock("../providers/dialogue-media-adapters", () => ({
  runLipSyncRequest: async (_: object, send: typeof fetch) => { await send("https://mock.invalid", { method: "POST" }); await wait("lip"); return { videoBytes: Buffer.from("lip") }; },
  runStsVoiceSwapRequest: async (input: object, send: typeof fetch) => {
    await send("https://mock.invalid", { method: "POST" });
    expect(input).toMatchObject({ voiceId: "actor-1", modelId: "test" });
    await wait("sts"); return { audioBytes: Buffer.from("voice"), ext: "wav" }; },
  runMaskedImageInpaintRequest: async (_: object, send: typeof fetch) => { await send("https://mock.invalid", { method: "POST" }); await wait("paint"); return { imageBytes: Buffer.from("paint"), ext: "png" }; },
}));
vi.mock("../media/motion-filters", () => ({ probeFileDurationSec: async () => 5 }));
vi.mock("../media/voice-stem-prep", () => ({
  extractCleanWavForSts: async ({ outputWavAbsPath }: { outputWavAbsPath: string }) => {
    writeFileSync(outputWavAbsPath, "wav");
    return { ok: true };
  },
  muxVoiceSwappedAudioLossless: async ({ outputVideoAbsPath }: { outputVideoAbsPath: string }) => {
    writeFileSync(outputVideoAbsPath, "sts");
    return { ok: true, durationSec: 5 };
  },
}));
async function render(name: string, outputAbsPath: string) {
  await wait(name);
  writeFileSync(outputAbsPath, name);
  return { ok: true, totalDurationSec: 5, message: name };
}
vi.mock("../media/shot-color-match", () => ({
  matchShotMediaColorToReference: ({ outputAbsPath }: { outputAbsPath: string }) => render("color", outputAbsPath),
}));
vi.mock("../media/segment-retake", () => ({
  spliceVideoSegmentRetake: ({ outputAbsPath }: { outputAbsPath: string }) => render("retake", outputAbsPath),
}));

const route = (sourceId: string) => ({ source: "provider", sourceId, modelId: "test" });
const globalConfig = {
  getSnapshot: () => ({ providers: [{id: "openai-image", protocol: "openai-image", baseUrl: "https://mock.invalid"}],
    routing: { lipsync: route("lipsync-worker"), sts: route("sts-elevenlabs"), image: route("openai-image") } }),
  getProviderCredentials: (protocol: string) => ({
    view: { protocol, models: ["test"], name: "fixture", enabled: true, baseUrl: "https://mock.invalid" }, apiKey: "dummy",
  }),
} as unknown as GlobalConfigStore;

let base: string;
let projects: ProjectStore;
afterEach(() => {
  projects.closeAll();
  rmSync(base, { recursive: true, force: true });
});

function setup() {
  base = mkdtempSync(join(tmpdir(), "v3-candidate-"));
  projects = new ProjectStore(base);
  const ws = projects.createProject({ name: "候选回片", aspectRatio: "16:9" });
  const projectId = ws.project.id;
  const create = () => projects.createShot({ projectId, episodeId: ws.episodes[0]!.id, sceneId: ws.scenes[0]!.id }).id;
  const shotId = create(), referenceShotId = create();
  const actor = projects.createAsset({ projectId, kind: "character", name: "林晚", voiceId: "actor-1" });
  projects.updateShot({ projectId, shotId, dialogue: "你好", durationSec: 3, speaker: actor.name, speakerAssetId: actor.id, speakerStatus: "confirmed" });
  function seed(id: string, kind: "video" | "image" | "speech", version: number, target = shotId) {
    const media = "assets/" + id + ({ video: ".mp4", image: ".png", speech: ".wav" })[kind];
    writeFileSync(join(ws.dirPath, media), id);
    projects.withProjectDb(projectId, db => db.run(
      `INSERT INTO takes (id,shot_id,kind,version_number,media_path,prompt_snapshot,provider_info,is_selected,duration_sec,created_at)
       VALUES (?,?,?,?,?,'','fixture',0,5,?)`, id, target, kind, version, media, new Date().toISOString(),
    ));
    if (version === 1) projects.selectTake({ projectId, shotId: target, kind, takeId: id });
    return media;
  }
  const media = seed("original", "video", 1);
  seed("still", "image", 1);
  seed("voice", "speech", 1);
  seed("reference", "image", 1, referenceShotId);
  seed("manual", "video", 2);
  seed("manual-still", "image", 2);
  registerV3IpcHandlers({ projects, globalConfig, assertAuthorized: () => {}, getWindow: () => null,
    allowedRevealPaths: new Set(), fetcher: async () => new Response() });
  const replacementFilePath = join(ws.dirPath, "assets", "patch.mp4");
  writeFileSync(replacementFilePath, "patch-external");
  return { projectId, shotId, referenceShotId, replacementFilePath, baseFilePath: join(ws.dirPath, media) };
}

it.each([false, true])("five reverse-order returns preserve selections, manual switch = %s", async change => {
  const input = { ...setup(), inSec: 0, outSec: 1, prompt: "重绘", maskPngDataUrl: "bWFzaw==" };
  const { projectId, shotId, referenceShotId } = input;
  const releases = new Map<string, () => void>();
  wait.mockImplementation(name => new Promise<void>(resolve => releases.set(name, resolve)));
  const tasks = [
    ["lip", channels.RUN_LIPSYNC_JOB], ["sts", channels.RUN_STS_VOICE_SWAP],
    ["color", channels.APPLY_COLOR_MATCH], ["retake", channels.RETAKE_VIDEO_SEGMENT],
    ["paint", channels.INPAINT_FIRST_FRAME],
  ].map(([name, channel]) => ({ name: name!, pending: handlers.get(channel!)!({}, input) }));
  await vi.waitFor(() => expect(releases.size).toBe(5));
  if (change) {
    projects.selectTake({ projectId, shotId, kind: "video", takeId: "manual" });
    projects.selectTake({ projectId, shotId, kind: "image", takeId: "manual-still" });
    projects.updateShot({
      projectId, shotId, nativeAudioEnabled: false, trimInSec: 0.25, trimOutSec: 2.75,
      endFrameMediaPath: "assets/manual-still.png",
    });
  }
  const read = () => projects.openProject(projectId);
  const selected = (ws: ProjectWorkspace) => ({
    ids: ws.shots.map(s => [s.id, s.selectedVideoTakeId, s.selectedImageTakeId, s.selectedSpeechTakeId]),
    cuts: ws.shots.map(s => [s.trimInSec, s.trimOutSec, s.durationSec, s.endFrameMediaPath,
      s.nativeAudioEnabled, s.preservedNativeAudio, s.speechOffsetSec, s.speechTrimEndSec]),
    flags: ws.takes.filter(t => t.isSelected).map(t => t.id).sort(),
  });
  const before = selected(read());
  const returned: string[] = [];
  for (const { name, pending } of tasks.reverse()) {
    releases.get(name)!();
    const result = await pending;
    expect(result.ok, result.message).toBe(true);
    returned.push(result.takeId);
    expect.soft(selected(result.workspace), name).toEqual(before);
    expect.soft(result.message, name).toContain("候选");
    const take = result.workspace.takes.find(t => t.id === result.takeId)!;
    expect.soft(take, name).toMatchObject({ shotId, kind: name === "paint" ? "image" : "video", isSelected: false });
    expect(existsSync(join(result.workspace.dirPath, take.mediaPath))).toBe(true);
  }
  projects.closeAll();
  projects = new ProjectStore(base);
  const reopened = read();
  expect(selected(reopened)).toEqual(before);
  const candidates = reopened.takes.filter(t => returned.includes(t.id));
  expect(candidates).toHaveLength(5);
  expect(new Set(candidates.map(t => t.kind + t.versionNumber)).size).toBe(5);
  expect(reopened.shots.find(s => s.id === referenceShotId)!.selectedImageTakeId).toBe("reference");
  for (const take of candidates) {
    const adopted = projects.selectTake({ projectId, shotId, takeId: take.id, kind: take.kind });
    expect(adopted.takes.filter(t => t.shotId === shotId && t.kind === take.kind && t.isSelected).map(t => t.id)).toEqual([take.id]);
  }
});

it("keeps still-image color matching optional and respects rejection on explicit adoption", async () => {
  const { projectId, shotId: referenceShotId, referenceShotId: shotId } = setup();
  wait.mockResolvedValue(undefined);
  const result = await handlers.get(channels.APPLY_COLOR_MATCH)!({}, { projectId, shotId, referenceShotId });
  expect(result.ok).toBe(true);
  expect(result.workspace.takes.find(t => t.id === result.takeId)).toMatchObject({ kind: "image", isSelected: false });
  projects.withProjectDb(projectId, db => db.run("UPDATE takes SET rejected = 1 WHERE id = ?", result.takeId));
  expect(() => projects.selectTake({ projectId, shotId, kind: "image", takeId: result.takeId })).toThrow("拒绝");
  expect(projects.openProject(projectId).shots.find(s => s.id === shotId)!.selectedImageTakeId).toBe("reference");
});

it("blocks a replaced source before paid STS dispatch", async () => {
  const input = setup();
  wait.mockReset();
  const pending = handlers.get(channels.RUN_STS_VOICE_SWAP)!({}, input);
  writeFileSync(input.baseFilePath, "changed after extraction");
  const result = await pending;
  expect(result.ok).toBe(false);
  expect(result.message).toMatch(/变更|变化/);
  expect(wait).not.toHaveBeenCalled();
});

it("requires an actual target character for STS", async () => {
  const input = { ...setup(), targetCharacterAssetId: "missing" };
  wait.mockReset();
  const result = await handlers.get(channels.RUN_STS_VOICE_SWAP)!({}, input);
  expect(result.ok).toBe(false);
  expect(result.message).toContain("角色");
  expect(wait).not.toHaveBeenCalled();
});
