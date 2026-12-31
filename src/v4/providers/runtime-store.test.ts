import {fixtureGrant} from "./funding-test-fixture";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createProject, openProject } from "../core";
import type { MediaTools } from "../media";
import type { TimelineDocument } from "../timeline";
import { ingestProjectReceipts } from "../app/receipt-ingestor";
import { ProviderSettingsStore } from "../app/provider-settings";
import { prepareRequest, type ModelCapability, type ProviderScope } from "./contracts";
import { RuntimeStore, quoteMaxCostCeiling } from "./runtime-store";

vi.mock("electron", () => ({
  safeStorage: {
    isEncryptionAvailable: () => false,
    getSelectedStorageBackend: () => "basic_text",
    encryptString: () => Buffer.from(""),
    decryptString: () => "",
  },
}));

const tools: MediaTools = {
  ffmpegPath: process.env.AIVORA_V4_FFMPEG ?? "ffmpeg",
  ffprobePath: process.env.AIVORA_V4_FFPROBE ?? "ffprobe",
};

const emptyTimeline: TimelineDocument = {
  version: 1,
  frameRate: { num: 30, den: 1 },
  width: 640,
  height: 360,
  audioMode: "native",
  tracks: [{ id: "video-main", kind: "video", clips: [] }],
};

function buildPreparedDirectorRequest(scope: ProviderScope, projectId: string) {
  const now = 1_800_000_000_000;
  const capability: ModelCapability = {
    scope,
    task: "director",
    sourceUrl: "https://ai.google.dev/api",
    checkedAt: now - 1000,
    expiresAt: now + 60_000,
    status: "verified",
  };
  return prepareRequest(
    capability,
    { projectId, targetId: "outline-1", revision: "rev-1" },
    "attempt-1",
    { task: "director", prompt: "分析故事节拍", schema: { type: "object" }, maxOutputTokens: 2048 },
    now,
  );
}

