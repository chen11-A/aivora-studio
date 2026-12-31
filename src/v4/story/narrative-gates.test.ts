import {fixtureGrant} from "../providers/funding-test-fixture";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { exportEntityAssetBundle, importEntityAssetBundle } from "../app/asset-bundle";
import { dispatchCloudDirectorProposal, dispatchCloudReferenceImage } from "../app/cloud-gateway";
import { ProviderSettingsStore } from "../app/provider-settings";
import { ingestProjectReceipts } from "../app/receipt-ingestor";
import { compileRevisionCommand } from "../app/worker-edits";
import { assertWritableDiskSpace, createProject, openProject, wrapWriteError } from "../core";
import { alignProposalToMeasuredAudio, compileAnimatic, proposeDirector } from "../director";
import { selectShotReferenceCandidates } from "../film/shot-references";
import { importMedia, type MediaTools } from "../media";
import { runMedia } from "../media/process";
import { prepareBatchReview } from "../production/batch-review";
import { RuntimeStore } from "../providers";
import { inspectMultiAngleConsistency } from "../reference-qc";
import { compileTimeline, frameToTick, secondsToTicks, ticksToSeconds, type TimelineDocument } from "../timeline";
import { prepareProseOutline, verifySpokenBeatGate } from "./prose-analyzer";

