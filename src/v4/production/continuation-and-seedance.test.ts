import {fixtureGrant} from "../providers/funding-test-fixture";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { dispatchCloudVideoBatch, inspectBatchDispatchEligibility } from "../app/cloud-video-gateway";
import { ProviderSettingsStore } from "../app/provider-settings";
import { ingestProjectReceipts } from "../app/receipt-ingestor";
import { compileRevisionCommand } from "../app/worker-edits";
import { createProject } from "../core";
import { detectVideoSceneCuts, importMedia, type MediaTools } from "../media";
import { runMedia } from "../media/process";
import { prepareBatchReview } from "../production/batch-review";
import {
  classifyGenerationFailure,
  compilePartialReshootPlan,
  compileShotContinuationPlan,
} from "../production/continuation";
import {
  cancelSeedanceVideo,
  DispatchLedger,
  prepareSeedanceVideoRequest,
  resumeSeedanceVideo,
  RuntimeStore,
  submitSeedanceVideo,
  type ModelCapability,
  type Target,
} from "../providers";
import { prepareProseOutline } from "../story";
import { compileTimeline, type TimelineDocument } from "../timeline";

const tools: MediaTools = { ffmpegPath: "ffmpeg", ffprobePath: "ffprobe" };
const emptyTimeline = (): TimelineDocument => ({
  version: 1,
  frameRate: { num: 30, den: 1 },
  width: 1280,
  height: 720,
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

async function makeMultiSegmentVideo(path: string): Promise<void> {
  // 3 distinct 1-second 30fps segments: blue (0..29), red (30..59), green (60..89) -> hard cuts at frame 30 and 60!
  await runMedia(tools.ffmpegPath, [
    "-hide_banner", "-y",
    "-f", "lavfi", "-i", "color=c=0x1e3a8a:s=320x180:r=30:d=1",
    "-f", "lavfi", "-i", "color=c=0xb91c1c:s=320x180:r=30:d=1",
    "-f", "lavfi", "-i", "color=c=0x15803d:s=320x180:r=30:d=1",
    "-filter_complex", "[0:v][1:v][2:v]concat=n=3:v=1:a=0,format=yuv420p[v]",
    "-map", "[v]", "-c:v", "libx264", "-preset", "ultrafast", "-g", "30", path,
  ]);
}

async function makeColorPng(path: string, hex: string): Promise<void> {
  await runMedia(tools.ffmpegPath, [
    "-hide_banner", "-y", "-f", "lavfi", "-i", `color=c=${hex}:s=64x64:d=0.04`,
    "-frames:v", "1", path,
  ]);
}

describe("R3 Step 3: Volcengine Seedance Adapter, Continuation Compiler, Auto Cut Detection & Batch DAG", () => {
  it("F13: submits, polls, downloads without leaking auth headers, and cancels Volcengine Seedance v3 async tasks", async () => {
    const root = await makeTempDir("aivora-seedance-");
    const mp4Path = join(root, "sample.mp4");
    await makeMultiSegmentVideo(mp4Path);
    const mp4Bytes = await readFile(mp4Path);
    const pngPath = join(root, "first.png");
    await makeColorPng(pngPath, "0x336699");
    const pngBytes = await readFile(pngPath);

    const ledger = new DispatchLedger(join(root, "ledger.sqlite"));
    const now = 10_000;
    const capability: ModelCapability = {
      scope: {
        provider: "volcengine",
        accountId: "ark-acc-1",
        credentialRevision: "rev-1",
        billingScope: "volc-grant-1",
        remoteProjectId: "ep-volc-1",
        model: "doubao-seedance-1-5-pro-251215",
        modelVersion: "251215",
        apiVersion: "v3",
      },
      task: "video",
      sourceUrl: "https://www.volcengine.com/docs/82379",
      checkedAt: now - 100,
      expiresAt: now + 60_000,
      status: "verified",
      seedance: {
        modes: ["text", "first-frame", "first-last", "references"],
        resolutions: ["480p", "720p", "1080p"],
        maxDurationSec: 12,
      },
    };
    const target: Target = { projectId: "proj-1", targetId: "shot-1", revision: "rev-shot-1" };
    const prepared = prepareSeedanceVideoRequest(capability, target, "attempt-1", {
      mode: "first-frame",
      prompt: "林晚推开晚照书店木门",
      durationSeconds: 5,
      resolution: "720p",
      aspectRatio: "16:9",
      references: [{
        mimeType: "image/png",
        bytes: pngBytes,
        sha256: createHash("sha256").update(pngBytes).digest("hex"),
      }],
    }, now);

    const seenRequests: { url: string; method: string; auth: string | null }[] = [];
    let pollStep = 0;
    const transport = async (url: string, init: RequestInit): Promise<Response> => {
      const headers = new Headers(init.headers);
      seenRequests.push({ url, method: init.method ?? "GET", auth: headers.get("Authorization") });
      if (init.method === "POST" && url.endsWith("/contents/generations/tasks")) {
        return Response.json({ id: "cgt_20261230_001" });
      }
      if (init.method === "GET" && url.endsWith("/contents/generations/tasks/cgt_20261230_001")) {
        pollStep += 1;
        if (pollStep === 1) return Response.json({ id: "cgt_20261230_001", status: "running" });
        return Response.json({
          id: "cgt_20261230_001",
          status: "succeeded",
          content: { video_url: "https://cdn.volces-signed.example/video.mp4" },
        });
      }
      if (url === "https://cdn.volces-signed.example/video.mp4") {
        // Verify Authorization header is NEVER leaked to external CDN!
        expect(headers.get("Authorization")).toBeNull();
        return new Response(mp4Bytes, { status: 200, headers: { "content-type": "video/mp4" } });
      }
      if (init.method === "DELETE") {
        return new Response(null, { status: 204 });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const deps = {
      ledger,
      currentCapability: () => capability,
      currentTarget: () => target,
      approval: { requestId: prepared.id, maxMicrosUsd: 1_500_000, expiresAt: now + 60_000 },
      verifyCreditOnly: () => ({
        requestId: prepared.id,
        billingScope: "volc-grant-1",
        proofId: "proof-1",
        availableMicrosUsd: 5_000_000,
        boundMicrosUsd: 900_000,
        expiresAt: now + 60_000,
        funding: "provider-enforced-credits-only" as const,
      }),
      resolveCredential: () => "ark-secret-key",
      transport,
      timeoutMs: 10_000,
      now: () => now,
    };

    const submitted = await submitSeedanceVideo(prepared, deps);
    expect(submitted.kind).toBe("pending");
    expect(submitted.responseId).toBe("cgt_20261230_001");

    const running = await resumeSeedanceVideo(prepared.id, deps);
    expect(running.kind).toBe("pending");

    const finished = await resumeSeedanceVideo(prepared.id, deps);
    expect(finished.kind).toBe("candidate");
    if (finished.kind === "candidate") {
      expect(finished.candidate.bytes.byteLength).toBe(mp4Bytes.byteLength);
    }

    // Also verify remote DELETE cancellation on a second queued task.
    const prepared2 = prepareSeedanceVideoRequest(capability, target, "attempt-2", {
      mode: "text",
      prompt: "雨夜街景",
      durationSeconds: 4,
      resolution: "720p",
      aspectRatio: "16:9",
      references: [],
    }, now);
    const deps2 = {
      ...deps,
      approval: { requestId: prepared2.id, maxMicrosUsd: 1_500_000, expiresAt: now + 60_000 },
      verifyCreditOnly: () => ({
        requestId: prepared2.id,
        billingScope: "volc-grant-1",
        proofId: "proof-2",
        availableMicrosUsd: 5_000_000,
        boundMicrosUsd: 720_000,
        expiresAt: now + 60_000,
        funding: "provider-enforced-credits-only" as const,
      }),
    };
    await submitSeedanceVideo(prepared2, deps2);
    const cancelled = await cancelSeedanceVideo(prepared2.id, deps2);
    expect(cancelled.kind).toBe("cancelled");
    expect(seenRequests.some((r) => r.method === "DELETE")).toBe(true);
    ledger.close();
  });

  it("F06: detects exact scene cuts via FFmpeg scdet and enforces manualReviewed on ShotGroup registration", async () => {
    const root = await makeTempDir("aivora-scdet-");
    const multiPath = join(root, "multi.mp4");
    await makeMultiSegmentVideo(multiPath);

    const repo = createProject(join(root, "proj"), {
      title: "多镜头切分测试",
      timeline: emptyTimeline(),
      episodes: [{ id: "ep-1", title: "第 1 集" }],
    }, (tl) => { compileTimeline(tl); });

    let snap = repo.execute({
      expectedRevision: repo.snapshot().revision,
      operationId: randomUUID(),
      command: { type: "editScript", scriptText: "林晚：第一句。\n沈舟走到桌前。\n林晚：第三句。" },
    });
    let seq = 0;
    const { outline } = prepareProseOutline(snap.project.scriptText, snap.film.scriptRevision, "ep-1", () => `cut-${++seq}`);
    snap = repo.execute({ expectedRevision: snap.revision, operationId: randomUUID(), command: { type: "setFilmOutline", outline } });
    const propCmd = await compileRevisionCommand(repo, snap, { type: "proposeDirector" });
    snap = repo.execute({ expectedRevision: snap.revision, operationId: randomUUID(), command: propCmd });
    const prop = snap.film.proposals.at(-1)!;
    snap = repo.execute({ expectedRevision: snap.revision, operationId: randomUUID(), command: { type: "adoptDirectorProposal", proposalId: prop.id } });

    const imported = await importMedia(multiPath, repo.projectDir, tools);
    const assetId = randomUUID();
    snap = repo.execute({
      expectedRevision: snap.revision,
      operationId: randomUUID(),
      command: {
        type: "addAsset",
        asset: { id: assetId, kind: "video", name: "multi.mp4", relativePath: imported.relativePath, sha256: imported.sha256, byteLength: imported.byteLength, durationTick: imported.durationTick },
      },
    });

    const shotIds = prop.shots.map((s) => s.id);
    const detected = await detectVideoSceneCuts(
      repo.resolveAssetPath(assetId),
      snap.timeline.frameRate,
      imported.durationTick!,
      shotIds,
      tools,
    );
    expect(detected.cutFrames).toEqual([30, 60]);
    expect(detected.requiresHumanReview).toBe(true);
    expect(detected.suggestedSegments.map((s) => [s.startFrame, s.endFrame])).toEqual([
      [0, 30],
      [30, 60],
      [60, 90],
    ]);

    const regCmd = await compileRevisionCommand(repo, snap, {
      type: "registerShotGroup",
      assetId,
      rows: detected.suggestedSegments.map((s) => ({ shotId: s.shotId, startFrame: s.startFrame, endFrame: s.endFrame })),
      manualReviewed: true,
      boundarySource: "auto-detected-reviewed",
    });
    snap = repo.execute({ expectedRevision: snap.revision, operationId: randomUUID(), command: regCmd });
    expect(snap.production.takes).toHaveLength(3);
    expect(snap.production.takes[0]?.group?.boundarySource).toBe("auto-detected-reviewed");
    repo.close();
  });

  it("F06 & F05: compiles same-camera tail-frame relay, refuses unsupported partial reshoot honestly, and survives out-of-order 3-shot DAG return during middle-shot edit", async () => {
    const root = await makeTempDir("aivora-dag-");
    const clipPath = join(root, "clip.mp4");
    await makeMultiSegmentVideo(clipPath);
    const clipBytes = await readFile(clipPath);
    const refPath = join(root, "linwan.png");
    await makeColorPng(refPath, "0x446688");

    const runtimeStore = new RuntimeStore(join(root, "runtime.v4.sqlite"),fixtureGrant);
    try {
    const providerSettings = new ProviderSettingsStore(runtimeStore, {
      secureStorageAvailable: () => true,
      encryptSecret: (p: string) => `enc:${p}`,
      decryptSecret: (c: string) => c.replace(/^enc:/, ""),
      transport: async () => Response.json({
        data: [{ id: "doubao-seedance-1-5-pro-251215", object: "model" }],
      }),
    });
    const saved = await providerSettings.request({
      kind: "saveProviderAccount",
      provider: "volcengine",
      label: "Ark Grant",
      remoteProjectId: "ark-proj",
      apiKey: "ark-grant-key-123",
    });
    const accountId = saved.accounts[0]!.scope.accountId;
    await providerSettings.request({ kind: "discoverProviderModels", accountId });
    await providerSettings.request({ kind: "chooseProviderRoute", task: "video", accountId, modelId: "doubao-seedance-1-5-pro-251215" });
    await providerSettings.request({
      kind: "setAccountFundingPolicy",
      accountId,
      fundingTier: "tier2_isolated_grant",
      grantCeilingMicrosUsd: 10_000_000,
      billingScope: "ark-grant-scope",
    });

    const repo = createProject(join(root, "proj"), {
      title: "连戏与乱序回片测试",
      timeline: emptyTimeline(),
      episodes: [{ id: "ep-1", title: "第 1 集" }],
    }, (tl) => { compileTimeline(tl); });

    try {
    let snap = repo.execute({
      expectedRevision: repo.snapshot().revision,
      operationId: randomUUID(),
      command: {
        type: "editScript",
        scriptText: "第一场 晚照书店\n林晚：先核对古籍夹层。\n林晚走向书架取下古籍。\n林晚翻开书页露出夹层。\n第二场 雨夜巷口\n沈舟撑伞站在路灯下。",
      },
    });
    let seq = 0;
    const { outline: parsed } = prepareProseOutline(snap.project.scriptText, snap.film.scriptRevision, "ep-1", () => `s-${++seq}`);
    const outline = {...parsed, beats:parsed.beats.map(beat=>({...beat,separateShot:true}))};
    snap = repo.execute({ expectedRevision: snap.revision, operationId: randomUUID(), command: { type: "setFilmOutline", outline } });
    const linWan = outline.entities.find((e) => e.name === "林晚")!;
    const impRef = await importMedia(refPath, repo.projectDir, tools);
    const refAssetId = randomUUID();
    snap = repo.execute({
      expectedRevision: snap.revision,
      operationId: randomUUID(),
      command: { type: "addAsset", asset: { id: refAssetId, kind: "image", name: "linwan.png", relativePath: impRef.relativePath, sha256: impRef.sha256, byteLength: impRef.byteLength } },
    });
    const addCand = await compileRevisionCommand(repo, snap, { type: "addAssetCandidate", entityId: linWan.id, assetId: refAssetId, role: "primary" });
    snap = repo.execute({ expectedRevision: snap.revision, operationId: randomUUID(), command: addCand });
    snap = repo.execute({ expectedRevision: snap.revision, operationId: randomUUID(), command: { type: "adoptAssetCandidate", candidateId: snap.film.candidates[0]!.id } });

    const propCmd = await compileRevisionCommand(repo, snap, { type: "proposeDirector" });
    snap = repo.execute({ expectedRevision: snap.revision, operationId: randomUUID(), command: propCmd });
    const prop = snap.film.proposals.at(-1)!;
    snap = repo.execute({ expectedRevision: snap.revision, operationId: randomUUID(), command: { type: "adoptDirectorProposal", proposalId: prop.id } });

    // Failure classification covers all 5 R3 categories.
    expect(classifyGenerationFailure("前后镜头接缝跳切").category).toBe("seam");
    expect(classifyGenerationFailure("角色服装色板偏移").category).toBe("consistency");
    expect(classifyGenerationFailure("口型与配音不同步").category).toBe("audio");
    expect(classifyGenerationFailure("漏拍推门动作").category).toBe("semantic");
    expect(classifyGenerationFailure("HTTP 503 timeout").category).toBe("technical");

    // Partial reshoot MUST refuse honestly when capability lacks `first-last`.
    const textOnlyCap: ModelCapability = {
      scope: { provider: "volcengine", accountId, credentialRevision: "1", billingScope: "ark-grant-scope", remoteProjectId: "ark-proj", model: "doubao-seedance-1-5-pro-251215", modelVersion: "1", apiVersion: "v3" },
      task: "video",
      sourceUrl: "https://www.volcengine.com/docs/82379",
      checkedAt: Date.now() - 100,
      expiresAt: Date.now() + 60_000,
      status: "verified",
      seedance: { modes: ["text"], resolutions: ["720p"], maxDurationSec: 12 },
    };
    await expect(
      compilePartialReshootPlan(snap, { shotId: prop.shots[0]!.id, reshootMode: "seam-bridge" }, textOnlyCap, (id) => repo.resolveAssetPath(id), join(root, "stage"), tools),
    ).rejects.toThrow(/拒绝伪装/);

    // Batch eligibility check reports Tier 2 grant readiness and ceiling!
    const targetShots = ["林晚走向书架", "林晚翻开书页", "第二场"].map(prefix=>{
      const beat = outline.beats.find(b=>b.text.startsWith(prefix))!;
      return prop.shots.find(s=>s.beatIds.includes(beat.id))!;
    });
    expect(targetShots.map(s=>s.continuityMode)).toEqual(["camera-switch","same-camera","cross-scene"]);
    const baseReview = prepareBatchReview(snap, targetShots.map((s) => s.id));
    const eligible = inspectBatchDispatchEligibility(
      { runtimeStore, providerSettings, stagingRoot: join(root, "stage") },
      snap,
      baseReview,
    );
    expect(eligible.canDispatch).toBe(true);
    expect(eligible.funding).toBe("tier2_isolated_grant");
    expect(eligible.estimatedCeilingMicrosUsd).toBeGreaterThan(0);

    // Out-of-order 3-shot DAG: Cross-scene shot finishes FIRST while shot 1 takes 2 polls, and user adds a revision card on middle shot concurrently!
    let taskCounter = 0;
    const postBodies: string[] = [];
    const pollCounts = new Map<string, number>();
    const fakeTransport = async (url: string, init: RequestInit): Promise<Response> => {
      if (init.method === "POST") {
        postBodies.push(String(init.body));
        const id = `task_${++taskCounter}`;
        return Response.json({ id });
      }
      if (url.includes("/contents/generations/tasks/task_")) {
        const taskId = url.split("/").pop()!;
        const c = (pollCounts.get(taskId) ?? 0) + 1;
        pollCounts.set(taskId, c);
        // task_1 (upstream) finishes on poll 2; task_2 (cross-scene) finishes immediately on poll 1 (out-of-order!)
        if (taskId === "task_1" && c < 2) {
          return Response.json({ id: taskId, status: "running" });
        }
        return Response.json({
          id: taskId,
          status: "succeeded",
          content: { video_url: `https://cdn.volces-signed.example/${taskId}.mp4` },
        });
      }
      return new Response(clipBytes, { status: 200, headers: { "content-type": "video/mp4" } });
    };

    const batchPromise = dispatchCloudVideoBatch(
      { runtimeStore, providerSettings, stagingRoot: join(root, "stage"), transport: fakeTransport },
      snap,
      (id) => repo.resolveAssetPath(id),
      tools,
      targetShots.map((s) => s.id),
      { pollIntervalMs: 15, maxConcurrency: 2 },
    );

    // User edits middle shot (adding a DirectorRevisionCard) BEFORE batch finishes!
    repo.execute({
      expectedRevision: repo.snapshot().revision,
      operationId: randomUUID(),
      command: {
        type: "addDirectorRevisionCard",
        card: {
          id: "rev-card-mid",
          templateVersion: "v1",
          shotId: targetShots[1]!.id,
          category: "semantic",
          issueSummary: "书页夹层细节未突出",
          actionInstruction: "翻书时手指停在夹层信封上",
          createdAt: new Date().toISOString(),
        },
      },
    });

    const outcomes = await batchPromise;
    expect(outcomes).toHaveLength(3);
    const mid = targetShots[1]!.id;
    expect(outcomes.find(o=>o.shotId===mid)).toMatchObject({
      status:"failed", requestId:"", error:expect.stringContaining("未采用"),
    });
    const independent = outcomes.filter(o=>o.shotId!==mid);
    expect(independent.map(o=>o.status)).toEqual(["succeeded","succeeded"]);
    expect(taskCounter).toBe(2);
    const pending = runtimeStore.listUnclaimedReceipts(snap.project.id);
    expect(pending).toHaveLength(2);
    expect(await ingestProjectReceipts(repo,pending,tools)).toHaveLength(2);
    const received = repo.snapshot();
    const prior = received.production.takes.find(t=>t.shotId===targetShots[0]!.id)!;
    expect(received.production.takeSelections.some(s=>s.takeId)).toBe(false);
    const adopt = await compileRevisionCommand(repo,received,{type:"adoptShotTake",takeId:prior.id});
    const adopted = repo.execute({expectedRevision:received.revision,operationId:randomUUID(),command:adopt});
    const resumed = await dispatchCloudVideoBatch(
      { runtimeStore, providerSettings, stagingRoot:join(root,"stage"), transport:fakeTransport },
      adopted, id=>repo.resolveAssetPath(id), tools, [mid], {pollIntervalMs:15},
    );
    expect(resumed).toMatchObject([{shotId:mid,status:"succeeded"}]);
    expect([...independent,...resumed].every(o=>o.status==="succeeded")).toBe(true);
    expect(taskCounter).toBe(3);

    // Replay staged receipts into repo: neither the revision card nor existing timeline/selections are overwritten!
    const unclaimed = runtimeStore.listUnclaimedReceipts(snap.project.id);
    expect(unclaimed).toHaveLength(3);
    const claimed = await ingestProjectReceipts(repo, unclaimed, tools);
    expect(claimed).toHaveLength(3);

    const after = repo.snapshot();
    expect(after.film.revisionCards).toHaveLength(1);
    expect(after.production.takes).toHaveLength(3);

    // A legacy card without current evidence stays local.
    const fullCap: ModelCapability = { ...textOnlyCap, seedance: { modes: ["text", "first-frame", "first-last", "references"], resolutions: ["720p"], maxDurationSec: 12 } };
    const retakePlan = await compileShotContinuationPlan(after, targetShots[1]!.id, fullCap, (id) => repo.resolveAssetPath(id), join(root, "stage2"), tools);
    expect(retakePlan.mode).toBe("first-frame");
    expect(retakePlan.dependsOnShotId).toBe(prior.shotId);
    expect(retakePlan.references).toHaveLength(1);
    const frame = retakePlan.references[0]!;
    const own = await compilePartialReshootPlan(after,{shotId:prior.shotId,reshootMode:"shot-endpoints"},
      fullCap,id=>repo.resolveAssetPath(id),join(root,"own"),tools);
    expect(own.mode).toBe("first-last");
    expect(own.references).toHaveLength(2);
    expect(own.references[0]!.sha256).not.toBe(own.references[1]!.sha256);
    expect(own.references[1]!.sha256).toBe(frame.sha256);
    expect(own.durationSeconds).toBe(3);
    await expect(compilePartialReshootPlan(after,{shotId:prior.shotId,reshootMode:"shot-endpoints",nextShotId:mid},
      fullCap,id=>repo.resolveAssetPath(id),join(root,"own"),tools)).rejects.toThrow(/混用/);
    expect(JSON.parse(postBodies[2]!).content).toContainEqual({
      type:"image_url",role:"first_frame",
      image_url:{url:`data:image/png;base64,${Buffer.from(frame.bytes).toString("base64")}`},
    });
    expect(after.production.takeSelections.find(s=>s.shotId===prior.shotId)?.takeId).toBe(prior.id);
    expect(postBodies[2]).not.toContain("翻书时手指停在夹层信封上");
    expect(postBodies[2]).not.toContain("书页夹层细节未突出");
    expect(retakePlan.prompt).not.toContain("翻书时手指停在夹层信封上");
    expect(retakePlan.prompt).not.toContain("书页夹层细节未突出");
    expect(retakePlan.revisionCardIds).toEqual([]);

    } finally { repo.close(); }
    } finally { runtimeStore.close(); }
  });
});
