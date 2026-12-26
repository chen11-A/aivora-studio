import { createHash, randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { dialog, type BrowserWindow, type IpcMainInvokeEvent, type OpenDialogOptions } from "electron";
import { resolveActiveVisualTake, resolveConfirmedFirstFrameTake } from "../../shared/media-selection";
import { resolveEffectiveSpeechTake } from "../../shared/speech-selection";
import { buildWanVaceManifest } from "../../shared/spatial-camera-export";
import { V3_IPC_CHANNELS } from "../../shared/types/v3-production";
import type { TakeKind } from "../../shared/types/domain";
import { authorizeAndReserveBudget, markBudgetEntryDispatched, settleBudgetEntry } from "../jobs/budget-ledger";
import { quotePaidAction } from "../jobs/budget-pricing";
import { acquireDirectPaidSlot } from "../jobs/direct-paid-slot";
import { prepareAuxiliaryAction } from "../jobs/auxiliary-approval";
import { confirmFirstFrameCriticalReview, prepareFirstFrameCriticalReview } from "../jobs/first-frame-critical-review";
import type { FirstFrameCriticalKind } from "../../shared/first-frame-critical";
import { syncEpisodeShotDurationsToSpeech } from "../media/audio-first-sync";
import { exportJianyingDraftBundle } from "../media/jianying-exporter";
import { resolveConfinedMediaPath } from "../media/media-protocol";
import { probeFileDurationSec } from "../media/motion-filters";
import { spliceVideoSegmentRetake } from "../media/segment-retake";
import { matchShotMediaColorToReference } from "../media/shot-color-match";
import { translateEpisodeSubtitlesForDubbing } from "../media/subtitle-translate-service";
import { inspectShotVisuals } from "../media/visual-review-service";
import { extractCleanWavForSts, muxVoiceSwappedAudioLossless } from "../media/voice-stem-prep";
import { runLipSyncRequest, runMaskedImageInpaintRequest, runStsVoiceSwapRequest } from "../providers/dialogue-media-adapters";
import { assertSeedVcCapability, probeSeedVcCapabilities } from "../providers/seed-vc-capabilities";
import { detectRasterImageMime } from "../providers/model-registry";
import { AmbiguousRemoteError } from "../providers/video-task-runtime";
import { saveContentAddressedBytes, sha256FileSyncChunked } from "../storage/cas-file";
import type { GlobalConfigStore } from "../storage/global-store";
import type { ProjectStore } from "../storage/project-store";
import { createAuthorizedIpcRegistrar } from "./ipc-helpers";
import { registerV3ExtraIpcHandlers } from "./register-v3-extra-ipc";

function insertAndSelectTake(
  projects: ProjectStore,
  projectId: string,
  shotId: string,
  kind: TakeKind,
  saved: { mediaPath: string; mediaSha256: string },
  promptSnapshot: string,
  providerInfo: string,
  durationSec: number | null,
  select = true,
): string {
  const takeId = `tk_${randomUUID().replaceAll("-", "").slice(0, 10)}`;
  const now = new Date().toISOString();
  const col = kind === "video" ? "selected_video_take_id" : kind === "speech" ? "selected_speech_take_id" : "selected_image_take_id";
  projects.withProjectDb(projectId, (db) => {
    const maxVer = db.get<{ v: number | null }>(`SELECT MAX(version_number) AS v FROM takes WHERE shot_id = ? AND kind = ?`, shotId, kind)?.v ?? 0;
    db.transaction(() => {
      if (select) db.run(`UPDATE takes SET is_selected = 0 WHERE shot_id = ? AND kind = ?`, shotId, kind);
      db.run(
        `INSERT INTO takes (id, shot_id, kind, version_number, media_path, media_sha256, prompt_snapshot, provider_info, is_selected, duration_sec, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        takeId, shotId, kind, Number(maxVer) + 1, saved.mediaPath, saved.mediaSha256, promptSnapshot, providerInfo, select ? 1 : 0, durationSec, now,
      );
      if (select) db.run(`UPDATE shots SET ${col} = ?, updated_at = ? WHERE id = ?`, takeId, now, shotId);
      db.run(`UPDATE projects SET updated_at = ? WHERE id = ?`, now, projectId);
    });
  });
  return takeId;
}

function makeShowOpen(getWindow: () => BrowserWindow | null) {
  return (opts: OpenDialogOptions) => { const w = getWindow(); return w ? dialog.showOpenDialog(w, opts) : dialog.showOpenDialog(opts); };
}

export function registerV3IpcHandlers(deps: {
  projects: ProjectStore;
  globalConfig: GlobalConfigStore;
  jobQueue?: import("../jobs/job-queue").GenerationJobQueue;
  getWindow: () => BrowserWindow | null;
  allowedRevealPaths: Set<string>;
  assertAuthorized: (event: IpcMainInvokeEvent) => void;
  fetcher?: typeof fetch;
}): void {
  const handle = createAuthorizedIpcRegistrar(deps.assertAuthorized);
  const fetcher = deps.fetcher ?? fetch;
  const showOpen = makeShowOpen(deps.getWindow);
  // Paid/heavy per-shot ops: reject double-clicks while a billed request is in flight (never auto-retry).
  const inFlight = new Set<string>();
  const handlePaid = <I extends { projectId: string; shotId: string }>(channel: string, fn: (input: I) => Promise<{ ok: boolean; message?: string } & Record<string, unknown>>) =>
    handle(channel, async (input: I) => {
      const key = `${channel}:${input.projectId}:${input.shotId}`;
      if (inFlight.has(key)) return { ok: false, message: "该镜头的同类任务仍在进行中，请等待完成后再试。" };
      inFlight.add(key);
      try { return await fn(input); } finally { inFlight.delete(key); }
    });

  handle(V3_IPC_CHANNELS.SYNC_SHOT_DURATIONS_TO_SPEECH, (input: { projectId: string; episodeId: string; shotId?: string; dryRun?: boolean; expectedShotUpdatedAt?: string; expectedSpeechTakeId?: string; expectedSpeechDurationSec?: number; expectedVisualTakeId?: string | null; expectedVisualDurationSec?: number | null; leadPadSec?: number; tailPadSec?: number; onlyExpand?: boolean }) =>
    syncEpisodeShotDurationsToSpeech({ projects: deps.projects, ...input }),
  );
  handle(V3_IPC_CHANNELS.CONFIRM_FIRST_FRAME_CRITICAL_REVIEW, (input: { projectId: string; shotId: string; acknowledged: FirstFrameCriticalKind[]; expectedDigest: string }) =>
    confirmFirstFrameCriticalReview(deps.projects, input.projectId, input.shotId, input.acknowledged, input.expectedDigest),
  );
  handle(V3_IPC_CHANNELS.PREPARE_FIRST_FRAME_CRITICAL_REVIEW, (input: { projectId: string; shotId: string }) => prepareFirstFrameCriticalReview(deps.projects, input.projectId, input.shotId));

  handle(V3_IPC_CHANNELS.PREPARE_AUXILIARY_ACTION, async (input: import("../../shared/types/auxiliary-approval").AuxiliaryActionInput) => {
    try { return { ok: true as const, preview: await prepareAuxiliaryAction(deps.projects, deps.globalConfig, input) }; }
    catch (error) { return { ok: false as const, message: error instanceof Error ? error.message : String(error) }; }
  });
  handle(V3_IPC_CHANNELS.INSPECT_SHOT_VISUALS, (input: { projectId: string; shotId: string; forceRefresh?: boolean; approvalId?: string }) =>
    inspectShotVisuals({ projects: deps.projects, globalConfig: deps.globalConfig, fetcher, ...input }),
  );

  handle(V3_IPC_CHANNELS.TRANSLATE_EPISODE_SUBTITLES, (input: { projectId: string; episodeId: string; targetLang: string; glossary?: Record<string, string>; shotIds?: string[]; cueIds?: string[]; approvalId?: string }) => {
    const ws = deps.projects.openProject(input.projectId);
    return translateEpisodeSubtitlesForDubbing({ projects: deps.projects, workspace: ws, episodeId: input.episodeId, targetLang: input.targetLang, glossary: input.glossary, shotIds: input.shotIds, cueIds: input.cueIds, approvalId: input.approvalId, globalConfig: deps.globalConfig, fetcher });
  });

  handlePaid(V3_IPC_CHANNELS.RUN_LIPSYNC_JOB, async (input: { projectId: string; shotId: string }) => {
    const ws = deps.projects.openProject(input.projectId);
    const shot = ws.shots.find((s) => s.id === input.shotId);
    if (!shot) return { ok: false, message: "镜头不存在" };
    const snap = deps.globalConfig.getSnapshot();
    const binding = snap.routing.lipsync;
    if (!binding || binding.source !== "provider") return { ok: false, message: "请先在「模型中心 → 对口型 Lip-Sync」配置云端或本地对口型服务。" };
    const creds = deps.globalConfig.getProviderCredentials(binding.sourceId);
    if (!creds || !creds.view.enabled) return { ok: false, message: "对口型服务未启用。" };
    if (!["lipsync-cloud", "lipsync-worker", "comfy-worker", "kling-video"].includes(creds.view.protocol) || !creds.view.models.includes(binding.modelId)) return { ok: false, message: "对口型协议或模型不可用，请在模型中心重新选择。" };
    const videoTake = resolveActiveVisualTake(shot, ws.takes);
    const speechTake = resolveEffectiveSpeechTake(shot, ws.takes, ws.assets).take;
    if (!videoTake || videoTake.kind !== "video") return { ok: false, message: "请先为该镜头生成或导入视频。" };
    if (!speechTake) return { ok: false, message: "请先为该镜头生成并选中有效配音。" };
    const vAbs = resolveConfinedMediaPath(ws.dirPath, videoTake.mediaPath);
    const aAbs = resolveConfinedMediaPath(ws.dirPath, speechTake.mediaPath);
    if (!vAbs || !aAbs || !existsSync(vAbs) || !existsSync(aAbs)) return { ok: false, message: "视频或配音文件丢失。" };
    const sourceHashes = [sha256FileSyncChunked(vAbs), sha256FileSyncChunked(aAbs)];
    const quote = quotePaidAction({ kind: "lipsync", durationSec: shot.durationSec, modelId: binding.modelId });
    const sha = createHash("sha256").update(JSON.stringify({ videoTakeId: videoTake.id, speechTakeId: speechTake.id, sourceHashes, modelId: binding.modelId })).digest("hex");
    let ledgerId: string | null = null;
    let releaseSlot: (() => void) | null = null;
    let dispatched = false;
    try {
      const entry = deps.projects.withProjectDb(input.projectId, (db) =>
        authorizeAndReserveBudget(db, { projectId: input.projectId, kind: "lipsync", quotedCents: quote.quotedCents, inputSha256: sha, providerLabel: creds.view.name, modelId: binding.modelId, note: `镜头「${shot.title}」唇形同步` }),
      );
      ledgerId = entry.id;
      releaseSlot = await acquireDirectPaidSlot({ projectId: input.projectId, ledgerId: entry.id, globalConfig: deps.globalConfig, sourceId: binding.sourceId, modelId: binding.modelId, protocol: creds.view.protocol, baseUrl: creds.view.baseUrl, apiKey: creds.apiKey, secondaryKey: creds.secondaryKey, capability: "lipsync", files: [vAbs, aAbs], assertCurrent: () => {
        const current = deps.projects.openProject(input.projectId);
        const currentShot = current.shots.find((item) => item.id === shot.id);
        const route = deps.globalConfig.getSnapshot().routing.lipsync;
        if (!currentShot || JSON.stringify(currentShot) !== JSON.stringify(shot) || resolveActiveVisualTake(currentShot, current.takes)?.id !== videoTake.id || resolveEffectiveSpeechTake(currentShot, current.takes, current.assets).take?.id !== speechTake.id || route?.source !== "provider" || route.sourceId !== binding.sourceId || route.modelId !== binding.modelId) throw new Error("镜头、素材或口型路由已变化，请重新确认。");
      } });
      deps.projects.withProjectDb(input.projectId, (db) => markBudgetEntryDispatched(db, entry.id));
      dispatched = true;
      const res = await runLipSyncRequest({
        baseUrl: creds.view.baseUrl, apiKey: creds.apiKey, secondaryKey: creds.secondaryKey, modelId: binding.modelId, protocol: creds.view.protocol,
        videoBase64: readFileSync(vAbs).toString("base64"), audioBase64: readFileSync(aAbs).toString("base64"),
        audioMime: aAbs.endsWith(".wav") ? "audio/wav" : "audio/mpeg",
      }, fetcher);
      const saved = saveContentAddressedBytes(ws.dirPath, res.videoBytes, "mp4", "lipsync_");
      const dur = await probeFileDurationSec(path.join(ws.dirPath, saved.mediaPath), "video").catch(() => shot.durationSec);
      const latest = deps.projects.openProject(input.projectId);
      const latestShot = latest.shots.find((item) => item.id === shot.id);
      const fresh = !!latestShot && JSON.stringify(latestShot) === JSON.stringify(shot) && resolveEffectiveSpeechTake(latestShot, latest.takes, latest.assets).take?.id === speechTake.id && [vAbs, aAbs].every((file, i) => existsSync(file) && sha256FileSyncChunked(file) === sourceHashes[i]);
      const takeId = insertAndSelectTake(deps.projects, input.projectId, shot.id, "video", saved, `Lip-Sync: ${shot.title}`, creds.view.name, dur, fresh);
      deps.projects.withProjectDb(input.projectId, (db) => settleBudgetEntry(db, entry.id, "succeeded", { remoteTaskId: res.remoteTaskId }));
      return { ok: true, mediaPath: saved.mediaPath, takeId, workspace: deps.projects.openProject(input.projectId), message: fresh ? "已完成对口型重渲染并设为当前采用版本" : "来源已变化，结果已保存为候选，请检查后选择。" };
    } catch (err) {
      if (ledgerId) {
        const status = dispatched || err instanceof AmbiguousRemoteError ? "unknown" : "failed";
        deps.projects.withProjectDb(input.projectId, (db) => settleBudgetEntry(db, ledgerId!, status, { note: (err instanceof Error ? err.message : String(err)).slice(0, 200) }));
      }
      return { ok: false, message: err instanceof Error ? err.message : String(err) };
    } finally { releaseSlot?.(); }
  });

  handlePaid(V3_IPC_CHANNELS.RUN_STS_VOICE_SWAP, async (input: { projectId: string; shotId: string; targetCharacterAssetId?: string }) => {
    const ws = deps.projects.openProject(input.projectId);
    const shot = ws.shots.find((s) => s.id === input.shotId);
    if (!shot) return { ok: false, message: "镜头不存在" };
    const snap = deps.globalConfig.getSnapshot();
    const binding = snap.routing.sts;
    if (!binding || binding.source !== "provider") return { ok: false, message: "请先在「模型中心 → 换声 STS/VC」配置 ElevenLabs STS 或本地 Seed-VC Worker。" };
    const creds = deps.globalConfig.getProviderCredentials(binding.sourceId);
    if (!creds || !creds.view.enabled || (creds.view.protocol !== "sts-elevenlabs" && creds.view.protocol !== "sts-seedvc-worker")) {
      return { ok: false, message: "当前换声路由协议不受支持，请选择 sts-elevenlabs 或 sts-seedvc-worker。" };
    }
    const videoTake = resolveActiveVisualTake(shot, ws.takes);
    if (!videoTake || videoTake.kind !== "video") return { ok: false, message: "请先选中包含原生人声表演的视频版本。" };
    const vAbs = resolveConfinedMediaPath(ws.dirPath, videoTake.mediaPath);
    if (!vAbs || !existsSync(vAbs)) return { ok: false, message: "视频文件不存在。" };
    const charAsset = ws.assets.find((a) => a.id === (input.targetCharacterAssetId || shot.speakerAssetId));
    const refAudioAbs = charAsset?.voiceProfile?.refAudioPath ? resolveConfinedMediaPath(ws.dirPath, charAsset.voiceProfile.refAudioPath) : null;
    if (!charAsset || charAsset.kind !== "character") return { ok: false, message: "请明确选择换声目标角色。" };
    if (creds.view.protocol === "sts-elevenlabs" && !(charAsset.voiceProfile?.voiceId || charAsset.voiceId)?.trim()) return { ok: false, message: "目标角色尚未配置 ElevenLabs 音色，请先选择音色。" };
    if (creds.view.protocol === "sts-seedvc-worker" && (!refAudioAbs || !existsSync(refAudioAbs))) return { ok: false, message: "目标角色缺少参考音频，请先配置参考音频。" };
    const initialVideoHash = sha256FileSyncChunked(vAbs);
    const initialRefHash = refAudioAbs && existsSync(refAudioAbs) ? sha256FileSyncChunked(refAudioAbs) : null;
    const workDir = path.join(tmpdir(), `aivora-sts-${randomUUID().slice(0, 8)}`);
    mkdirSync(workDir, { recursive: true });
    let ledgerId: string | null = null;
    let releaseSlot: (() => void) | null = null;
    let dispatched = false;
    try {
      const sourceVideo = path.join(workDir, "source-video");
      copyFileSync(vAbs, sourceVideo);
      if (sha256FileSyncChunked(sourceVideo) !== initialVideoHash) throw new Error("视频素材复制期间发生变化，请重新确认。");
      const srcWav = path.join(workDir, "src.wav");
      const prep = await extractCleanWavForSts({ videoAbsPath: sourceVideo, outputWavAbsPath: srcWav });
      if (!prep.ok) return { ok: false, message: prep.message };
      const quote = quotePaidAction({ kind: "sts", durationSec: shot.durationSec, modelId: binding.modelId });
      const entry = deps.projects.withProjectDb(input.projectId, (db) =>
        authorizeAndReserveBudget(db, { projectId: input.projectId, kind: "sts", quotedCents: quote.quotedCents, inputSha256: createHash("sha256").update(JSON.stringify({ videoTakeId: videoTake.id, videoSha256: initialVideoHash, referenceSha256: initialRefHash, actor: charAsset ?? null, modelId: binding.modelId })).digest("hex"), providerLabel: creds.view.name, modelId: binding.modelId, note: `镜头「${shot.title}」STS 换声` }),
      );
      ledgerId = entry.id;
      const assertCurrent = () => {
        const current = deps.projects.openProject(input.projectId);
        const currentShot = current.shots.find((item) => item.id === shot.id);
        const currentActor = current.assets.find((item) => item.id === charAsset?.id);
        const route = deps.globalConfig.getSnapshot().routing.sts;
        if (!currentShot || JSON.stringify(currentShot) !== JSON.stringify(shot) || resolveActiveVisualTake(currentShot, current.takes)?.id !== videoTake.id || JSON.stringify(currentActor ?? null) !== JSON.stringify(charAsset ?? null) || sha256FileSyncChunked(vAbs) !== initialVideoHash || (refAudioAbs && initialRefHash && sha256FileSyncChunked(refAudioAbs) !== initialRefHash) || route?.source !== "provider" || route.sourceId !== binding.sourceId || route.modelId !== binding.modelId) throw new Error("镜头、音色或换声路由已变化，请重新确认。");
      };
      releaseSlot = await acquireDirectPaidSlot({ projectId: input.projectId, ledgerId: entry.id, globalConfig: deps.globalConfig, sourceId: binding.sourceId, modelId: binding.modelId, protocol: creds.view.protocol, baseUrl: creds.view.baseUrl, apiKey: creds.apiKey, secondaryKey: creds.secondaryKey, capability: "sts", files: [vAbs, ...(refAudioAbs && initialRefHash ? [refAudioAbs] : [])], assertCurrent });
      if (creds.view.protocol === "sts-seedvc-worker") {
        const proof = await probeSeedVcCapabilities({ baseUrl: creds.view.baseUrl, apiKey: creds.apiKey, modelId: binding.modelId }, fetcher);
        const latestCreds = deps.globalConfig.getProviderCredentials(binding.sourceId);
        if (!latestCreds || !latestCreds.view.enabled || latestCreds.view.protocol !== creds.view.protocol || !latestCreds.view.models.includes(binding.modelId) || latestCreds.secondaryKey !== creds.secondaryKey) throw new Error("换声服务已变更，请重新确认。");
        assertSeedVcCapability(proof, { baseUrl: latestCreds.view.baseUrl, apiKey: latestCreds.apiKey, modelId: binding.modelId });
        assertCurrent();
      }
      deps.projects.withProjectDb(input.projectId, (db) => markBudgetEntryDispatched(db, entry.id));
      dispatched = true;
      const swapped = await runStsVoiceSwapRequest({
        protocol: creds.view.protocol, baseUrl: creds.view.baseUrl, apiKey: creds.apiKey, modelId: binding.modelId,
        voiceId: charAsset?.voiceProfile?.voiceId || charAsset?.voiceId || undefined,
        sourceWavBytes: readFileSync(srcWav),
        refVoiceWavBytes: refAudioAbs && existsSync(refAudioAbs) ? readFileSync(refAudioAbs) : undefined,
      }, fetcher);
      const swapAudioAbs = path.join(workDir, `swap.${swapped.ext}`);
      writeFileSync(swapAudioAbs, swapped.audioBytes);
      const muxOut = path.join(workDir, "out.mp4");
      await muxVoiceSwappedAudioLossless({ videoAbsPath: sourceVideo, swappedAudioAbsPath: swapAudioAbs, outputVideoAbsPath: muxOut });
      const saved = saveContentAddressedBytes(ws.dirPath, readFileSync(muxOut), "mp4", "sts_");
      const latest = deps.projects.openProject(input.projectId);
      const latestShot = latest.shots.find((item) => item.id === shot.id);
      const latestActor = latest.assets.find((item) => item.id === charAsset?.id);
      const fresh = !!latestShot && JSON.stringify(latestShot) === JSON.stringify(shot) && JSON.stringify(latestActor ?? null) === JSON.stringify(charAsset ?? null) && existsSync(vAbs) && sha256FileSyncChunked(vAbs) === initialVideoHash && (!initialRefHash || (!!refAudioAbs && existsSync(refAudioAbs) && sha256FileSyncChunked(refAudioAbs) === initialRefHash));
      const takeId = insertAndSelectTake(deps.projects, input.projectId, shot.id, "video", saved, `STS 换声: ${charAsset?.name || shot.speaker}`, creds.view.name, shot.durationSec, fresh);
      deps.projects.withProjectDb(input.projectId, (db) => settleBudgetEntry(db, entry.id, "succeeded"));
      return { ok: true, mediaPath: saved.mediaPath, takeId, workspace: deps.projects.openProject(input.projectId), message: fresh ? "已完成无损画面 STS 换声（保留原表演气口与口型）" : "来源已变化，结果已保存为候选，请检查后选择。" };
    } catch (err) {
      if (ledgerId) {
        const status = dispatched || err instanceof AmbiguousRemoteError ? "unknown" : "failed";
        deps.projects.withProjectDb(input.projectId, (db) => settleBudgetEntry(db, ledgerId!, status, { note: (err instanceof Error ? err.message : String(err)).slice(0, 200) }));
      }
      return { ok: false, message: err instanceof Error ? err.message : String(err) };
    } finally {
      releaseSlot?.();
      rmSync(workDir, { recursive: true, force: true });
    }
  });

  handlePaid(V3_IPC_CHANNELS.APPLY_COLOR_MATCH, async (input: { projectId: string; shotId: string; referenceShotId?: string }) => {
    const ws = deps.projects.openProject(input.projectId);
    const shot = ws.shots.find((s) => s.id === input.shotId);
    if (!shot) return { ok: false, message: "镜头不存在" };
    const refShot = input.referenceShotId
      ? ws.shots.find((s) => s.id === input.referenceShotId)
      : ws.shots.filter((s) => s.sceneId === shot.sceneId && s.id !== shot.id).sort((a, b) => a.orderIndex - b.orderIndex)[0];
    if (!refShot) return { ok: false, message: "同场没有可参照的主镜头，请先指定基准镜。" };
    const srcTake = resolveActiveVisualTake(shot, ws.takes);
    const refTake = resolveActiveVisualTake(refShot, ws.takes);
    if (!srcTake || !refTake) return { ok: false, message: "当前镜头或基准镜头缺少画面版本。" };
    const srcAbs = resolveConfinedMediaPath(ws.dirPath, srcTake.mediaPath);
    const refAbs = resolveConfinedMediaPath(ws.dirPath, refTake.mediaPath);
    if (!srcAbs || !refAbs) return { ok: false, message: "画面文件不存在。" };
    const ext = srcTake.kind === "video" ? "mp4" : "png";
    const tmpOut = path.join(tmpdir(), `aivora-cm-${randomUUID().slice(0, 8)}.${ext}`);
    try {
      const res = await matchShotMediaColorToReference({ sourceAbsPath: srcAbs, referenceAbsPath: refAbs, outputAbsPath: tmpOut });
      if (!res.ok) return { ok: false, message: res.message };
      const saved = saveContentAddressedBytes(ws.dirPath, readFileSync(tmpOut), ext, "cmatch_");
      const takeId = insertAndSelectTake(deps.projects, input.projectId, shot.id, srcTake.kind === "video" ? "video" : "image", saved, `校色对齐基准: ${refShot.title}`, "FFmpeg 自动校色", srcTake.durationSec);
      return { ok: true, mediaPath: saved.mediaPath, takeId, workspace: deps.projects.openProject(input.projectId), message: res.message };
    } finally {
      rmSync(tmpOut, { force: true });
    }
  });

  handlePaid(V3_IPC_CHANNELS.RETAKE_VIDEO_SEGMENT, async (input: { projectId: string; shotId: string; inSec: number; outSec: number; replacementFilePath?: string }) => {
    const ws = deps.projects.openProject(input.projectId);
    const shot = ws.shots.find((s) => s.id === input.shotId);
    if (!shot) return { ok: false, message: "镜头不存在" };
    const baseTake = resolveActiveVisualTake(shot, ws.takes);
    if (!baseTake || baseTake.kind !== "video") return { ok: false, message: "当前镜头缺少可局部替换的视频版本。" };
    const baseAbs = resolveConfinedMediaPath(ws.dirPath, baseTake.mediaPath);
    if (!baseAbs || !existsSync(baseAbs)) return { ok: false, message: "原视频文件不存在。" };
    let repAbs = input.replacementFilePath;
    if (!repAbs) {
      const pick = await showOpen({ title: "选择用于局部补拍替换的视频片段", filters: [{ name: "视频", extensions: ["mp4", "mov", "webm", "mkv"] }], properties: ["openFile"] });
      if (pick.canceled || !pick.filePaths[0]) return { ok: false, message: "已取消选择替换片段" };
      repAbs = pick.filePaths[0];
    }
    const tmpOut = path.join(tmpdir(), `aivora-retake-out-${randomUUID().slice(0, 8)}.mp4`);
    try {
      const res = await spliceVideoSegmentRetake({ baseVideoAbsPath: baseAbs, replacementAbsPath: repAbs, inSec: input.inSec, outSec: input.outSec, outputAbsPath: tmpOut });
      if (!res.ok) return { ok: false, message: res.message };
      const saved = saveContentAddressedBytes(ws.dirPath, readFileSync(tmpOut), "mp4", "retake_");
      const takeId = insertAndSelectTake(deps.projects, input.projectId, shot.id, "video", saved, `局部补拍 [${input.inSec.toFixed(1)}-${input.outSec.toFixed(1)}s]`, "FFmpeg 帧级拼接", res.totalDurationSec);
      return { ok: true, mediaPath: saved.mediaPath, takeId, workspace: deps.projects.openProject(input.projectId), message: res.message };
    } finally {
      rmSync(tmpOut, { force: true });
    }
  });

  handlePaid(V3_IPC_CHANNELS.INPAINT_FIRST_FRAME, async (input: { projectId: string; shotId: string; maskPngDataUrl: string; prompt: string }) => {
    const ws = deps.projects.openProject(input.projectId);
    const shot = ws.shots.find((s) => s.id === input.shotId);
    if (!shot) return { ok: false, message: "镜头不存在" };
    const imgTake = resolveConfirmedFirstFrameTake(shot, ws.takes);
    if (!imgTake) return { ok: false, message: "当前镜头尚未有首帧图片可供局部重绘。" };
    const imgAbs = resolveConfinedMediaPath(ws.dirPath, imgTake.mediaPath);
    if (!imgAbs || !existsSync(imgAbs)) return { ok: false, message: "首帧文件不存在。" };
    const snap = deps.globalConfig.getSnapshot();
    const binding = snap.routing.image;
    if (!binding || binding.source !== "provider") return { ok: false, message: "请先在「模型中心 → 生图定妆」配置支持 `/images/edits` 的 OpenAI 兼容生图模型。" };
    const creds = deps.globalConfig.getProviderCredentials(binding.sourceId);
    if (!creds || !creds.view.enabled || !creds.apiKey.trim()) return { ok: false, message: "生图模型未启用或缺少 API Key。" };
    if (creds.view.protocol !== "openai-image") {
      return { ok: false, message: `蒙版局部重绘需要支持 \`/images/edits\` 的 OpenAI 兼容生图路由（当前为 ${creds.view.protocol}）。` };
    }
    const maskBytes = Buffer.from(input.maskPngDataUrl.replace(/^data:image\/png;base64,/, ""), "base64");
    const initialImageHash = sha256FileSyncChunked(imgAbs);
    const quote = quotePaidAction({ kind: "image", modelId: binding.modelId });
    let ledgerId: string | null = null;
    let releaseSlot: (() => void) | null = null;
    let dispatched = false;
    try {
      const entry = deps.projects.withProjectDb(input.projectId, (db) =>
        authorizeAndReserveBudget(db, { projectId: input.projectId, kind: "image", quotedCents: quote.quotedCents, inputSha256: createHash("sha256").update(JSON.stringify({ takeId: imgTake.id, imageSha256: sha256FileSyncChunked(imgAbs), maskSha256: createHash("sha256").update(maskBytes).digest("hex"), prompt: input.prompt, modelId: binding.modelId })).digest("hex"), providerLabel: creds.view.name, modelId: binding.modelId, note: `镜头「${shot.title}」蒙版重绘` }),
      );
      ledgerId = entry.id;
      releaseSlot = await acquireDirectPaidSlot({ projectId: input.projectId, ledgerId: entry.id, globalConfig: deps.globalConfig, sourceId: binding.sourceId, modelId: binding.modelId, protocol: creds.view.protocol, baseUrl: creds.view.baseUrl, apiKey: creds.apiKey, secondaryKey: creds.secondaryKey, capability: "image", files: [imgAbs], assertCurrent: () => {
        const current = deps.projects.openProject(input.projectId);
        const currentShot = current.shots.find((s) => s.id === shot.id);
        const route = deps.globalConfig.getSnapshot().routing.image;
        if (!currentShot || JSON.stringify(currentShot) !== JSON.stringify(shot) || resolveConfirmedFirstFrameTake(currentShot, current.takes)?.id !== imgTake.id || route?.source !== "provider" || route.sourceId !== binding.sourceId || route.modelId !== binding.modelId) throw new Error("首帧或生图路由已变化，请重新确认。");
      } });
      deps.projects.withProjectDb(input.projectId, (db) => markBudgetEntryDispatched(db, entry.id));
      dispatched = true;
      const res = await runMaskedImageInpaintRequest({ baseUrl: creds.view.baseUrl, apiKey: creds.apiKey, modelId: binding.modelId, imageBytes: readFileSync(imgAbs), maskBytes, prompt: input.prompt }, fetcher);
      const saved = saveContentAddressedBytes(ws.dirPath, res.imageBytes, res.ext, "inpaint_");
      const latest = deps.projects.openProject(input.projectId);
      const latestShot = latest.shots.find((item) => item.id === shot.id);
      const fresh = !!latestShot && JSON.stringify(latestShot) === JSON.stringify(shot) && resolveConfirmedFirstFrameTake(latestShot, latest.takes)?.id === imgTake.id && existsSync(imgAbs) && sha256FileSyncChunked(imgAbs) === initialImageHash;
      const takeId = insertAndSelectTake(deps.projects, input.projectId, shot.id, "image", saved, `蒙版重绘: ${input.prompt}`, creds.view.name, null, fresh);
      deps.projects.withProjectDb(input.projectId, (db) => settleBudgetEntry(db, entry.id, "succeeded"));
      return { ok: true, mediaPath: saved.mediaPath, takeId, workspace: deps.projects.openProject(input.projectId), message: fresh ? "已完成局部重绘并设为当前首帧" : "来源已变化，结果已保存为候选，请检查后选择。" };
    } catch (err) {
      if (ledgerId) {
        const status = dispatched || err instanceof AmbiguousRemoteError ? "unknown" : "failed";
        deps.projects.withProjectDb(input.projectId, (db) => settleBudgetEntry(db, ledgerId!, status, { note: (err instanceof Error ? err.message : String(err)).slice(0, 200) }));
      }
      return { ok: false, message: err instanceof Error ? err.message : String(err) };
    } finally { releaseSlot?.(); }
  });

  handle(V3_IPC_CHANNELS.EXPORT_JIANYING_DRAFT, async (input: { projectId: string; episodeId: string; outputDir?: string }) => {
    const ws = deps.projects.openProject(input.projectId);
    let outDir = input.outputDir;
    if (!outDir) {
      const pick = await showOpen({ title: "选择剪映草稿输出文件夹", properties: ["openDirectory", "createDirectory"] });
      if (pick.canceled || !pick.filePaths[0]) return { ok: false, message: "已取消导出" };
      outDir = path.join(pick.filePaths[0], `AIVORA_${ws.project.name}_${input.episodeId.slice(-6)}`);
    }
    const res = exportJianyingDraftBundle({ workspace: ws, episodeId: input.episodeId, outputDir: outDir });
    deps.allowedRevealPaths.add(res.draftDir);
    return res;
  });

  handle(V3_IPC_CHANNELS.EXPORT_SPATIAL_OPEN_PACK, async (input: { projectId: string; shotId: string; outputDir?: string }) => {
    const ws = deps.projects.openProject(input.projectId);
    const shot = ws.shots.find((s) => s.id === input.shotId);
    if (!shot) return { ok: false, message: "镜头不存在" };
    if (!shot.spatialBlocking) return { ok: false, message: "当前镜头尚未保存 3D 空间机位，请先在「3D 空间导演台」布景保存后再导出。" };
    let outDir = input.outputDir;
    if (!outDir) {
      const pick = await showOpen({ title: "选择开源 3D 控镜导出目录（Wan VACE / CameraCtrl / Uni3C）", properties: ["openDirectory", "createDirectory"] });
      if (pick.canceled || !pick.filePaths[0]) return { ok: false, message: "已取消导出" };
      outDir = path.join(pick.filePaths[0], `spatial_open_${shot.id.slice(-6)}`);
    }
    mkdirSync(outDir, { recursive: true });
    const aspect = ws.project.aspectRatio === "9:16" ? { width: 720, height: 1280 } : { width: 1280, height: 720 };
    const manifest = buildWanVaceManifest({
      blocking: shot.spatialBlocking,
      fps: 24,
      durationSec: shot.durationSec,
      width: aspect.width,
      height: aspect.height,
    });
    writeFileSync(path.join(outDir, "vace_manifest.json"), JSON.stringify(manifest, null, 2), "utf8");
    writeFileSync(path.join(outDir, "cameractrl_trajectory.txt"), manifest.cameraCtrlTxt, "utf8");
    writeFileSync(path.join(outDir, "uni3c_trajectory.json"), JSON.stringify(manifest.uni3c, null, 2), "utf8");
    const files = ["vace_manifest.json", "cameractrl_trajectory.txt", "uni3c_trajectory.json"];
    deps.allowedRevealPaths.add(outDir);
    return { ok: true, outputDir: outDir, files, message: `已导出开源控镜包（${files.length} 个文件：Wan VACE / CameraCtrl / Uni3C，${manifest.width}×${manifest.height} · ${manifest.frameCount}帧）` };
  });

  handle(V3_IPC_CHANNELS.IMPORT_ASSET_VARIANT_IMAGE, async (input: { projectId: string; assetId: string; variantId: string; sourceFilePath?: string }) => {
    const ws = deps.projects.openProject(input.projectId);
    const asset = ws.assets.find((a) => a.id === input.assetId);
    if (!asset) return { ok: false, message: "角色/资产不存在" };
    const variants = asset.variants ?? [];
    const target = variants.find((v) => v.id === input.variantId);
    if (!target) return { ok: false, message: "指定的衣橱造型不存在" };
    let filePath = input.sourceFilePath;
    if (!filePath) {
      const pick = await showOpen({
        title: `选择「${asset.name} · ${target.label}」造型定妆参考图`,
        properties: ["openFile"],
        filters: [{ name: "栅格图像 (PNG/JPG/WebP)", extensions: ["png", "jpg", "jpeg", "webp"] }],
      });
      if (pick.canceled || !pick.filePaths[0]) return { ok: false, message: "已取消导入造型参考图" };
      filePath = pick.filePaths[0];
    }
    if (!existsSync(filePath)) return { ok: false, message: "所选图像文件不存在" };
    const bytes = readFileSync(filePath);
    const detected = detectRasterImageMime(bytes);
    if (!detected) return { ok: false, message: "文件不是有效的 PNG / JPEG / WebP 栅格图像，已拦截导入。" };
    const ext = detected.mime === "image/png" ? "png" : detected.mime === "image/webp" ? "webp" : "jpg";
    const saved = saveContentAddressedBytes(ws.dirPath, bytes, ext, "wardrobe_");
    const nextVariants = variants.map((v) =>
      v.id === input.variantId
        ? { ...v, mediaPath: saved.mediaPath, mediaSha256: saved.mediaSha256, locked: true, baseLookDerived: true }
        : v,
    );
    deps.projects.updateAsset({ projectId: input.projectId, assetId: asset.id, variants: nextVariants });
    return {
      ok: true,
      mediaPath: saved.mediaPath,
      workspace: deps.projects.openProject(input.projectId),
      message: `已导入并锁定造型「${target.label}」参考图`,
    };
  });

  handle(V3_IPC_CHANNELS.CANCEL_RUNNING_JOB, (input: { projectId: string; jobId: string }) => {
    if (!deps.jobQueue) return { ok: false, message: "任务队列未就绪" };
    return deps.jobQueue.cancelRunningJob(input.projectId, input.jobId);
  });

  registerV3ExtraIpcHandlers({
    projects: deps.projects,
    assertAuthorized: deps.assertAuthorized,
  });
}
