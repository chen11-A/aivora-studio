import {fixtureGrant} from "../providers/funding-test-fixture";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { dispatchCloudCharacterVoice } from "../app/cloud-audio-gateway";
import {
  dispatchCloudVisionObservation,
  revisionCardFromObservation,
} from "../app/cloud-vision-gateway";
import { ProviderSettingsStore } from "../app/provider-settings";
import { ingestProjectReceipts } from "../app/receipt-ingestor";
import { compileRevisionCommand } from "../app/worker-edits";
import { createProject, openProject } from "../core";
import { importMedia, type MediaTools } from "../media";
import { runMedia } from "../media/process";
import { startLoopbackMcpHttpServer } from "../mcp/http";
import { createObservationEvidence } from "../observations";
import { RuntimeStore } from "../providers";
import { prepareProseOutline } from "../story";
import { compileTimeline, secondsToTicks, type TimelineDocument } from "../timeline";
import { alignTranscriptLocallyByEnergy, extractClipMonoWav } from "./local-align";

const tools: MediaTools = { ffmpegPath: "ffmpeg", ffprobePath: "ffprobe" };
const emptyTimeline = (): TimelineDocument => ({
  version: 1,
  frameRate: { num: 30, den: 1 },
  width: 640,
  height: 360,
  audioMode: "native",
  tracks: [{ id: "video-main", kind: "video", clips: [] }],
});

const tempDirs: string[] = [];
async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function buildPcm16MonoWav(sampleRate: number, samples: Int16Array): Buffer {
  const dataBytes = samples.length * 2;
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + dataBytes, 4);
  header.write("WAVE", 8, "ascii");
  header.write("fmt ", 12, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(dataBytes, 40);
  const body = Buffer.alloc(dataBytes);
  for (let i = 0; i < samples.length; i++) body.writeInt16LE(samples[i]!, i * 2);
  return Buffer.concat([header, body]);
}