describe("RuntimeStore single-DB WAL ledger, R3 3-tier grant-only guardrail, and crash-safe receipt replay", () => {
  it("enforces Tier 3 block under grant-only mode, Tier 2 deterministic max cost ceiling across projects, retired model rejection, and 429 Retry-After cooldown", async () => {
    const dir = await mkdtemp(join(tmpdir(), "aivora-v4-runtime-"));
    try {
      let verified=false;
      const store = new RuntimeStore(join(dir, "runtime.v4.sqlite"),(scope,ts)=>verified?fixtureGrant(scope,ts):null);
      const now = 1_800_000_000_000;

      // Retired / shutting-down models never receive a cost ceiling quote.
      expect(quoteMaxCostCeiling("openai", "sora-2", "video", {}, now)).toBeNull();
      expect(quoteMaxCostCeiling("openai", "tts-1-hd", "voice", {}, now)).toBeNull();
      expect(quoteMaxCostCeiling("openai", "whisper-1", "speech-alignment", {}, now)).toBeNull();
      expect(quoteMaxCostCeiling("google", "unknown-unpriced-model", "director", {}, now)).toBeNull();

      const baseScope: ProviderScope & { readonly provider: "google" } = {
        provider: "google",
        accountId: "acc-1",
        credentialRevision: "cred-1",
        billingScope: "google:proj-grant",
        remoteProjectId: "proj-grant",
        model: "gemini-2.5-flash",
        modelVersion: "001",
        apiVersion: "v1beta",
      };

      store.saveAccount({
        scope: baseScope,
        label: "Google 账号",
        fundingTier: "tier3_unverified",
        grantCeilingMicrosUsd: 0,
        keyCipher: "cipher-1",
        models: [{ id: "gemini-2.5-flash", version: "001", methods: ["generateContent"], status: "listed-only" }],
      });

      const reqProjectA = buildPreparedDirectorRequest(baseScope, "project-A");
      // Tier 3 is hard-blocked when grantOnlyMode = true.
      expect(() => store.authorizeRequest(reqProjectA, "director", {}, { now })).toThrow(/Tier 3/);

      // Upgrade to Tier 2 isolated grant with $0.0200 ceiling (20,000 micros).
      store.setAccountFundingPolicy("acc-1", "tier2_isolated_grant", 20_000, "google:proj-grant");
      expect(()=>store.authorizeRequest(reqProjectA,"director",{},{now})).toThrow(/独立/);
      verified=true;
      const authA = store.authorizeRequest(reqProjectA, "director", { maxInputChars: 4000, maxOutputTokens: 2048 }, { now });
      expect(authA.quote).not.toBeNull();
      expect(authA.credit.boundMicrosUsd).toBeGreaterThan(0);
      expect(authA.credit.boundMicrosUsd).toBeLessThanOrEqual(20_000);

      // Reserve in single-DB WAL ledger; second concurrent project sharing billingScope sees reduced remaining ceiling!
      store.ledger.reserve(reqProjectA, authA.credit);
      const reqProjectB = buildPreparedDirectorRequest(baseScope, "project-B");
      const reqProjectC = buildPreparedDirectorRequest({ ...baseScope, modelVersion: "002" }, "project-C");
      const authB = store.authorizeRequest(reqProjectB, "director", { maxInputChars: 4000, maxOutputTokens: 2048 }, { now });
      store.ledger.reserve(reqProjectB, authB.credit);
      expect(() => store.authorizeRequest(reqProjectC, "director", { maxInputChars: 4000, maxOutputTokens: 2048 }, { now }))
        .toThrow(/隔离赠金余额不足/);

      // Reopening RuntimeStore preserves held reservations (never refunds on restart).
      store.close();
      const reopened = new RuntimeStore(join(dir, "runtime.v4.sqlite"));
      expect(reopened.ledger.scopeUsage("google:proj-grant").heldMicrosUsd)
        .toBe(authA.credit.boundMicrosUsd + authB.credit.boundMicrosUsd);

      // 429 Retry-After cooldown blocks blind retries without switching models.
      const rate = reopened.classifyAndRecordRateLimit("acc-1", "12", '{"error":"rate limit exceeded"}', now);
      expect(rate.kind).toBe("rpm_or_tpm");
      expect(rate.retryAfterMs).toBe(12_000);
      expect(() => reopened.authorizeRequest(reqProjectC, "director", {}, { now: now + 5_000 })).toThrow(/限流/);
      reopened.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("cancels delayed Account A discovery when Account A is removed or replaced before response arrives (F12 gate)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "aivora-v4-f12-race-"));
    try {
      const runtime = new RuntimeStore(join(dir, "runtime.v4.sqlite"));
      let releaseFetchA!: () => void;
      const fetchAGate = new Promise<void>((resolve) => { releaseFetchA = resolve; });
      const settings = new ProviderSettingsStore(runtime, {
        secureStorageAvailable: () => true,
        encryptSecret: (plain) => `enc:${plain}`,
        decryptSecret: (cipher) => cipher.replace(/^enc:/, ""),
        transport: async (url, init) => {
          const headers = init.headers as Record<string, string>;
          if (headers["x-goog-api-key"] === "key-A") {
            await fetchAGate;
            return new Response(JSON.stringify({
              models: [
                { name: "models/gemini-2.5-flash", version: "001", supportedGenerationMethods: ["generateContent"] },
                { name: "models/gemini-1.5-pro", version: "001" },
              ],
            }), { status: 200 });
          }
          return new Response(JSON.stringify({
            object: "list",
            data: [
              { id: "gpt-4.1-mini", object: "model" },
              { id: "sora-2", object: "model" },
              { id: "tts-1", object: "model" },
              { id: "whisper-1", object: "model" },
            ],
          }), { status: 200 });
        },
      });

      const withA = await settings.request({ kind: "saveProviderAccount", provider: "google", label: "账号 A", apiKey: "key-A" });
      const accountAId = withA.accounts[0]!.scope.accountId;
      const withAB = await settings.request({
        kind: "saveProviderAccount",
        provider: "openai",
        label: "账号 B",
        apiKey: "key-B",
        remoteProjectId: "proj-B",
      });
      const accountBId = withAB.accounts.find((a) => a.label === "账号 B")!.scope.accountId;

      // Start delayed discovery on Account A, then remove Account A and discover + route Account B while A is still in flight!
      const pendingDiscoveryA = settings.request({ kind: "discoverProviderModels", accountId: accountAId });
      await settings.request({ kind: "removeProviderAccount", accountId: accountAId });
      const discoveredB = await settings.request({ kind: "discoverProviderModels", accountId: accountBId });
      const bModels = discoveredB.accounts.find((a) => a.scope.accountId === accountBId)!.models.map((m) => m.id);
      expect(bModels).toEqual(["gpt-4.1-mini"]); // sora-2, tts-1, whisper-1 filtered out!
      await settings.request({ kind: "chooseProviderRoute", task: "director", accountId: accountBId, modelId: "gpt-4.1-mini" });

      releaseFetchA();
      await expect(pendingDiscoveryA).rejects.toThrow(/账户已变化/);

      const finalView = await settings.request({ kind: "providerSettings" });
      expect(finalView.accounts.map((a) => a.scope.accountId)).toEqual([accountBId]);
      expect(finalView.routes).toEqual([
        expect.objectContaining({ task: "director", accountId: accountBId, modelId: "gpt-4.1-mini" }),
      ]);
      runtime.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("stages returned video receipts in runtime.v4.sqlite and replays them idempotently into project.v4.sqlite after project close/reopen", async () => {
    const dir = await mkdtemp(join(tmpdir(), "aivora-v4-receipt-replay-"));
    try {
      const runtime = new RuntimeStore(join(dir, "runtime.v4.sqlite"));
      const projectDir = join(dir, "project");
      const mediaStaging = join(dir, "returned.mp4");
      execFileSync(tools.ffmpegPath, [
        "-v", "error", "-f", "lavfi", "-i", "color=c=green:s=160x90:r=30:d=1",
        "-c:v", "libx264", "-threads", "1", "-pix_fmt", "yuv420p", mediaStaging,
      ]);
      const mediaSha256 = createHash("sha256").update(await readFile(mediaStaging)).digest("hex");

      let repo = createProject(projectDir, {
        title: "断电恢复回执认领",
        timeline: emptyTimeline,
        episodes: [{ id: "ep-1", title: "第 1 集" }],
      });
      const projectId = repo.snapshot().project.id;
      let snap = repo.execute({
        expectedRevision: repo.snapshot().revision,
        operationId: "op-script",
        command: { type: "editScript", scriptText: "阿宁推门走进书店。" },
      });
      snap = repo.execute({
        expectedRevision: snap.revision,
        operationId: "op-outline",
        command: {
          type: "setFilmOutline",
          outline: {
            id: "outline-1",
            scriptRevision: snap.film.scriptRevision,
            scenes: [{ id: "sc-1", episodeId: "ep-1", title: "书店" }],
            entities: [{ id: "ch-1", kind: "character", name: "阿宁" }],
            beats: [{ id: "bt-1", sceneId: "sc-1", kind: "action", text: "阿宁推门走进书店。", sourceStart: 0, sourceEnd: 9, characterIds: ["ch-1"] }],
          },
        },
      });
      snap = repo.execute({
        expectedRevision: snap.revision,
        operationId: "op-proposal",
        command: {
          type: "addDirectorProposal",
          proposal: {
            id: "prop-1",
            scriptRevision: snap.film.scriptRevision,
            outlineId: "outline-1",
            shots: [{ id: "shot-1", sceneId: "sc-1", title: "推门", beatIds: ["bt-1"], lines: [], durationTick: 240_000, referenceEntityIds: ["ch-1"] }],
          },
        },
      });
      snap = repo.execute({
        expectedRevision: snap.revision,
        operationId: "op-adopt-prop",
        command: { type: "adoptDirectorProposal", proposalId: "prop-1" },
      });

      // Simulate project closed BEFORE remote video completes!
      const scriptRevision = snap.film.scriptRevision;
      repo.close();

      runtime.stageCompletedReceipt({
        requestId: "req-video-1",
        responseId: "remote-resp-1",
        projectId,
        task: "video",
        targetId: "shot-1",
        basis: { shotId: "shot-1", scriptRevision, outlineId: "outline-1", proposalId: "prop-1", referenceCandidateIds: [] },
        payload: {
          kind: "video-candidate",
          jobId: "job-video-1",
          basis: { shotId: "shot-1", scriptRevision, outlineId: "outline-1", proposalId: "prop-1", referenceCandidateIds: [] },
        },
        mediaPath: mediaStaging,
        mediaSha256,
      });

      expect(runtime.listUnclaimedReceipts(projectId)).toHaveLength(1);

      // Reopen project and replay unclaimed receipts twice to prove idempotence!
      repo = openProject(projectDir);
      const unclaimed = runtime.listUnclaimedReceipts(projectId);
      const claimedFirst = await ingestProjectReceipts(repo, unclaimed, tools);
      expect(claimedFirst).toEqual([unclaimed[0]!.receiptId]);
      const claimedSecond = await ingestProjectReceipts(repo, unclaimed, tools);
      expect(claimedSecond).toEqual([unclaimed[0]!.receiptId]);
      for (const id of claimedSecond) runtime.markReceiptClaimed(id);
      expect(runtime.listUnclaimedReceipts(projectId)).toHaveLength(0);

      const finalSnap = repo.snapshot();
      expect(finalSnap.production.takes).toHaveLength(1);
      expect(finalSnap.production.takes[0]!.shotId).toBe("shot-1");
      // Returned take enters candidate inbox ONLY, never auto-adopted!
      expect(finalSnap.production.takeSelections).toEqual([]);
      expect(finalSnap.canUndo).toBe(true);
      repo.close();
      runtime.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