const tools: MediaTools = { ffmpegPath: "ffmpeg", ffprobePath: "ffprobe" };
const emptyTimeline = (width = 1920, height = 1080): TimelineDocument => ({
  version: 1,
  frameRate: { num: 30, den: 1 },
  width,
  height,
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
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

async function makeColorPng(path: string, hexColor: string): Promise<void> {
  await runMedia(tools.ffmpegPath, [
    "-hide_banner", "-y", "-f", "lavfi", "-i", `color=c=${hexColor}:s=64x64:d=0.04`,
    "-frames:v", "1", path,
  ]);
}

describe("R3 F01–F04 Narrative Gates, Variants, Cloud Gateway & Disk Safety", () => {
  it("F01: persists 16:9 / 9:16 intent, seriesMode toggle, close/reopen/undo, and ENOSPC read-preserving guard", async () => {
    const root = await makeTempDir("aivora-f01-");
    const projectDir = join(root, "proj");
    const repo = createProject(projectDir, {
      title: "晚照长卷",
      timeline: emptyTimeline(),
      episodes: [{ id: "ep-1", title: "第 1 集" }, { id: "ep-2", title: "第 2 集" }],
    }, (tl) => { compileTimeline(tl); });

    let snap = repo.snapshot();
    const cmd916 = await compileRevisionCommand(repo, snap, {
      type: "setProjectIntent",
      intent: {
        aspectRatio: "9:16",
        primaryLanguage: "zh-CN",
        visualStyle: "胶片暖调实拍",
        targetDurationSec: 180,
        seriesMode: true,
        seriesFacts: ["主角林晚左手腕有旧银表"],
      },
    });
    snap = repo.execute({ expectedRevision: snap.revision, operationId: randomUUID(), command: cmd916 });
    expect(snap.project.intent?.aspectRatio).toBe("9:16");
    expect(snap.timeline.width).toBe(1080);
    expect(snap.timeline.height).toBe(1920);
    const planSeriesOn = compileTimeline(snap.timeline);

    // Toggling seriesMode off must preserve episodes and yield identical episode render plan.
    const cmdSingle = await compileRevisionCommand(repo, snap, {
      type: "setProjectIntent",
      intent: { ...snap.project.intent!, seriesMode: false },
    });
    snap = repo.execute({ expectedRevision: snap.revision, operationId: randomUUID(), command: cmdSingle });
    expect(snap.episodes).toHaveLength(2);
    expect(compileTimeline(snap.timeline)).toEqual(planSeriesOn);

    repo.close();
    const reopened = openProject<TimelineDocument>(projectDir, (tl) => { compileTimeline(tl); });
    expect(reopened.snapshot().project.intent?.visualStyle).toBe("胶片暖调实拍");
    expect(reopened.snapshot().timeline.width).toBe(1080);

    // Undo restores previous seriesMode=true state cleanly.
    const undone = reopened.undo(reopened.snapshot().revision, randomUUID());
    expect(undone.project.intent?.seriesMode).toBe(true);

    // ENOSPC / low disk blocks new writes cleanly while preserving read access on the open project.
    expect(() => assertWritableDiskSpace(projectDir, Number.MAX_SAFE_INTEGER)).toThrow(/磁盘可用空间不足/);
    const enospc = Object.assign(new Error("write failed"), { code: "ENOSPC" });
    expect(wrapWriteError(enospc).message).toContain("已保存工程与素材未受影响");
    expect(reopened.snapshot().project.title).toBe("晚照长卷");
    reopened.close();
  });

  it("F02: passes 《帝霸》 causal order gate and 《晚照书店》 spoken-beat gate while rejecting negative controls", () => {
    const dibaText = [
      "第一幕 葬魂洞底",
      "李七夜为了寻找失落万古的仙魔洞天古籍，独自踏入幽暗的葬魂洞。",
      "洞底石碑骤然爆发出一股恐怖的太古外力，硬生生将李七夜的阴魂从肉身中震离出来！",
      "残碑上浮现出仙魔洞天已移往天穹彼岸的秘讯，李七夜看清真相后，才生出离开葬魂洞远赴九界之心。",
    ].join("\n");

    let seq = 0;
    const diba = prepareProseOutline(dibaText, "rev-diba", "ep-1", () => `diba-${++seq}`);
    expect(diba.outline.beats.length).toBeGreaterThanOrEqual(4);
    const dibaProposal = proposeDirector(diba.outline, { id: "prop-diba", frameRate: { num: 30, den: 1 } });
    const orderedTexts = dibaProposal.shots.flatMap((s) =>
      s.beatIds.map((bid) => diba.outline.beats.find((b) => b.id === bid)!.text),
    );
    const idxEnterReason = orderedTexts.findIndex((t) => t.includes("为了寻找") && t.includes("踏入"));
    const idxExternalForce = orderedTexts.findIndex((t) => t.includes("外力") && t.includes("震离"));
    const idxMessage = orderedTexts.findIndex((t) => t.includes("秘讯"));
    const idxDeparture = orderedTexts.findIndex((t) => t.includes("离开葬魂洞"));
    expect(idxEnterReason).toBeGreaterThanOrEqual(0);
    expect(idxExternalForce).toBeGreaterThan(idxEnterReason);
    expect(idxMessage).toBeGreaterThan(idxExternalForce);
    expect(idxDeparture).toBeGreaterThanOrEqual(idxMessage);

    const bookstoreText = [
      "第一场 晚照书店",
      "暮色漫进晚照书店，林晚擦拭着柜台上的油灯。",
      "林晚轻声说道：“外头雨大了，先喝杯热茶再走吧。”",
      "沈舟把湿透的雨伞靠在门边，从怀里取出那本旧书递过去。",
      "沈舟沉声答道：“这本书里夹着当年的书信，我必须亲手交给你。”",
    ].join("\n");

    let bSeq = 0;
    const bookstore = prepareProseOutline(bookstoreText, "rev-book", "ep-1", () => `book-${++bSeq}`);
    expect(bookstore.ambiguousBeatIds).toHaveLength(0);
    const linWan = bookstore.outline.entities.find((e) => e.kind === "character" && e.name === "林晚");
    const shenZhou = bookstore.outline.entities.find((e) => e.kind === "character" && e.name === "沈舟");
    expect(linWan).toBeDefined();
    expect(shenZhou).toBeDefined();
    expect(bookstore.outline.entities.some((e) => e.kind === "location" && e.name === "晚照书店")).toBe(true);
    expect(bookstore.outline.entities.some((e) => e.kind === "prop" && e.name === "旧书")).toBe(true);

    const bookProposal = proposeDirector(bookstore.outline, { id: "prop-book", frameRate: { num: 30, den: 1 } });
    const dialogueBeats = bookstore.outline.beats.filter((b) => b.kind === "dialogue");
    expect(dialogueBeats).toHaveLength(2);
    expect(dialogueBeats[0]?.speakerId).toBe(linWan!.id);
    expect(dialogueBeats[1]?.speakerId).toBe(shenZhou!.id);

    // Positive gate passes when audible lines match exact speaker, order, and text.
    const validGate = verifySpokenBeatGate({
      outline: bookstore.outline,
      proposal: bookProposal,
      audibleLines: dialogueBeats.map((b) => ({ beatId: b.id, speakerId: b.speakerId!, text: b.text })),
    });
    expect(validGate.passed).toBe(true);

    // Negative control 1: Swapped speaker MUST fail.
    const swappedGate = verifySpokenBeatGate({
      outline: bookstore.outline,
      proposal: bookProposal,
      audibleLines: [
        { beatId: dialogueBeats[0]!.id, speakerId: shenZhou!.id, text: dialogueBeats[0]!.text },
        { beatId: dialogueBeats[1]!.id, speakerId: linWan!.id, text: dialogueBeats[1]!.text },
      ],
    });
    expect(swappedGate.passed).toBe(false);
    expect(swappedGate.violations.some((v) => v.includes("说话人被交换"))).toBe(true);

    // Negative control 2: Reversed line order MUST fail.
    const reversedGate = verifySpokenBeatGate({
      outline: bookstore.outline,
      proposal: bookProposal,
      audibleLines: [
        { beatId: dialogueBeats[1]!.id, speakerId: shenZhou!.id, text: dialogueBeats[1]!.text },
        { beatId: dialogueBeats[0]!.id, speakerId: linWan!.id, text: dialogueBeats[0]!.text },
      ],
    });
    expect(reversedGate.passed).toBe(false);
    expect(reversedGate.violations.some((v) => v.includes("顺序颠倒"))).toBe(true);

    // Negative control 3: Subtitle-only line pretending to be spoken MUST fail.
    const subtitleOnlyGate = verifySpokenBeatGate({
      outline: bookstore.outline,
      proposal: bookProposal,
      audibleLines: dialogueBeats.map((b) => ({ beatId: b.id, speakerId: b.speakerId!, text: b.text })),
      subtitleOnlyBeatIds: [dialogueBeats[0]!.id],
    });
    expect(subtitleOnlyGate.passed).toBe(false);
    expect(subtitleOnlyGate.violations.some((v) => v.includes("仅有画面字幕"))).toBe(true);
  });

  it("F02/F03 Cloud Gateway: executes protocol-fake AI Director & Image under Tier 2 Grant Ceiling and blocks Tier 3", async () => {
    const root = await makeTempDir("aivora-cloud-");
    const runtimeStore = new RuntimeStore(join(root, "runtime.v4.sqlite"),fixtureGrant);
    const providerSettings = new ProviderSettingsStore(runtimeStore, {
      secureStorageAvailable: () => true,
      encryptSecret: (plain: string) => `enc:${plain}`,
      decryptSecret: (cipher: string) => cipher.replace(/^enc:/, ""),
      transport: async () => new Response(JSON.stringify({
        models: [
          { name: "models/gemini-2.5-flash", version: "001", displayName: "Gemini 2.5 Flash", supportedGenerationMethods: ["generateContent"] },
          { name: "models/gemini-2.5-flash-image", version: "001", displayName: "Nano Banana", supportedGenerationMethods: ["generateContent"] },
        ],
      }), { status: 200, headers: { "content-type": "application/json" } }),
    });

    const saved = await providerSettings.request({
      kind: "saveProviderAccount",
      provider: "google",
      label: "Google Grant",
      remoteProjectId: "proj-grant-1",
      apiKey: "AIzaFakeGrantKey123456",
    });
    const accountId = saved.accounts[0]!.scope.accountId;
    await providerSettings.request({ kind: "discoverProviderModels", accountId });
    await providerSettings.request({ kind: "chooseProviderRoute", task: "director", accountId, modelId: "gemini-2.5-flash" });
    await providerSettings.request({ kind: "chooseProviderRoute", task: "image", accountId, modelId: "gemini-2.5-flash-image" });

    const repo = createProject(join(root, "proj"), {
      title: "云端契约剧集",
      timeline: emptyTimeline(),
      episodes: [{ id: "ep-1", title: "第 1 集" }],
    }, (tl) => { compileTimeline(tl); });
    let snap = repo.execute({
      expectedRevision: repo.snapshot().revision,
      operationId: randomUUID(),
      command: { type: "editScript", scriptText: "林晚：今晚闭店前把旧信封好。\n沈舟推门走进书店。" },
    });
    let idSeq = 0;
    const { outline } = prepareProseOutline(snap.project.scriptText, snap.film.scriptRevision, "ep-1", () => `o-${++idSeq}`);
    snap = repo.execute({
      expectedRevision: snap.revision,
      operationId: randomUUID(),
      command: { type: "setFilmOutline", outline },
    });

    // Tier 3 (default unverified account) MUST block cloud dispatch under grantOnlyMode=true!
    await expect(
      dispatchCloudDirectorProposal({ runtimeStore, providerSettings, stagingRoot: join(root, "stage") }, snap),
    ).rejects.toThrow(/禁止派发/);

    // Configure Tier 2 Isolated Grant with explicit ceiling ($5.00 = 5_000_000 micros).
    await providerSettings.request({
      kind: "setAccountFundingPolicy",
      accountId,
      fundingTier: "tier2_isolated_grant",
      grantCeilingMicrosUsd: 5_000_000,
      billingScope: "gcp-grant-1",
    });

    const pngPath = join(root, "fake-gen.png");
    await makeColorPng(pngPath, "0x3b6ea5");
    const pngBytes = await readFile(pngPath);

    const fakeTransport = async (url: string): Promise<Response> => {
      if (url.includes("gemini-2.5-flash-image")) {
        return new Response(JSON.stringify({
          responseId: "resp-img-1",
          modelVersion: "001",
          candidates: [{
            finishReason: "STOP",
            content: { parts: [{ inlineData: { mimeType: "image/png", data: pngBytes.toString("base64") } }] },
          }],
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      const planJson = JSON.stringify({
        shots: [
          { title: "对白", beatIds: [outline.beats[0]!.id], durationFrames: 105 },
          { title: "动作", beatIds: [outline.beats[1]!.id], durationFrames: 75 },
        ],
      });
      return new Response(JSON.stringify({
        responseId: "resp-dir-1",
        modelVersion: "001",
        candidates: [{
          finishReason: "STOP",
          content: { parts: [{ text: planJson }] },
        }],
      }), { status: 200, headers: { "content-type": "application/json" } });
    };

    await dispatchCloudDirectorProposal(
      { runtimeStore, providerSettings, stagingRoot: join(root, "stage"), transport: fakeTransport },
      snap,
    );
    await dispatchCloudReferenceImage(
      { runtimeStore, providerSettings, stagingRoot: join(root, "stage"), transport: fakeTransport },
      snap,
      { entityId: outline.entities[0]!.id, role: "face", visualDirection: "暖光近景正脸定妆" },
    );

    const unclaimed = runtimeStore.listUnclaimedReceipts(snap.project.id);
    expect(unclaimed).toHaveLength(2);
    const claimed = await ingestProjectReceipts(repo, unclaimed, tools);
    expect(claimed).toHaveLength(2);
    for (const id of claimed) runtimeStore.markReceiptClaimed(id);

    const updated = repo.snapshot();
    expect(updated.film.proposals).toHaveLength(1);
    expect(updated.film.candidates).toHaveLength(1);
    expect(updated.film.candidates[0]?.role).toBe("face");

    repo.close();
    runtimeStore.close();
  });

  it("F03: isolates per-shot variant overrides, checks multi-angle consistency, and shares cross-project bundles safely", async () => {
    const root = await makeTempDir("aivora-f03-");
    const repoA = createProject(join(root, "projA"), {
      title: "工程 A",
      timeline: emptyTimeline(),
      episodes: [{ id: "ep-a", title: "第 1 集" }],
    }, (tl) => { compileTimeline(tl); });

    let snapA = repoA.execute({
      expectedRevision: repoA.snapshot().revision,
      operationId: randomUUID(),
      command: { type: "editScript", scriptText: "林晚：早安。\n林晚走进夜雨。" },
    });
    let seq = 0;
    const { outline } = prepareProseOutline(snapA.project.scriptText, snapA.film.scriptRevision, "ep-a", () => `a-${++seq}`);
    snapA = repoA.execute({ expectedRevision: snapA.revision, operationId: randomUUID(), command: { type: "setFilmOutline", outline } });
    const linWan = outline.entities.find((e) => e.name === "林晚")!;

    const faceBlue = join(root, "ref.png");
    const sideBlue = join(root, "side.png");
    const nightRed = join(root, "night.png");
    await makeColorPng(faceBlue, "0x2b4c7e");
    await makeColorPng(sideBlue, "0x2e5084");
    await makeColorPng(nightRed, "0x9e2a2b");

    for (const [path, role, variantName] of [
      [faceBlue, "face", undefined],
      [sideBlue, "side-view", undefined],
      [nightRed, "full-body", "夜雨风衣"],
    ] as const) {
      const imp = await importMedia(path, repoA.projectDir, tools);
      const assetId = randomUUID();
      snapA = repoA.execute({
        expectedRevision: snapA.revision,
        operationId: randomUUID(),
        command: {
          type: "addAsset",
          asset: { id: assetId, kind: "image", name: "shared-name.png", relativePath: imp.relativePath, sha256: imp.sha256, byteLength: imp.byteLength },
        },
      });
      let variantId: string | undefined;
      if (variantName) {
        const cmdVar = await compileRevisionCommand(repoA, snapA, { type: "addFilmVariant", entityId: linWan.id, name: variantName });
        snapA = repoA.execute({ expectedRevision: snapA.revision, operationId: randomUUID(), command: cmdVar });
        variantId = snapA.film.variants.find((v) => v.name === variantName)?.id;
      }
      const cmdCand = await compileRevisionCommand(repoA, snapA, { type: "addAssetCandidate", entityId: linWan.id, assetId, role, variantId });
      snapA = repoA.execute({ expectedRevision: snapA.revision, operationId: randomUUID(), command: cmdCand });
      const latestCand = snapA.film.candidates.at(-1)!;
      snapA = repoA.execute({ expectedRevision: snapA.revision, operationId: randomUUID(), command: { type: "adoptAssetCandidate", candidateId: latestCand.id } });
    }

    // Multi-angle consistency report compares faceBlue vs sideBlue on base mother variant -> consistent!
    const reports = await inspectMultiAngleConsistency(snapA.film, snapA.assets, (id) => repoA.resolveAssetPath(id), tools);
    const motherReport = reports.find((r) => r.entityId === linWan.id && !r.variantId);
    expect(motherReport?.status).toBe("consistent");
    expect(motherReport?.rolesCompared.sort()).toEqual(["face", "side-view"]);

    // Director proposal + per-shot variant override ONLY affects shot 2, leaving shot 1 on mother variant!
    const cmdProp = await compileRevisionCommand(repoA, snapA, { type: "proposeDirector" });
    snapA = repoA.execute({ expectedRevision: snapA.revision, operationId: randomUUID(), command: cmdProp });
    const prop0 = snapA.film.proposals.at(-1)!;
    const nightVariantId = snapA.film.variants[0]!.id;
    const cmdOverride = await compileRevisionCommand(repoA, snapA, {
      type: "setShotVariantOverride",
      proposalId: prop0.id,
      shotId: prop0.shots[1]!.id,
      entityId: linWan.id,
      variantId: nightVariantId,
    });
    snapA = repoA.execute({ expectedRevision: snapA.revision, operationId: randomUUID(), command: cmdOverride });
    const prop1 = snapA.film.proposals.at(-1)!;
    snapA = repoA.execute({ expectedRevision: snapA.revision, operationId: randomUUID(), command: { type: "adoptDirectorProposal", proposalId: prop1.id } });

    const shot1Refs = selectShotReferenceCandidates(snapA.film, prop1.shots[0]!);
    const shot2Refs = selectShotReferenceCandidates(snapA.film, prop1.shots[1]!);
    expect(shot1Refs.every((c) => c.variantId === undefined)).toBe(true);
    expect(shot2Refs.some((c) => c.variantId === nightVariantId)).toBe(true);
    const batch = prepareBatchReview(snapA, prop1.shots.map((s) => s.id));
    expect(batch.jobs[0]?.referenceCandidateIds).not.toEqual(batch.jobs[1]?.referenceCandidateIds);

    // Export entity asset bundle from Project A and import into Project B that already has a different file named `shared-name.png`.
    const bundleDir = join(root, "bundle-linwan");
    const exported = await exportEntityAssetBundle(repoA, linWan.id, bundleDir, "连载共享定妆");
    expect(exported.references).toHaveLength(3);

    const repoB = createProject(join(root, "projB"), {
      title: "工程 B",
      timeline: emptyTimeline(),
      episodes: [{ id: "ep-b", title: "第 1 集" }],
    }, (tl) => { compileTimeline(tl); });
    const greenOther = join(root, "green-other.png");
    await makeColorPng(greenOther, "0x1f7a4c");
    const impGreen = await importMedia(greenOther, repoB.projectDir, tools);
    let snapB = repoB.execute({
      expectedRevision: repoB.snapshot().revision,
      operationId: randomUUID(),
      command: {
        type: "addAsset",
        asset: { id: "existing-b-asset", kind: "image", name: "shared-name.png", relativePath: impGreen.relativePath, sha256: impGreen.sha256, byteLength: impGreen.byteLength },
      },
    });
    snapB = repoB.execute({ expectedRevision: snapB.revision, operationId: randomUUID(), command: { type: "editScript", scriptText: "林晚：再见。" } });
    let bSeq = 0;
    const outlineB = prepareProseOutline(snapB.project.scriptText, snapB.film.scriptRevision, "ep-b", () => `b-${++bSeq}`).outline;
    repoB.execute({ expectedRevision: snapB.revision, operationId: randomUUID(), command: { type: "setFilmOutline", outline: outlineB } });

    const importedResult = await importEntityAssetBundle(repoB, bundleDir, tools);
    expect(importedResult.importedReferences).toBe(3);
    const finalB = repoB.snapshot();
    // Existing same-filename different-content asset in Project B MUST remain intact!
    const originalAssetB = finalB.assets.find((a) => a.id === "existing-b-asset");
    expect(originalAssetB?.sha256).toBe(impGreen.sha256);
    const sharedAssets = finalB.assets.filter((a) => a.sharedProvenance?.originProjectId === snapA.project.id);
    expect(sharedAssets).toHaveLength(3);
    expect(sharedAssets[0]?.sharedProvenance?.rightsNote).toBe("连载共享定妆");

    repoA.close();
    repoB.close();
  });

  it("F04: aligns shot duration to measured speech audio without speeding up dialogue and compiles a ~180s story reel", () => {
    const frameRate = { num: 30, den: 1 };
    const lines: string[] = ["第一场 晚照长谈"];
    for (let i = 1; i <= 38; i++) {
      lines.push(i % 2 === 1
        ? `林晚：第${i}段长夜叙事，把旧书店这些年的来信与因果逐页摊开在灯下细看。`
        : `沈舟走到窗前停步回身，确认街角风声散去后将第${i}页残稿轻轻压在砚台下。`);
    }
    const longScript = lines.join("\n");
    const scriptRev = createHash("sha256").update(longScript).digest("hex");
    let seq = 0;
    const { outline } = prepareProseOutline(longScript, scriptRev, "ep-1", () => `reel-${++seq}`);
    const proposal = proposeDirector(outline, { id: "prop-180", frameRate, targetSeconds: 180 });
    const plan = compileAnimatic(outline, proposal, frameRate, { targetSeconds: 180 });
    const totalSec = ticksToSeconds(plan.totalTicks);
    // ~3 minutes (within 155s–205s story-reel target window) with 100% causal beat order preserved.
    expect(totalSec).toBeGreaterThanOrEqual(155);
    expect(totalSec).toBeLessThanOrEqual(205);
    expect(plan.cues.map((c) => c.beatId)).toEqual(outline.beats.map((b) => b.id));

    // When measured audio for shot 1's dialogue beat is longer than estimated duration, shot extends to fit audio (never speeds up audio).
    const firstDialogueShot = proposal.shots.find((s) => s.lines.length > 0)!;
    const measuredDurationTick = firstDialogueShot.durationTick + secondsToTicks(2.4);
    const aligned = alignProposalToMeasuredAudio(outline, proposal, frameRate, "prop-aligned", [
      { shotId: firstDialogueShot.id, beatId: firstDialogueShot.lines[0]!.beatId, durationTick: measuredDurationTick },
    ]);
    const alignedShot = aligned.shots.find((s) => s.beatIds[0] === firstDialogueShot.beatIds[0])!;
    expect(alignedShot.durationTick).toBeGreaterThanOrEqual(measuredDurationTick + frameToTick(4, frameRate));
  });
});
