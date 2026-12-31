import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  isSpeechBindingCurrent,
  isVoiceBindingCurrent,
  prepareSpeechEvidenceBinding,
  prepareVoiceBinding,
  type SpeechBindingSelector,
  type VoiceSelector,
} from "../core";
import type { MediaTools, ResolveMedia } from "../media";
import {
  executeGoogleSpeech,
  prepareGoogleSpeechRequest,
  type ProviderScope,
  type Target,
} from "../providers";
import { digest } from "../providers/contracts";
import {
  executeTranscription,
  prepareTranscription,
  readApprovedSpeechAudio,
  TRANSCRIBE_MODEL,
  type TranscriptionCapability,
} from "../speech-align";
import { ticksToSeconds } from "../timeline";
import { authorizeCloudRequest, resolveActiveCapability, routeSeal, guardedTransport, type CloudGatewayContext } from "./cloud-gateway";
import type { Snapshot } from "./contracts";
import type { StagedReceiptPayload } from "./receipt-ingestor";

/**
 * Generates character-bound AI speech WAV via Google TTS under R3 3-tier Grant-Only budget reservation
 * and stages `voice-candidate` into `runtime.v4.sqlite`.
 * Automatically binds the speaking character's locked `CharacterVoiceProfile` when present.
 */
export async function dispatchCloudCharacterVoice(
  ctx: CloudGatewayContext,
  snapshot: Snapshot,
  selector: VoiceSelector,
  options: { voice?: string; style?: string; singleRequestOverrideId?: string } = {},
): Promise<{ requestId: string; receiptId: string; voice: string }> {
  const now = () => (ctx.now ?? Date.now)();
  const binding = prepareVoiceBinding(snapshot, selector);
  const { capability } = resolveActiveCapability(ctx, "voice");
  const seal = routeSeal(ctx,"voice");

  const lockedProfile = snapshot.project.characterVoices?.find((p) => p.entityId === binding.speakerId);
  const voice = options.voice?.trim() || lockedProfile?.voiceName?.trim() || "";
  if (!voice || (lockedProfile?.voiceName && lockedProfile.voiceName.trim() !== voice))
    throw Error("请先为当前说话人明确绑定可用声线，禁止自动换声。");
  // prepareGoogleSpeechRequest rejects an unavailable choice before authorization.
  const style = options.style?.trim() || lockedProfile?.stylePrompt?.trim() || "自然清晰影视对白，准确还原角色情绪";

  const target: Target = {
    projectId: binding.projectId,
    targetId: binding.selector.beatId,
    revision: binding.bindingId,
  };
  const prepared = prepareGoogleSpeechRequest(
    capability,
    target,
    ctx.single?.attemptId ?? randomUUID(),
    { text: binding.spokenText, voice, style },
    now(),
  );

  const auth = authorizeCloudRequest(ctx,
    prepared,
    "voice",
    { maxInputChars: binding.spokenText.length + style.length },
    { now: now(), ...(options.singleRequestOverrideId ? { singleRequestOverrideId: options.singleRequestOverrideId } : {}) },
    seal,
  );

  const transport = guardedTransport(ctx,"voice",seal,auth.credit.expiresAt);
  const result = await executeGoogleSpeech(prepared, {
    ledger: ctx.runtimeStore.ledger,
    approval: auth.approval,
    verifyCreditOnly: () => auth.credit,
    resolveCredential: (s: ProviderScope) => ctx.providerSettings.resolveCredentialForScope({
      provider: s.provider ?? "google",
      accountId: s.accountId,
      credentialRevision: s.credentialRevision,
      billingScope: s.billingScope,
      remoteProjectId: s.remoteProjectId,
    }),
    currentCapability: () => capability,
    currentTarget: (id: string) => (id === binding.selector.beatId && isVoiceBindingCurrent(snapshot, binding) ? target : null),
    transport,
    timeoutMs: 45_000,
    now,
  });

  if (result.kind !== "candidate") {
    throw new Error("角色配音返回时台词依据已变化，未采用该结果。");
  }
  const audio = result.candidate;
  if (audio.bytes.byteLength > 16 * 1024 * 1024 || digest(audio.bytes) !== audio.digest) {
    throw new Error("供应商返回 WAV 字节摘要或大小校验失败。");
  }
  const ledgerReceipt = ctx.runtimeStore.ledger.find(prepared.id);
  if (!ledgerReceipt) throw new Error("配音请求缺少全局账本记录。");

  await mkdir(ctx.stagingRoot, { recursive: true });
  const stagedPath = join(ctx.stagingRoot, `voice-${prepared.id}.wav`);
  await writeFile(stagedPath, audio.bytes);

  const payload: StagedReceiptPayload = {
    kind: "voice-candidate",
    binding,
    model: prepared.scope.model,
    voice,
    style,
    sampleRate: audio.sampleRate,
    sampleCount: audio.sampleCount,
    responseId: result.responseId,
    ledgerReceipt: {
      request_id: ledgerReceipt.request_id,
      response_id: ledgerReceipt.response_id,
      target_revision: ledgerReceipt.target_revision,
      state: ledgerReceipt.state,
      model: ledgerReceipt.model,
      model_version: ledgerReceipt.model_version,
    },
  };
  const receipt = ctx.runtimeStore.stageCompletedReceipt({
    requestId: prepared.id,
    responseId: result.responseId,
    projectId: snapshot.project.id,
    task: "voice",
    targetId: binding.selector.beatId,
    basis: { shotId: binding.selector.shotId, beatId: binding.selector.beatId, speakerId: binding.speakerId, voice },
    payload,
    mediaPath: stagedPath,
    mediaSha256: audio.digest,
    now: now(),
  });
  return { requestId: prepared.id, receiptId: receipt.receiptId, voice };
}

