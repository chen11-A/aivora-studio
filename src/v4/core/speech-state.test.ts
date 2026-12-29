import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createProject, openProject, prepareSpeechEvidenceBinding, suggestSpeechCue,
  type ProjectAsset, type ProjectCommand, type ProjectRepository, type SpeechEvidenceBinding, type SpeechLedgerReceipt } from "./index";
import { trimClip, type TimelineDocument } from "../timeline";
import { importMedia } from "../media";
import { runMedia } from "../media/process";
import { parseSpeechEvidence, readApprovedSpeechAudio, prepareTranscription, executeTranscription, TRANSCRIBE_MODEL,
  type TranscriptionResult, type TranscriptionCapability } from "../speech-align";
import { DispatchLedger, type PreparedRequest, type CreditEvidence } from "../providers";
import type { SubtitleDocument } from "../subtitles";
const text = "甲：你好世界。";
const tools = { ffmpegPath: process.env.AIVORA_FFMPEG_PATH || process.env.FFMPEG_PATH || "ffmpeg",
  ffprobePath: process.env.AIVORA_FFPROBE_PATH || process.env.FFPROBE_PATH || "ffprobe" };
const empty: TimelineDocument = { version: 1, frameRate: { num: 30, den: 1 }, width: 320, height: 180, tracks: [] };
const hash = (str: string) => createHash("sha256").update(str).digest("hex");

