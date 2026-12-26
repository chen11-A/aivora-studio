import { gptCatalogEvidence } from "../jobs/gpt-catalog-gate";
import { retakeNote } from "../../shared/retake-credit";
import { lipClockIssue } from "../../shared/delivery-selection";
import { isEpisodeFrozen } from "../../shared/rework-impact";
import { checkEditOrigin, prepareMaskedEdit, confirmMaskedEdit } from "../media/masked-edit";
import { checkOutboundAccess, type OutboundScope } from "../jobs/outbound-check";
import { createHash, randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { dialog, type BrowserWindow, type IpcMainInvokeEvent, type OpenDialogOptions } from "electron";
import { resolveActiveVisualTake, resolveConfirmedFirstFrameTake } from "../../shared/media-selection";
import { resolveEffectiveSpeechTake } from "../../shared/speech-selection";
import { buildWanVaceManifest } from "../../shared/spatial-camera-export";
import { V3_IPC_CHANNELS } from "../../shared/types/v3-production";
import { runPaidMediaTool } from "../jobs/paid-media-tool";
import { syncEpisodeShotDurationsToSpeech } from "../media/audio-first-sync";
import { exportVisualReviewProblem } from "../media/export-visual-review-gate";
import { exportJianyingDraftBundle } from "../media/jianying-exporter";
import { prepareJianyingClock } from "../media/jianying-clock";
import { resolveConfinedMediaPath } from "../media/media-protocol";
import { probeFileDurationSec } from "../media/motion-filters";
import { pickRetake, viewRetake, consumeRetake, rankRetake } from "../media/retake-picker";
import { rehearseRetakes } from "../media/retake-rehearsal";
import { bindRetakeSource, guardLegacyPatch } from "../media/retake-source";
import { guardSegmentSource } from "../media/segment-source";
import { prepareInkCandidate } from "../media/ink-candidate";
import type { V3DesktopApiMethods } from "../../shared/types/v3-ipc";
import { spliceVideoSegmentRetake } from "../media/segment-retake";
import { matchShotMediaColorToReference } from "../media/shot-color-match";
import { translateEpisodeSubtitlesForDubbing } from "../media/subtitle-translate-service";
import { inspectShotVisuals } from "../media/visual-review-service";
import { extractCleanWavForSts, muxVoiceSwappedAudioLossless } from "../media/voice-stem-prep";
import { runLipSyncRequest, runMaskedImageInpaintRequest, runStsVoiceSwapRequest } from "../providers/dialogue-media-adapters";
import { detectRasterImageMime } from "../providers/model-registry";
import { assertSeedVcCapability, probeSeedVcCapabilities } from "../providers/seed-vc-capabilities";
import { saveContentAddressedBytes, sha256FileSyncChunked } from "../storage/cas-file";
import type { GlobalConfigStore } from "../storage/global-store";
import type { ProjectStore } from "../storage/project-store";
import { createAuthorizedIpcRegistrar } from "./ipc-helpers";
import { registerV3ExtraIpcHandlers } from "./register-v3-extra-ipc";
function insertCandidateTake(
  projects: ProjectStore,
  projectId: string,
  shotId: string,
  kind: "video" | "image",
  saved: { mediaPath: string; mediaSha256: string },
  promptSnapshot: string,
  providerInfo: string,
  durationSec: number | null,
): string {
  const current = projects.openProject(projectId);
  const target = current.shots.find(s => s.id === shotId);
  if (!target || target.locked || isEpisodeFrozen(current, target.episodeId)) throw new Error("镜头已切换、锁定或分集已冻结，未追加候选。");
  const takeId = `tk_${randomUUID().replaceAll("-", "").slice(0, 10)}`;
  const now = new Date().toISOString();
  projects.withProjectDb(projectId, (db) => {
    db.transaction(() => {
      const maxVer = db.get<{ v: number | null }>(`SELECT MAX(version_number) AS v FROM takes WHERE shot_id = ? AND kind = ?`, shotId, kind)?.v ?? 0;
      db.run(
        `INSERT INTO takes (id, shot_id, kind, version_number, media_path, media_sha256, prompt_snapshot, provider_info, is_selected, duration_sec, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
        takeId, shotId, kind, Number(maxVer) + 1, saved.mediaPath, saved.mediaSha256, promptSnapshot, providerInfo, durationSec, now,
      );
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
  oauth?: import("../auth/auth-manager").OAuthManager;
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
      const current = deps.projects.openProject(input.projectId);
      const target = current.shots.find(s => s.id === input.shotId);
      if (!target || target.locked || isEpisodeFrozen(current, target.episodeId)) return { ok: false, message: "镜头已锁定或本集已冻结，未启动返修。" };
      inFlight.add(key);
      try { return await fn(input); } finally { inFlight.delete(key); }
    });
  handle(V3_IPC_CHANNELS.SYNC_SHOT_DURATIONS_TO_SPEECH,
    (input: Omit<Parameters<typeof syncEpisodeShotDurationsToSpeech>[0], "projects">) => {
      if (!input.shotId || typeof input.shotId !== "string" ||
          (input.dryRun !== true && (!input.expectedShotUpdatedAt || !input.expectedTimingBasis)))
        throw new Error("请先逐镜预览音频对齐，再确认本镜改动。");
      return syncEpisodeShotDurationsToSpeech({ ...input, projects: deps.projects });
    },
  );
  handle(
    V3_IPC_CHANNELS.INSPECT_SHOT_VISUALS,
    (input: { projectId: string; shotId: string; forceRefresh?: boolean; approvalId?: string }) =>
      inspectShotVisuals({ projects: deps.projects, globalConfig: deps.globalConfig, oauth: deps.oauth, fetcher, ...input }),
  );
  handle(
    V3_IPC_CHANNELS.TRANSLATE_EPISODE_SUBTITLES,
    (input: {
      projectId: string;
      episodeId: string;
      targetLang: string;
      glossary?: Record<string, string>;
      shotIds?: string[];
      cueIds?: string[];
      approvalId?: string;
    }) => {
      const ws = deps.projects.openProject(input.projectId);
      return translateEpisodeSubtitlesForDubbing({
        workspace: ws,
        episodeId: input.episodeId,
        targetLang: input.targetLang,
        glossary: input.glossary,
        shotIds: input.shotIds,
        cueIds: input.cueIds,
        approvalId: input.approvalId,
        globalConfig: deps.globalConfig,
        projects: deps.projects,
        fetcher,
      });
    },
  );
  handlePaid(V3_IPC_CHANNELS.RUN_LIPSYNC_JOB, async (input: { projectId: string; shotId: string }) => {
    const ws = deps.projects.openProject(input.projectId);
    const shot = ws.shots.find((s) => s.id === input.shotId);
    if (!shot) return { ok: false, message: "镜头不存在" };
    const snap = deps.globalConfig.getSnapshot();
    const timing = lipClockIssue(shot);
    if (timing) return { ok: false, message: timing };
    const binding = snap.routing.lipsync;
    if (!binding || binding.source !== "provider") return { ok: false, message: "请先在「模型中心 → 对口型 Lip-Sync」配置云端或本地对口型服务。" };
    const creds = deps.globalConfig.getProviderCredentials(binding.sourceId);
    if (!creds || !creds.view.enabled) return { ok: false, message: "对口型服务未启用。" };
    if (creds.view.protocol === "comfy-worker") return { ok: false, message: "ComfyUI Worker 未验证正式口型能力，请在模型中心另选对口型服务。" };
    const videoTake = resolveActiveVisualTake(shot, ws.takes);
    const speechTake = resolveEffectiveSpeechTake(shot, ws.takes, ws.assets).take;
    if (!videoTake || videoTake.kind !== "video") return { ok: false, message: "请先为该镜头生成或导入视频。" };
    if (!speechTake?.mediaSha256) return { ok: false, message: "请先为该镜头生成并选中有效配音。" };
    const vAbs = resolveConfinedMediaPath(ws.dirPath, videoTake.mediaPath);
    const aAbs = resolveConfinedMediaPath(ws.dirPath, speechTake.mediaPath);
    if (!vAbs || !aAbs || !existsSync(vAbs) || !existsSync(aAbs)) return { ok: false, message: "视频或配音文件丢失。" };
    if (!videoTake.mediaSha256 || sha256FileSyncChunked(vAbs) !== videoTake.mediaSha256 ||
        sha256FileSyncChunked(aAbs) !== speechTake.mediaSha256) return { ok: false, message: "口型输入已变化，请重新导入后确认。" };
    const isKling = creds.view.protocol === "kling-video";
    if (isKling && (binding.modelId !== "kling-lip-sync" || !creds.apiKey.trim() || !creds.secondaryKey?.trim())) {
      return { ok: false, message: "可灵对口型需要显式配置 kling-lip-sync 模型和完整的双密钥。" };
    }
    if (!creds.view.models.includes(binding.modelId) || (!isKling && !["lipsync-cloud", "lipsync-worker"].includes(creds.view.protocol))) {
      return { ok: false, message: "所选协议不支持对口型，请重新选择。" };
    }
    return runPaidMediaTool({
      ...deps, projectId: input.projectId, shot, capability: "lipsync", ...binding, creds,
      inputSha256: createHash("sha256").update(`${videoTake.id}|${speechTake.id}|${binding.modelId}`).digest("hex"),
      note: `镜头「${shot.title}」唇形同步`, files: [vAbs, aAbs],
      assertCurrent: (current, selected) => {
        if (resolveActiveVisualTake(selected, current.takes)?.id !== videoTake.id ||
            resolveEffectiveSpeechTake(selected, current.takes, current.assets).take?.id !== speechTake.id) {
          throw new Error("视频或配音已变更，请重新确认。");
        }
      },
      execute: async (onReceipt, send) => {
        const res = await runLipSyncRequest({
          baseUrl: creds.view.baseUrl, apiKey: creds.apiKey, secondaryKey: creds.secondaryKey, modelId: binding.modelId, protocol: creds.view.protocol,
          videoBase64: readFileSync(vAbs).toString("base64"), audioBase64: readFileSync(aAbs).toString("base64"),
          audioMime: aAbs.endsWith(".wav") ? "audio/wav" : "audio/mpeg", onReceipt,
        }, send);
        const saved = saveContentAddressedBytes(ws.dirPath, res.videoBytes, "mp4", "lipsync_");
        const dur = await probeFileDurationSec(path.join(ws.dirPath, saved.mediaPath), "video");
        return () => ({
          mediaPath: saved.mediaPath,
          takeId: insertCandidateTake(deps.projects, input.projectId, shot.id, "video", saved, JSON.stringify({ operation: "lipsync-v1", shotId: shot.id, speechSha: speechTake.mediaSha256, videoSha: saved.mediaSha256 }), creds.view.name, dur),
        });
      },
      message: "对口型视频已保存为候选，请对比后采用。",
    });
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
    const protocol = creds.view.protocol;
    if (!charAsset || charAsset.kind !== "character") return { ok: false, message: "请明确选择换声目标角色。" };
    const voiceId = (charAsset.voiceProfile?.voiceId || charAsset.voiceId)?.trim();
    if (protocol === "sts-elevenlabs" && !voiceId) return { ok: false, message: "请为换声角色配置 ElevenLabs 音色。" };
    if (!binding.modelId.trim() || !creds.view.models.includes(binding.modelId)) return { ok: false, message: "请配置有效的换声模型。" };
    const refAudioAbs = protocol === "sts-seedvc-worker" && charAsset.voiceProfile?.refAudioPath ? resolveConfinedMediaPath(ws.dirPath, charAsset.voiceProfile.refAudioPath) : null;
    if (protocol === "sts-seedvc-worker" && (!refAudioAbs || !existsSync(refAudioAbs))) {
      return { ok: false, message: "Seed-VC 需要目标角色的参考音频。" };
    }
    const workDir = path.join(tmpdir(), `aivora-sts-${randomUUID().slice(0, 8)}`);
    mkdirSync(workDir, { recursive: true });
    try {
      const videoHash = sha256FileSyncChunked(vAbs);
      if (videoTake.mediaSha256 && videoTake.mediaSha256 !== videoHash) throw new Error("原视频与选版指纹不一致，请重新导入。");
      const source = path.join(workDir, "source-video");
      copyFileSync(vAbs, source);
      if (sha256FileSyncChunked(source) !== videoHash) throw new Error("复制期间视频已变化，请重新确认。");
      const refVoiceWavBytes = refAudioAbs ? readFileSync(refAudioAbs) : undefined;
      if (refVoiceWavBytes && !refVoiceWavBytes.length) throw new Error("参考音频为空。");
      const refHash = refVoiceWavBytes ? createHash("sha256").update(refVoiceWavBytes).digest("hex") : null;
      const scope: OutboundScope = {
        kinds: ["audio"], paths: [videoTake.mediaPath, ...(refAudioAbs ? [charAsset.voiceProfile!.refAudioPath!] : [])],
        assetIds: [charAsset.id], digests: refHash ? [videoHash, refHash] : [videoHash],
      };
      const outbound = checkOutboundAccess(deps.projects, deps.globalConfig, input.projectId, binding, scope);
      const srcWav = path.join(workDir, "src.wav");
      const prep = await extractCleanWavForSts({ videoAbsPath: source, outputWavAbsPath: srcWav });
      if (!prep.ok) return { ok: false, message: prep.message };
      const service = { baseUrl: creds.view.baseUrl, apiKey: creds.apiKey, modelId: binding.modelId };
      checkOutboundAccess(deps.projects, deps.globalConfig, input.projectId, binding, scope, outbound);
      const wavDigest = sha256FileSyncChunked(srcWav);
      const proof = protocol === "sts-seedvc-worker" ? await probeSeedVcCapabilities(service, fetcher) : null;
      return await runPaidMediaTool({
        ...deps, projectId: input.projectId, shot, capability: "sts", ...binding, creds,
        outbound, assetIds: [charAsset.id], extraDigests: [wavDigest],
        inputSha256: createHash("sha256").update(JSON.stringify([videoTake.id, videoHash, refHash, charAsset.id, voiceId, protocol, binding.modelId])).digest("hex"),
        note: `镜头「${shot.title}」STS 换声`, files: [vAbs, ...(refAudioAbs ? [refAudioAbs] : [])],
        assertCurrent: (current, selected) => {
          if (sha256FileSyncChunked(srcWav) !== wavDigest) throw new Error("提取的音频已改变，请重新确认。");
          if (proof) assertSeedVcCapability(proof, service);
          if (resolveActiveVisualTake(selected, current.takes)?.id !== videoTake.id ||
              sha256FileSyncChunked(vAbs) !== videoHash || (refAudioAbs && sha256FileSyncChunked(refAudioAbs) !== refHash) ||
              JSON.stringify(current.assets.find(a => a.id === charAsset?.id)) !== JSON.stringify(charAsset)) {
            throw new Error("视频或配音角色已变更，请重新确认。");
          }
        },
        execute: async (onReceipt, send) => {
          const swapped = await runStsVoiceSwapRequest({
            protocol, ...service, onReceipt, voiceId, refVoiceWavBytes,
            sourceWavBytes: readFileSync(srcWav),
          }, send);
          const swapAudioAbs = path.join(workDir, `swap.${swapped.ext}`);
          writeFileSync(swapAudioAbs, swapped.audioBytes);
          const muxOut = path.join(workDir, "out.mp4");
          const mux = await muxVoiceSwappedAudioLossless({ videoAbsPath: source, swappedAudioAbsPath: swapAudioAbs, outputVideoAbsPath: muxOut });
          if (!mux.ok || !mux.durationSec) throw new Error(mux.message);
          const duration = mux.durationSec;
          const saved = saveContentAddressedBytes(ws.dirPath, readFileSync(muxOut), "mp4", "sts_");
          return () => ({
            mediaPath: saved.mediaPath,
            takeId: insertCandidateTake(deps.projects, input.projectId, shot.id, "video", saved, `STS 换声: ${charAsset.name} · ${videoHash}`, `${creds.view.name} · ${binding.modelId}`, duration),
          });
        },
        message: "STS 换声视频已保存为候选，请对比后采用。",
      });
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : String(error) };
    } finally {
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
      const takeId = insertCandidateTake(deps.projects, input.projectId, shot.id, srcTake.kind === "video" ? "video" : "image", saved, `校色对齐基准: ${refShot.title}`, "FFmpeg 自动校色", srcTake.durationSec);
      return { ok: true, mediaPath: saved.mediaPath, takeId, workspace: deps.projects.openProject(input.projectId), message: `${res.message}。已保存为候选，请对比后采用。` };
    } finally {
      rmSync(tmpOut, { force: true });
    }
  });
  handlePaid(V3_IPC_CHANNELS.RETAKE_VIDEO_SEGMENT, async (input: Parameters<V3DesktopApiMethods["retakeVideoSegment"]>[0]) => {
    const step = input.retakeStep;
    if (step !== undefined && (!step || input.paperInk !== undefined || input.paperComparison !== undefined ||
        input.replacementFilePath !== undefined || !["pick", "view", "rank", "commit", "rehearse", "discard"].includes(step.kind)))
      return { ok: false, message: "请单独选择补片和原速范围。" };
    if (input.paperInk !== undefined || input.paperComparison !== undefined) return prepareInkCandidate(deps.projects, input);
    const ws = deps.projects.openProject(input.projectId);
    const shot = ws.shots.find((s) => s.id === input.shotId);
    if (!shot) return { ok: false, message: "镜头不存在" };
    const baseTake = resolveActiveVisualTake(shot, ws.takes);
    if (!baseTake || baseTake.kind !== "video") return { ok: false, message: "当前镜头缺少可局部替换的视频版本。" };
    if ((input.sourceTakeId !== undefined && input.sourceTakeId !== baseTake.id) ||
        (input.sourceDigest !== undefined && input.sourceDigest !== baseTake.mediaSha256))
      return { ok: false, message: "补拍底片已变化，请回到逐帧复核重新选择。" };
    const baseAbs = resolveConfinedMediaPath(ws.dirPath, baseTake.mediaPath);
    if (!baseAbs || !existsSync(baseAbs)) return { ok: false, message: "原视频文件不存在。" };
    const checkRetake = guardSegmentSource(deps.projects, ws, shot, baseTake, baseAbs, !!step);
    const key = JSON.stringify([ws.dirPath, input.projectId, shot.episodeId, shot.id, shot.updatedAt, baseTake.id, baseTake.mediaSha256, baseTake.candidateReview?.revision, input.inSec, input.outSec]);
    if (step && (input.sourceTakeId !== baseTake.id || input.sourceDigest !== baseTake.mediaSha256)) return { ok: false, message: "请重新确认底片版本。" };
    if (step?.kind === "view") return viewRetake(key, step);
    if (step?.kind === "rank") return rankRetake(key, step, shot, ws.shots);
    if (step?.kind === "rehearse" || step?.kind === "discard") return rehearseRetakes(key, step, deps.projects, ws, shot, baseTake, baseAbs, input.inSec, input.outSec, checkRetake);
    if (step?.kind === "pick") {
      const pick = step.source ? undefined : await showOpen({ title: "选择用于局部补拍替换的视频片段", filters: [{ name: "视频", extensions: ["mp4", "mov", "webm", "mkv"] }], properties: ["openFile"] });
      if (!step.source && (!pick || pick.canceled || !pick.filePaths[0])) return { ok: false, message: "已取消选择替换片段" };
      checkRetake();
      const binding = bindRetakeSource(deps.projects, ws, shot, baseTake, step.source ? { source: step.source } : { file: pick!.filePaths[0]! });
      const choice = await pickRetake(key, binding.file, baseAbs, input.inSec, input.outSec, binding);
      checkRetake();
      return choice;
    }
    const patch = step?.kind === "commit" ? consumeRetake(key, step, shot) :
      input.replacementFilePath ? guardLegacyPatch(deps.projects, ws, input.replacementFilePath) : null;
    if (!patch) return { ok: false, message: "请先选择补片并明确原速取窗。" };
    const tmpOut = path.join(tmpdir(), `aivora-retake-out-${randomUUID().slice(0, 8)}.mp4`);
    try {
      checkRetake();
      const res = await spliceVideoSegmentRetake({ baseVideoAbsPath: baseAbs, ...patch, inSec: input.inSec, outSec: input.outSec, outputAbsPath: tmpOut });
      if (!res.ok) return { ok: false, message: res.message };
      checkRetake();
      patch.verify?.();
      const saved = saveContentAddressedBytes(ws.dirPath, readFileSync(tmpOut), "mp4", "retake_");
      const takeId = insertCandidateTake(deps.projects, input.projectId, shot.id, "video", saved, retakeNote(`局部补拍 · 底片 V${baseTake.versionNumber} · ${patch.evidence}${res.message}`, input.projectId, baseTake, saved.mediaSha256, patch.origin), "FFmpeg 无损帧级拼接", res.totalDurationSec);
      return { ok: true, mediaPath: saved.mediaPath, takeId, workspace: deps.projects.openProject(input.projectId), message: `${res.message}。已保存为候选，请对比后采用。` };
    } finally {
      rmSync(tmpOut, { force: true });
    }
  });
  handlePaid(V3_IPC_CHANNELS.INPAINT_FIRST_FRAME, async (input: { projectId: string; shotId: string } & Parameters<typeof prepareMaskedEdit>[0]) => {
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
    if (shot.locked || isEpisodeFrozen(ws, shot.episodeId) || !creds.view.models.includes(binding.modelId))
      return { ok: false, message: "请先确认分集和镜头未锁定，并刷新生图模型目录。" };
    checkEditOrigin(ws, shot, imgTake);
    const edit = prepareMaskedEdit(input, imgAbs, imgTake);
    const { imageBytes, maskBytes, sourceHash } = edit;
    const extraDigests = [maskBytes, Buffer.from(input.prompt)].map(b => createHash("sha256").update(b).digest("hex"));
    const outbound = checkOutboundAccess(deps.projects, deps.globalConfig, input.projectId, binding,
      { kinds: ["text", "image"], paths: [imgTake.mediaPath], digests: [sourceHash, ...extraDigests] });
    const approvedCatalog = gptCatalogEvidence(snap, binding, "image");
    const approval = await confirmMaskedEdit(deps.getWindow(), shot, creds.view, binding.modelId, edit);
    if (!approval)
      return { ok: false, message: "已取消，未发送重绘请求。" };
    return runPaidMediaTool({
      ...deps, projectId: input.projectId, shot, capability: "image", ...binding, creds,
      outbound, extraDigests, maskedEdit: true,
      inputSha256: createHash("sha256").update(`${imgTake.id}|${input.prompt}`).digest("hex"), // Preserve legacy pending-order guard.
      note: `镜头「${shot.title}」蒙版重绘`, files: [imgAbs],
      assertCurrent: (current, selected) => {
        checkEditOrigin(current, selected, imgTake);
        if (approvedCatalog !== gptCatalogEvidence(deps.globalConfig.getSnapshot(), binding, "image")) throw Error("重绘模型目录已变化，请重新确认。");
        if (Date.now() >= approval.deadline) throw new Error("重绘确认已过期，未发送。");
        if (current.dirPath !== ws.dirPath || isEpisodeFrozen(current, selected.episodeId) ||
            sha256FileSyncChunked(imgAbs) !== sourceHash || resolveConfirmedFirstFrameTake(selected, current.takes)?.id !== imgTake.id) throw new Error("首帧已变化，请重新确认。");
      },
      execute: async (onReceipt, send) => {
        const res = await runMaskedImageInpaintRequest({
          baseUrl: creds.view.baseUrl, apiKey: creds.apiKey, modelId: binding.modelId,
          imageBytes, maskBytes, editSize: approval.size, prompt: input.prompt, onReceipt,
        }, send);
        const fresh = deps.projects.openProject(input.projectId);
        if (fresh.dirPath !== ws.dirPath || isEpisodeFrozen(fresh, shot.episodeId) ||
            !fresh.shots.some(s => s.id === shot.id && !s.locked && s.episodeId === shot.episodeId))
          throw new Error("分集或镜头已变更，不能写入候选。");
        const saved = saveContentAddressedBytes(ws.dirPath, edit.composite(res.imageBytes), res.ext, "inpaint_");
        return () => ({
          mediaPath: saved.mediaPath,
          takeId: insertCandidateTake(deps.projects, input.projectId, shot.id, "image", saved, `蒙版重绘: ${input.prompt}`, creds.view.name, null),
        });
      },
      message: "局部重绘已保存为首帧候选，请对比后采用。",
    });
  });
  handle(V3_IPC_CHANNELS.EXPORT_JIANYING_DRAFT, async (input: { projectId: string; episodeId: string; outputDir?: string }) => {
    const ws = deps.projects.openProject(input.projectId);
    let outDir = input.outputDir;
    if (!outDir) {
      const pick = await showOpen({ title: "选择剪映草稿输出文件夹", properties: ["openDirectory", "createDirectory"] });
      if (pick.canceled || !pick.filePaths[0]) return { ok: false, message: "已取消导出" };
      outDir = path.join(pick.filePaths[0], `AIVORA_${ws.project.name}_${input.episodeId.slice(-6)}`);
    }
    const clock = await prepareJianyingClock(deps.projects, input);
    const current = clock.workspace;
    const problem = deps.projects.withProjectDb(input.projectId, db =>
      exportVisualReviewProblem(current, current.dirPath, input.episodeId, { db, requireExplicitTimedReviews: true }),
    );
    if (problem) return { ok: false, message: problem };
    const res = exportJianyingDraftBundle({ workspace: current, clock, episodeId: input.episodeId, outputDir: outDir });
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