/**
 * Dispatches verbatim word-timestamp ASR (`gemini-transcribe-1`) on an approved short WAV clip
 * under R3 3-tier Grant-Only budget reservation and stages `speech-evidence` into `runtime.v4.sqlite`.
 */
export async function dispatchCloudSpeechAlignment(
  ctx: CloudGatewayContext,
  snapshot: Snapshot,
  resolveMedia: ResolveMedia,
  tools: MediaTools,
  selector: SpeechBindingSelector,
  options: { diarization?: boolean; singleRequestOverrideId?: string } = {},
): Promise<{ requestId: string; receiptId: string }> {
  const now = () => (ctx.now ?? Date.now)();
  const binding = prepareSpeechEvidenceBinding(snapshot, selector);
  const { scope, capability } = resolveActiveCapability(ctx, "speech-alignment");
  const seal = routeSeal(ctx,"speech-alignment");
  if ((scope.provider ?? "google") !== "google" || scope.model !== TRANSCRIBE_MODEL) {
    throw new Error(`云端语音词级对齐路由须选择已验证模型 ${TRANSCRIBE_MODEL}。`);
  }
  const transcriptionScope: ProviderScope = { ...scope, modelVersion: TRANSCRIBE_MODEL };
  const cap: TranscriptionCapability = {
    scope: transcriptionScope,
    task: "transcription",
    sourceUrl: "https://ai.google.dev/api",
    status: "verified",
    checkedAt: capability.checkedAt,
    expiresAt: capability.expiresAt,
    wordTimestamps: true,
    diarization: true,
  };

  const wavPath = await resolveMedia(binding.voiceAssetId);
  const approvedAudio = await readApprovedSpeechAudio(wavPath, binding.voiceSha256, tools);
  const target: Target = {
    projectId: binding.projectId,
    targetId: binding.lineId,
    revision: binding.bindingId,
  };
  const prepared = prepareTranscription(cap, target, ctx.single?.attemptId ?? randomUUID(), {
    audio: approvedAudio,
    placement: binding.placement,
    expectedTurns: binding.expectedTurns,
    diarization: options.diarization ?? binding.expectedTurns.length > 1,
    languageCodes: [binding.language],
  }, now());

  const auth = authorizeCloudRequest(ctx,
    prepared.request,
    "speech-alignment",
    { durationSec: Math.max(1, Math.ceil(ticksToSeconds(approvedAudio.durationTick))) },
    { now: now(), ...(options.singleRequestOverrideId ? { singleRequestOverrideId: options.singleRequestOverrideId } : {}) },
    seal,
  );

  const transport = guardedTransport(ctx,"speech-alignment",seal,auth.credit.expiresAt);
  const result = await executeTranscription(prepared, {
    ledger: ctx.runtimeStore.ledger,
    approval: auth.approval,
    verifyCreditOnly: () => auth.credit,
    resolveCredential: (s: ProviderScope) => ctx.providerSettings.resolveCredentialForScope({
      provider: s.provider ?? "google",
      accountId: s.accountId,
      credentialRevision: s.credentialRevision,
      billingScope: s.billingScope,
      remoteProjectId: s.remoteProjectId,
    }),
    currentCapability: () => cap,
    currentTarget: (id: string) => (id === binding.lineId && isSpeechBindingCurrent(snapshot, binding) ? target : null),
    currentBasis: () => isSpeechBindingCurrent(snapshot, binding),
    transport,
    timeoutMs: 45_000,
    now,
  });

  const ledgerReceipt = ctx.runtimeStore.ledger.find(prepared.request.id);
  if (!ledgerReceipt) throw new Error("ASR 请求缺少全局账本记录。");

  const payload: StagedReceiptPayload = {
    kind: "speech-evidence",
    binding,
    transcription: result,
    ledgerReceipt: {
      request_id: ledgerReceipt.request_id,
      response_id: ledgerReceipt.response_id,
      target_revision: ledgerReceipt.target_revision,
      state: ledgerReceipt.state,
      model: ledgerReceipt.model,
      model_version: ledgerReceipt.model_version,
    },
  };
  const receipt = ctx.runtimeStore.stageCompletedReceipt({
    requestId: prepared.request.id,
    responseId: result.responseId,
    projectId: snapshot.project.id,
    task: "speech-alignment",
    targetId: binding.lineId,
    basis: { lineId: binding.lineId, language: binding.language, audioSha256: binding.voiceSha256 },
    payload,
    now: now(),
  });
  return { requestId: prepared.request.id, receiptId: receipt.receiptId };
}