describe("R3 Step 4: Character Voice TTS, Local Forced Alignment Degradation, VLM Cache & Late-Return Safety, and Loopback HTTP MCP + Live Sync", () => {
  it("F10: binds locked CharacterVoiceProfile in Google TTS, extracts 24kHz mono WAV subrange, aligns voiced audio, and degrades low-SNR audio honestly", async () => {
    const root = await makeTempDir("aivora-f10-");

    // 1. Synthesize a 2.0s 24kHz WAV with clear pulsed speech islands separated by quiet floor -> high confidence!
    const sr = 24000;
    const pulsed = new Int16Array(sr * 2);
    for (let i = 0; i < pulsed.length; i++) {
      const sec = i / sr;
      const inSyllable = (sec >= 0.15 && sec <= 0.55) || (sec >= 0.65 && sec <= 1.10) || (sec >= 1.25 && sec <= 1.75);
      pulsed[i] = inSyllable ? Math.round(Math.sin(2 * Math.PI * 220 * sec) * 14000) : 40;
    }
    const voicedWav = join(root, "voiced.wav");
    await writeFile(voicedWav, buildPcm16MonoWav(sr, pulsed));

    const aligned = await alignTranscriptLocallyByEnergy(voicedWav, "雨大了先喝茶", {
      timelineStartTick: 0,
      clipDurationTick: secondsToTicks(2),
    });
    expect(aligned.degradedToLineLevel).toBe(false);
    expect(aligned.confidence).toBeGreaterThanOrEqual(0.65);
    expect(aligned.tokens.map((t) => t.text).join("")).toBe("雨大了先喝茶");

    // Non-ASR operation: a 44.1 kHz source has exact half-second boundaries.
    const rate = 44100, native = new Int16Array(rate);
    for (let n = Math.round(rate * .6); n < Math.round(rate * .85); n++) native[n] = 12000;
    const nativeWav = join(root, "native-44k.wav");
    await writeFile(nativeWav, buildPcm16MonoWav(rate, native));
    const span = { sourceInTick: 0, timelineStartTick: 240000, clipDurationTick: 120000 };
    expect((await alignTranscriptLocallyByEnergy(nativeWav, "Go now.", span)).tokens).toEqual([]);
    const placed = await alignTranscriptLocallyByEnergy(nativeWav, "Go now.", { ...span, sourceInTick: 120000 });
    expect(placed.tokens.map(t => t.text)).toEqual(["Go", "now"]);
    expect(placed.tokens.every(t => t.timelineStartTick >= 264000 && t.timelineEndTick <= 324000 && t.timelineEndTick > t.timelineStartTick)).toBe(true);
    await expect(alignTranscriptLocallyByEnergy(nativeWav, "Go.", { ...span, sourceInTick: 1 })).rejects.toThrow("整数样本");

    // 2. Synthesize near-silent / uniform low-SNR noise WAV -> MUST degrade to line-level (`degradedToLineLevel: true`), never fabricating word highlights!
    const noisy = new Int16Array(sr * 2).fill(80);
    const silentWav = join(root, "silent.wav");
    await writeFile(silentWav, buildPcm16MonoWav(sr, noisy));
    const degraded = await alignTranscriptLocallyByEnergy(silentWav, "雨大了先喝茶", {
      timelineStartTick: 0,
      clipDurationTick: secondsToTicks(2),
    });
    expect(degraded.degradedToLineLevel).toBe(true);
    expect(degraded.tokens).toHaveLength(0);
    expect(degraded.reason).toContain("不伪造逐字高亮");

    // 3. Extract mono 24kHz WAV subrange [0.5s, 1.5s] from an AV clip via FFmpeg.
    const avPath = join(root, "av.mp4");
    await runMedia(tools.ffmpegPath, [
      "-hide_banner", "-y",
      "-f", "lavfi", "-i", "color=c=0x223344:s=320x180:r=30:d=2",
      "-i", voicedWav,
      "-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac", "-shortest", avPath,
    ]);
    const extracted = await extractClipMonoWav(avPath, secondsToTicks(0.5), secondsToTicks(1.5), join(root, "sub.wav"), tools);
    expect(extracted.sampleRate).toBe(24000);
    expect(extracted.durationTick).toBe(secondsToTicks(1));

    // 4. Character-bound Google TTS locks `CharacterVoiceProfile` ("Aoede") under Tier 2 Grant-Only reservation!
    const runtimeStore = new RuntimeStore(join(root, "runtime.v4.sqlite"),fixtureGrant);
    const providerSettings = new ProviderSettingsStore(runtimeStore, {
      secureStorageAvailable: () => true,
      encryptSecret: (p: string) => `enc:${p}`,
      decryptSecret: (c: string) => c.replace(/^enc:/, ""),
      transport: async () => Response.json({
        models: [{ name: "models/gemini-3.8-flash-tts", version: "3.8", supportedGenerationMethods: ["generateContent"] }],
      }),
    });
    const saved = await providerSettings.request({
      kind: "saveProviderAccount",
      provider: "google",
      label: "Google TTS Grant",
      remoteProjectId: "tts-proj",
      apiKey: "AIzaFakeTtsKey",
    });
    const accountId = saved.accounts[0]!.scope.accountId;
    await providerSettings.request({ kind: "discoverProviderModels", accountId });
    await providerSettings.request({ kind: "chooseProviderRoute", task: "voice", accountId, modelId: "gemini-3.8-flash-tts" });
    await providerSettings.request({
      kind: "setAccountFundingPolicy",
      accountId,
      fundingTier: "tier2_isolated_grant",
      grantCeilingMicrosUsd: 3_000_000,
      billingScope: "tts-grant-scope",
    });

    const repo = createProject(join(root, "proj"), {
      title: "配音工程",
      timeline: emptyTimeline(),
      episodes: [{ id: "ep-1", title: "第 1 集" }],
    }, (tl) => { compileTimeline(tl); });
    let snap = repo.execute({
      expectedRevision: repo.snapshot().revision,
      operationId: randomUUID(),
      command: { type: "editScript", scriptText: "林晚：外头雨大了。" },
    });
    let seq = 0;
    const { outline } = prepareProseOutline(snap.project.scriptText, snap.film.scriptRevision, "ep-1", () => `v-${++seq}`);
    snap = repo.execute({ expectedRevision: snap.revision, operationId: randomUUID(), command: { type: "setFilmOutline", outline } });
    const linWan = outline.entities.find((e) => e.name === "林晚")!;
    snap = repo.execute({
      expectedRevision: snap.revision,
      operationId: randomUUID(),
      command: {
        type: "setCharacterVoice",
        profile: { entityId: linWan.id, voiceName: "Aoede", stylePrompt: "温润沉静女声", audioOwnership: "external_dry_dialogue" },
      },
    });
    const propCmd = await compileRevisionCommand(repo, snap, { type: "proposeDirector" });
    snap = repo.execute({ expectedRevision: snap.revision, operationId: randomUUID(), command: propCmd });
    const prop = snap.film.proposals.at(-1)!;
    snap = repo.execute({ expectedRevision: snap.revision, operationId: randomUUID(), command: { type: "adoptDirectorProposal", proposalId: prop.id } });

    // Unavailable explicit or locked voices must never reach the authorization or transport.
    const authorize = vi.spyOn(runtimeStore, "authorizeRequest");
    const blockedTransport = vi.fn(async () => { throw new Error("unexpected transport"); });
    const ctx = { runtimeStore, providerSettings, stagingRoot: join(root, "stage"), transport: blockedTransport };
    const selector = { shotId: prop.shots[0]!.id, beatId: prop.shots[0]!.lines[0]!.beatId };
    const unavailable = "UnavailableVoice";
    const locked = { ...snap, project: { ...snap.project, characterVoices: snap.project.characterVoices!.map(p => ({ ...p, voiceName: unavailable })) } };
    for (const [state, options] of [[snap, { voice: unavailable }], [locked, {}]] as const) {
      await expect(dispatchCloudCharacterVoice(ctx, state, selector, options)).rejects.toThrow(/声线/);
      expect(authorize).not.toHaveBeenCalled();
      expect(blockedTransport).not.toHaveBeenCalled();
    }
    authorize.mockRestore();
    const ttsWav = buildPcm16MonoWav(24000, pulsed.subarray(0, 24000));
    const ttsOut = await dispatchCloudCharacterVoice(
      {
        runtimeStore,
        providerSettings,
        stagingRoot: join(root, "stage"),
        transport: async (_url, init) => {
          const body = JSON.parse(String(init.body));
          // Confirm character's locked voice "Aoede" was automatically bound!
          expect(JSON.stringify(body)).toContain("Aoede");
          return Response.json({
            id: "resp-tts-1",
            model: "gemini-3.8-flash-tts",
            status: "completed",
            steps: [{
              type: "model_output",
              content: [{ type: "audio", mime_type: "audio/wav", data: ttsWav.toString("base64") }],
            }],
          });
        },
      },
      snap,
      { shotId: prop.shots[0]!.id, beatId: prop.shots[0]!.lines[0]!.beatId },
    );
    expect(ttsOut.voice).toBe("Aoede");
    const unclaimed = runtimeStore.listUnclaimedReceipts(snap.project.id);
    expect(unclaimed).toHaveLength(1);
    const claimed = await ingestProjectReceipts(repo, unclaimed, tools);
    expect(claimed).toHaveLength(1);
    const voiceCandidates = repo.listGeneratedVoiceCandidates();
    expect(voiceCandidates).toHaveLength(1);
    expect(voiceCandidates[0]?.voice).toBe("Aoede");
    expect(voiceCandidates[0]?.status).toBe("current");
    repo.close();
    runtimeStore.close();
  });

  it("F08: caches VLM observations by (mediaSha256, range, purpose), prevents late A→B take observation pollution, and generates v1 DirectorRevisionCards", async () => {
    const root = await makeTempDir("aivora-f08-");
    const clipA = join(root, "takeA.mp4");
    const clipB = join(root, "takeB.mp4");
    await runMedia(tools.ffmpegPath, ["-hide_banner", "-y", "-f", "lavfi", "-i", "color=c=0x1d4ed8:s=320x180:r=30:d=1", "-c:v", "libx264", "-preset", "ultrafast", clipA]);
    await runMedia(tools.ffmpegPath, ["-hide_banner", "-y", "-f", "lavfi", "-i", "color=c=0x15803d:s=320x180:r=30:d=1", "-c:v", "libx264", "-preset", "ultrafast", clipB]);

    const runtimeStore = new RuntimeStore(join(root, "runtime.v4.sqlite"),fixtureGrant);
    const providerSettings = new ProviderSettingsStore(runtimeStore, {
      secureStorageAvailable: () => true,
      encryptSecret: (p: string) => `enc:${p}`,
      decryptSecret: (c: string) => c.replace(/^enc:/, ""),
      transport: async () => Response.json({
        object: "list",
        data: [{ id: "gpt-4.1-mini", object: "model" }],
      }),
    });
    const saved = await providerSettings.request({
      kind: "saveProviderAccount",
      provider: "openai",
      label: "OpenAI Vision Grant",
      remoteProjectId: "proj_openai_1",
      apiKey: "sk-fake-openai-grant",
    });
    const accountId = saved.accounts[0]!.scope.accountId;
    await providerSettings.request({ kind: "discoverProviderModels", accountId });
    await providerSettings.request({ kind: "chooseProviderRoute", task: "vision", accountId, modelId: "gpt-4.1-mini" });
    await providerSettings.request({
      kind: "setAccountFundingPolicy",
      accountId,
      fundingTier: "tier2_isolated_grant",
      grantCeilingMicrosUsd: 4_000_000,
      billingScope: "openai-grant-1",
    });

    const repo = createProject(join(root, "proj"), {
      title: "VLM 审片工程",
      timeline: emptyTimeline(),
      episodes: [{ id: "ep-1", title: "第 1 集" }],
    }, (tl) => { compileTimeline(tl); });
    let snap = repo.execute({
      expectedRevision: repo.snapshot().revision,
      operationId: randomUUID(),
      command: { type: "editScript", scriptText: "林晚推门走进晚照书店。" },
    });
    let seq = 0;
    const { outline } = prepareProseOutline(snap.project.scriptText, snap.film.scriptRevision, "ep-1", () => `obs-${++seq}`);
    snap = repo.execute({ expectedRevision: snap.revision, operationId: randomUUID(), command: { type: "setFilmOutline", outline } });
    snap = repo.execute({ expectedRevision: snap.revision, operationId: randomUUID(), command: await compileRevisionCommand(repo, snap, { type: "proposeDirector" }) });
    const prop = snap.film.proposals.at(-1)!;
    snap = repo.execute({ expectedRevision: snap.revision, operationId: randomUUID(), command: { type: "adoptDirectorProposal", proposalId: prop.id } });
    const shotId = prop.shots[0]!.id;

    const impA = await importMedia(clipA, repo.projectDir, tools);
    const impB = await importMedia(clipB, repo.projectDir, tools);
    const assetAId = "asset-a";
    const assetBId = "asset-b";
    snap = repo.execute({
      expectedRevision: snap.revision,
      operationId: randomUUID(),
      command: {
        type: "addAssets",
        assets: [
          { id: assetAId, kind: "video", name: "takeA.mp4", relativePath: impA.relativePath, sha256: impA.sha256, byteLength: impA.byteLength, durationTick: impA.durationTick },
          { id: assetBId, kind: "video", name: "takeB.mp4", relativePath: impB.relativePath, sha256: impB.sha256, byteLength: impB.byteLength, durationTick: impB.durationTick },
        ],
      },
    });
    // Adopt Take A first
    snap = repo.execute({ expectedRevision: snap.revision, operationId: randomUUID(), command: await compileRevisionCommand(repo, snap, { type: "assignVideo", shotId, assetId: assetAId }) });
    const takeA = snap.production.takes.find((t) => t.assetId === assetAId)!;

    const obsDir = join(root, "obs-a");
    const manifest = await createObservationEvidence(
      {
        projectId: snap.project.id,
        revision: snap.revision,
        purpose: "take-review",
        targets: [{
          takeId: takeA.id,
          shotId,
          assetId: assetAId,
          sha256: impA.sha256,
          byteLength: impA.byteLength,
          role: "adopted",
          sourceInTick: takeA.sourceInTick,
          sourceOutTick: takeA.sourceOutTick,
        }],
      },
      (id) => repo.resolveAssetPath(id),
      obsDir,
      tools,
    );
    const approval = {
      projectId: snap.project.id,
      basisDigest: manifest.basisDigest,
      evidenceDigest: manifest.evidenceDigest,
      selection: { kind: "frames" as const, frameIds: [manifest.frames[0]!.id] },
    };

    let httpCalls = 0;
    const visionTransport = async (): Promise<Response> => {
      httpCalls += 1;
      return Response.json({
        id: "resp_vlm_1",
        model: "gpt-4.1-mini",
        status: "completed",
        output: [{
          type: "message",
          role: "assistant",
          status: "completed",
          content: [{
            type: "output_text",
            text: JSON.stringify({
              outcome: "findings",
              findings: [{
                kind: "suggestion",
                text: "人物服装袖口颜色偏移，建议锁定母版定妆图重拍。",
                frameIds: [manifest.frames[0]!.id],
                confidence: 0.88,
              }],
            }),
          }],
        }],
      });
    };

    const first = await dispatchCloudVisionObservation(
      { runtimeStore, providerSettings, stagingRoot: join(root, "stage"), transport: visionTransport },
      snap,
      obsDir,
      manifest,
      approval,
      repo.listObservations(),
    );
    expect(first.cached).toBe(false);
    expect(httpCalls).toBe(1);

    // Before Take A's VLM observation is replayed into the project, user switches shot to Take B!
    snap = repo.execute({ expectedRevision: snap.revision, operationId: randomUUID(), command: await compileRevisionCommand(repo, snap, { type: "assignVideo", shotId, assetId: assetBId }) });
    const takeB = snap.production.takes.find((t) => t.assetId === assetBId)!;

    // Replay Take A's staged VLM receipt AFTER Take B is adopted:
    const unclaimed = runtimeStore.listUnclaimedReceipts(snap.project.id);
    await ingestProjectReceipts(repo, unclaimed, tools);
    for (const r of unclaimed) runtimeStore.markReceiptClaimed(r.receiptId);

    const afterSwitch = repo.snapshot();
    // Take B MUST remain adopted on shot and timeline!
    expect(afterSwitch.production.takeSelections.find((s) => s.shotId === shotId)?.takeId).toBe(takeB.id);
    const storedObs = repo.listObservations();
    expect(storedObs).toHaveLength(1);
    // And Take A's late observation MUST be marked stale rather than pretending to describe Take B!
    expect(storedObs[0]?.record.status).toBe("stale");

    // Calling dispatchCloudVisionObservation again on identical `(mediaSha256, range, purpose)` hits cache with ZERO new HTTP calls!
    const second = await dispatchCloudVisionObservation(
      { runtimeStore, providerSettings, stagingRoot: join(root, "stage"), transport: visionTransport },
      afterSwitch,
      obsDir,
      manifest,
      approval,
      storedObs,
    );
    expect(second.cached).toBe(true);
    expect(httpCalls).toBe(1);

    // Convert VLM finding into a versioned v1 DirectorRevisionCard!
    const card = revisionCardFromObservation(shotId, storedObs[0]!.record, 0);
    expect(card.templateVersion).toBe("v1");
    expect(card.category).toBe("consistency");
    expect(card.observationRecordId).toBe(storedObs[0]!.record.recordId);

    repo.close();
    runtimeStore.close();
  });

  it("F14: enforces 127.0.0.1 Bearer + Origin/Host guards on HTTP MCP, supports revoke & redo, and increments SQLite dataVersion for Desktop live sync", async () => {
    const root = await makeTempDir("aivora-f14-");
    const projectDir = join(root, "proj");
    const desktopRepo = createProject(projectDir, {
      title: "桌面主连接",
      timeline: emptyTimeline(),
      episodes: [{ id: "ep-1", title: "第 1 集" }],
    }, (tl) => { compileTimeline(tl); });
    const initialDv = desktopRepo.dataVersion();
    const projectId = desktopRepo.snapshot().project.id;

    // Open a second repository connection representing the external local MCP process!
    const mcpRepo = openProject<TimelineDocument>(projectDir, (tl) => { compileTimeline(tl); });
    const server = await startLoopbackMcpHttpServer({
      repo: mcpRepo,
      projectId,
      allowEdits: true,
      bearerToken: "secret-mcp-token-123",
    });

    try {
      // 1. Missing Bearer token -> 401
      const noAuth = await fetch(`${server.origin}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
      });
      expect(noAuth.status).toBe(401);

      // 2. Browser Origin header -> 403 (anti-CSRF / anti-DNS-rebinding)
      const withOrigin = await fetch(`${server.origin}/mcp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${server.bearerToken}`,
          Origin: "https://evil.example",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
      });
      expect(withOrigin.status).toBe(403);

      // 3. Authenticated initialize + notifications/initialized + prepare_edit + apply_edit + undo + redo
      const rpc = async (body: unknown) => {
        const res = await fetch(`${server.origin}/mcp`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${server.bearerToken}`,
          },
          body: JSON.stringify(body),
        });
        expect([200, 202]).toContain(res.status);
        return res.status === 202 ? null : (await res.json() as { result?: { structuredContent?: Record<string, unknown> } });
      };

      await rpc({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "local-agent", version: "1.0" } },
      });
      await rpc({ jsonrpc: "2.0", method: "notifications/initialized" });

      const prep = await rpc({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "prepare_edit",
          arguments: { projectId, expectedRevision: 0, command: { type: "renameProject", title: "MCP 外部协同改名" } },
        },
      });
      const prepId = String(prep?.result?.structuredContent?.preparationId);
      await rpc({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "apply_edit", arguments: { projectId, expectedRevision: 0, preparationId: prepId } },
      });

      // Desktop's open SQLite connection immediately sees `dataVersion()` increment and updated title!
      expect(desktopRepo.dataVersion()).toBeGreaterThan(initialDv);
      expect(desktopRepo.snapshot().project.title).toBe("MCP 外部协同改名");

      // Undo & Redo over HTTP MCP
      const undoPrep = await rpc({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "prepare_edit", arguments: { projectId, expectedRevision: 1, command: { type: "undo" } } },
      });
      await rpc({
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: { name: "apply_edit", arguments: { projectId, expectedRevision: 1, preparationId: undoPrep?.result?.structuredContent?.preparationId } },
      });
      expect(desktopRepo.snapshot().project.title).toBe("桌面主连接");

      const redoPrep = await rpc({
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: { name: "prepare_edit", arguments: { projectId, expectedRevision: 2, command: { type: "redo" } } },
      });
      await rpc({
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: { name: "apply_edit", arguments: { projectId, expectedRevision: 2, preparationId: redoPrep?.result?.structuredContent?.preparationId } },
      });
      expect(desktopRepo.snapshot().project.title).toBe("MCP 外部协同改名");

      // 4. Instant scope revocation -> 403
      server.revoke();
      const afterRevoke = await fetch(`${server.origin}/mcp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${server.bearerToken}`,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 8, method: "ping" }),
      });
      expect(afterRevoke.status).toBe(403);
    } finally {
      await server.close();
      mcpRepo.close();
      desktopRepo.close();
    }
  });
});