describe("F10/14 independently persisted speech alignment evidence", () => {
  let root: string, dir: string, repo: ProjectRepository<TimelineDocument>, serial: number;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "aivora-speech-state-")); dir = join(root, "project");
    repo = createProject(dir, { title: "fixture", scriptText: text,
      episodes: [{ id: "e", title: "第一集" }, { id: "e2", title: "第二集" }], timeline: empty });
    serial = 0;
  });
  afterEach(() => { repo.close(); rmSync(root, { recursive: true, force: true }); });
  function run(command: ProjectCommand<TimelineDocument>) {
    return repo.execute({ operationId: `op-${++serial}`, expectedRevision: repo.snapshot().revision, command });
  }
  function reopen() { repo.close(); repo = openProject(dir); }
  function videoFixture(): ProjectAsset {
    const bytes = Buffer.from("video metadata fixture"), sha256 = createHash("sha256").update(bytes).digest("hex");
    const asset: ProjectAsset = { id: sha256, kind: "video", name: "fixture", relativePath: `media/${sha256}.mp4`,
      sha256, byteLength: bytes.length, durationTick: 480_000 };
    mkdirSync(join(dir, "media"), { recursive: true }); writeFileSync(join(dir, asset.relativePath), bytes);
    run({ type: "addAsset", asset }); return asset;
  }
  async function seed() {
    const scriptRevision = repo.snapshot().film.scriptRevision;
    const video = videoFixture();
    const path = join(root, "actual isolated voice.wav");
    // Non-speech diagnostic silence. Provider output below is a deliberately injected protocol fixture.
    await runMedia(tools.ffmpegPath, ["-v", "error", "-f", "lavfi", "-i", "anullsrc=r=24000:cl=mono", "-t", "1", "-c:a", "pcm_s16le", path]);
    const imported = await importMedia(path, dir, tools);
    const { id, kind, name, relativePath, sha256, byteLength, durationTick } = imported;
    const voice: ProjectAsset = { id, kind, name, relativePath, sha256, byteLength, durationTick };
    run({ type: "addAsset", asset: voice });
    run({ type: "setFilmOutline", outline: { id: "o", scriptRevision,
      scenes: [{ id: "s", episodeId: "e", title: "场景" }], entities: [{ id: "actor", kind: "character", name: "甲" }],
      beats: [{ id: "beat", sceneId: "s", kind: "dialogue", text: "你好世界。", speakerId: "actor", sourceStart: 0, sourceEnd: text.length }] } });
    run({ type: "addDirectorProposal", proposal: { id: "p", scriptRevision, outlineId: "o",
      shots: [{ id: "shot", sceneId: "s", title: "对白", beatIds: ["beat"],
        lines: [{ beatId: "beat", speakerId: "actor", text: "你好世界。" }], durationTick: 480_000, referenceEntityIds: ["actor"] }] } });
    run({ type: "adoptDirectorProposal", proposalId: "p" });
    const take = { id: "take", shotId: "shot", assetId: video.id, scriptRevision, outlineId: "o", proposalId: "p",
      referenceCandidateIds: [], sourceInTick: 0, sourceOutTick: 480_000 };
    run({ type: "addShotTake", take });
    const timeline: TimelineDocument = { ...empty, audioMode: "tracks", tracks: [
      { id: "v", kind: "video", clips: [{ id: "picture", shotId: "shot", takeId: "take", assetId: video.id,
        sourceInTick: 0, sourceOutTick: 480_000, timelineStartTick: 0 }] },
      { id: "voice", kind: "audio", clips: [{ id: "voice-clip", assetId: voice.id, sourceInTick: 0, sourceOutTick: 240_000, timelineStartTick: 8_000 }] },
    ] };
    run({ type: "adoptShotTake", takeId: take.id, timeline });
    const doc: SubtitleDocument = { version: 1, language: "zh", lines: [{ id: "line", beatId: "beat", shotId: "shot", takeId: "take",
      originClipId: "picture", videoAssetId: video.id, sourceInTick: 0, sourceOutTick: 480_000, sourceText: "你好世界。",
      variants: [{ language: "zh", text: "你好世界。", revision: 1, manual: true,
        voice: { assetId: voice.id, sourceInTick: 0, sourceOutTick: 240_000 } }] }] };
    run({ type: "setEpisodeSubtitles", episodeId: "e", document: doc });
    const binding = prepareSpeechEvidenceBinding(repo.snapshot(), { lineId: "line", language: "zh", audioClipId: "voice-clip" });
    return { take, voice, video, timeline, doc, binding };
  }
  function raw(textValue = "你好世界。", partial = false) {
    return { id: "interactions/observed", model: TRANSCRIBE_MODEL, status: "completed", steps: [{ type: "model_output", content: [{
      type: "text", text: textValue, annotations: [
        { type: "word_info", text: "你好", speaker: "spk:7", start_offset: "0.100s", end_offset: "0.400s" },
        { type: "word_info", text: "世界", speaker: "spk:7", ...(partial ? {} : { start_offset: "0.500s", end_offset: "0.900s" }) },
      ],
    }] }] };
  }
  function localResult(binding: SpeechEvidenceBinding, id: string, partial = false, kind: "candidate" | "stale" = "candidate") {
    const evidence = parseSpeechEvidence(raw("你好世界。", partial), { audioSha256: binding.voiceSha256,
      placement: binding.placement, sampleRate: 24_000, sampleCount: 24_000, requestedModel: TRANSCRIBE_MODEL,
      expectedTurns: binding.expectedTurns, diarizationRequested: true });
    const result: TranscriptionResult = { kind, requestId: hash(id), responseId: evidence.responseId, evidence };
    const receipt: SpeechLedgerReceipt = { request_id: result.requestId, target_revision: binding.bindingId, response_id: result.responseId,
      state: kind, model: TRANSCRIBE_MODEL, model_version: TRANSCRIBE_MODEL };
    return { result, receipt };
  }

  it("uses actual decoded WAV, official adapter and injected transport + real global ledger receipt, SQLite evidence reopen and review only", async () => {
    const { binding, voice } = await seed();
    expect(binding.placement).toEqual({ timelineStartTick: 8000, clipDurationTick: 240_000, sourceInTick: 0 });
    expect(binding.expectedTurns).toEqual([{ lineId: "line", characterId: "actor", text: "你好世界。" }]);
    const audio = await readApprovedSpeechAudio(repo.resolveAssetPath(voice.id), voice.sha256, tools);
    const now = 123_000;
    const cap: TranscriptionCapability = { scope: { provider: "google", accountId: "fixture-account", credentialRevision: "fixture-key",
      billingScope: "fixture-bill", remoteProjectId: "fixture-project", model: TRANSCRIBE_MODEL, modelVersion: TRANSCRIBE_MODEL, apiVersion: "v1beta" },
      task: "transcription", sourceUrl: "https://aistudio.google.com/docs/transcribe",
      status: "verified", checkedAt: now - 1, expiresAt: now + 1000, wordTimestamps: true, diarization: true };
    const target = { projectId: binding.projectId, targetId: binding.lineId, revision: binding.bindingId };
    const prepared = prepareTranscription(cap, target, "fixture-asr", { audio, placement: binding.placement,
      expectedTurns: binding.expectedTurns, diarization: true, languageCodes: ["zh"] }, now);
    const ledger = new DispatchLedger(join(root, "fixture-global.sqlite"));
    try {
      const proof = (request: PreparedRequest): CreditEvidence => ({ requestId: request.id, billingScope: cap.scope.billingScope,
        proofId: "fixture-only-credit-proof", availableMicrosUsd: 100, boundMicrosUsd: 80,
        expiresAt: now + 1000, funding: "provider-enforced-credits-only" });
      let calls = 0;
      const result = await executeTranscription(prepared, { ledger, currentCapability: () => cap, currentTarget: () => target,
        currentBasis: () => true, approval: { requestId: prepared.request.id, maxMicrosUsd: 80, expiresAt: now + 1000 },
        verifyCreditOnly: proof, resolveCredential: () => "fixture-only-key",
        transport: async () => { calls++; return Response.json(raw()); }, now: () => now, timeoutMs: 1000 });
      expect(calls).toBe(1); // injected transport, no real remote call
      const receipt = ledger.find(result.requestId)!;
      expect(receipt.state).toBe("candidate");
      const before = repo.snapshot();
      const saved = repo.saveSpeechEvidence(binding, result, receipt);
      expect(saved).toMatchObject({ status: "current", review: "unreviewed", evidenceOnly: true, result: { evidence: { speakerIdentity: "unverified" } } });
      expect(repo.snapshot()).toEqual(before);
      reopen(); expect(repo.listSpeechEvidence()).toEqual([saved]);
      expect(repo.saveSpeechEvidence(binding, result, receipt)).toEqual(saved);
      const cue = repo.suggestStoredSpeechCue(saved.recordId, { wordIndexes: [0, 1], characterId: "actor" });
      expect(cue).toMatchObject({ review: "suggestion-only", observedSpeakerLabel: "spk:7", startTick: 32_000, endTick: 224_000,
        recognizedWords: ["你好", "世界"] });
      expect(repo.snapshot()).toEqual(before);
      expect(() => suggestSpeechCue(saved, repo.snapshot(), { wordIndexes: [0], characterId: "spk:7" })).toThrow("不可自动映射");
    } finally { ledger.close(); }
  }, 30_000);

  it("rejects unrelated ledger receipt, wrong source/coordinate evidence and same request rewrite without editing manual subtitles", async () => {
    const { binding } = await seed();
    const { result, receipt } = localResult(binding, "result");
    const before = repo.snapshot();
    expect(() => repo.saveSpeechEvidence(binding, result, { ...receipt, target_revision: "other" })).toThrow("账本回执");
    expect(() => repo.saveSpeechEvidence(binding, { ...result, evidence: { ...result.evidence, audioSha256: "0".repeat(64) } }, receipt)).toThrow("原声");
    const forged = structuredClone(result);
    const words = forged.evidence.words.map((word, index) => index ? word : { ...word, startTick: 1 });
    expect(() => repo.saveSpeechEvidence(binding, { ...forged, evidence: { ...forged.evidence, words } }, receipt)).toThrow("字词时间");
    const stored = repo.saveSpeechEvidence(binding, result, receipt);
    expect(() => repo.saveSpeechEvidence(binding, { ...result, evidence: { ...result.evidence, uncertainty: ["rewritten"] } }, receipt)).toThrow("已绑定");
    expect(repo.listSpeechEvidence()).toEqual([stored]);
    expect(repo.snapshot()).toEqual(before);
  });

  it("trim, language, take and voice changes produce stale evidence and late return stays unreviewed", async () => {
    const { binding, doc, timeline, take, voice } = await seed();
    const before = repo.snapshot();
    const { result, receipt } = localResult(binding, "current");
    const current = repo.saveSpeechEvidence(binding, result, receipt);
    const trimmed = trimClip(timeline, "v", "picture", 8000, 480000);
    run({ type: "replaceTimeline", timeline: trimmed });
    expect(repo.listSpeechEvidence()[0]?.status).toBe("stale");
    expect(() => suggestSpeechCue(current, repo.snapshot(), { wordIndexes: [0], characterId: "actor" })).toThrow("已过期");
    const late = localResult(binding, "late", false, "stale");
    expect(repo.saveSpeechEvidence(binding, late.result, late.receipt).status).toBe("stale");
    reopen(); expect(repo.listSpeechEvidence().map((entry) => entry.status)).toEqual(["stale", "stale"]);
    const undoTrim = repo.undo(repo.snapshot().revision, "undo-trim");
    expect(undoTrim.timeline).toEqual(before.timeline);
    expect(repo.listSpeechEvidence()[0]?.status).toBe("current");
    expect(repo.listSpeechEvidence()[1]?.status).toBe("stale");
    const newLanguage = { ...doc, language: "en", lines: doc.lines.map((line) => ({
      ...line, variants: [...line.variants, { ...line.variants[0]!, language: "en", text: "Hello world", revision: 0 }],
    })) };
    run({ type: "setEpisodeSubtitles", episodeId: "e", document: newLanguage });
    expect(repo.listSpeechEvidence()[0]?.status).toBe("stale");
    repo.undo(repo.snapshot().revision, "undo-language");
    run({ type: "addShotTake", take: { ...take, id: "take2" } });
    run({ type: "adoptShotTake", takeId: "take2" });
    expect(repo.listSpeechEvidence()[0]?.status).toBe("stale");
    repo.undo(repo.snapshot().revision, "undo-take");
    const path = repo.resolveAssetPath(voice.id);
    writeFileSync(path, Buffer.alloc(voice.byteLength, 5));
    expect(repo.listSpeechEvidence()[0]?.status).toBe("stale");
    expect(() => repo.suggestStoredSpeechCue(current.recordId, { wordIndexes: [0], characterId: "actor" })).toThrow("已过期");
    const corrupt = localResult(binding, "corrupt");
    expect(() => repo.saveSpeechEvidence(binding, corrupt.result, corrupt.receipt)).toThrow("无法核实");
  });

  it("partial timing remains unreviewed, no invented gap timestamps or manual overwrite", async () => {
    const { binding, doc } = await seed();
    const { result, receipt } = localResult(binding, "partial", true);
    const saved = repo.saveSpeechEvidence(binding, result, receipt);
    expect(saved.result.evidence.timingStatus).toBe("partial");
    expect(saved.result.evidence.words[1]?.startTick).toBeNull();
    expect(() => suggestSpeechCue(saved, repo.snapshot(), { wordIndexes: [0, 1], characterId: "actor" })).toThrow("无真实时间");
    expect(suggestSpeechCue(saved, repo.snapshot(), { wordIndexes: [0], characterId: "actor" }).review).toBe("suggestion-only");
    expect(repo.snapshot().production.subtitleDocuments[0]?.document).toEqual(doc);
  });
});
