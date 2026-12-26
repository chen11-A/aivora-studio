import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveEffectiveSpeechTake } from "../../shared/media-selection";
import { auditEpisodeSeamsContinuity } from "../../shared/seam-continuity-audit";
import { OAuthManager } from "../auth/auth-manager";
import { exportEpisodeToMp4 } from "../media/export-pipeline";
import { probeFfmpegStatus, runMediaBinary } from "../media/ffmpeg-locator";
import { preserveShotOriginalAudioBeforeVideoSwap } from "../media/preserve-original-audio";
import { exportSeamContinuationFlowPack } from "../media/seam-continuation-pack";
import {
  adoptSeamContinuationCandidate,
  importSeamContinuationCandidate,
} from "../media/seam-continuation-service";
import { createDesktopFetcher } from "../providers/desktop-fetch";
import { GEMINI_OFFICIAL_BASE_URL } from "../providers/gemini-http";
import { testProviderConnectivity } from "../providers/openai-compat-adapter";
import { DirectorService } from "../skills/director-service";
import { GlobalConfigStore } from "../storage/global-store";
import { ProjectStore } from "../storage/project-store";
import { makeDistinctColorPng, sampleCenterRgb } from "./last-ferry-e2e-fixture";
import { expectMissingSceneBlocked, expectMixedEndingCoverage, expectPostAdoptTimelineInvariance, expectPreviewKeepsAudio } from "./last-ferry-followup-assertions";

const tempDirs: string[] = [];
const closeStores: Array<() => void> = [];

const mockVault = {
  isAvailable: () => true,
  encryptToBase64: (plain: string) => Buffer.from(plain, "utf8").toString("base64"),
  decryptFromBase64: (b64: string) => Buffer.from(b64, "base64").toString("utf8"),
};

afterEach(() => {
  // Close SQLite handles before removing the fixture, even on an early assertion failure.
  while (closeStores.length) closeStores.pop()!();
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function makeVideoWithToneMp4(
  ffmpegPath: string,
  outPath: string,
  hexColor: string,
  freqHz: number | null,
  durationSec = 2.4,
): Promise<void> {
  if (freqHz === null) {
    await runMediaBinary(ffmpegPath, [
      "-hide_banner",
      "-nostdin",
      "-y",
      "-f",
      "lavfi",
      "-i",
      `color=c=${hexColor}:s=320x180:r=24:d=${durationSec}`,
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      outPath,
    ]);
    return;
  }
  await runMediaBinary(ffmpegPath, [
    "-hide_banner",
    "-nostdin",
    "-y",
    "-f",
    "lavfi",
    "-i",
    `color=c=${hexColor}:s=320x180:r=24:d=${durationSec}`,
    "-f",
    "lavfi",
    "-i",
    `sine=frequency=${freqHz}:duration=${durationSec}`,
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    "-c:a",
    "aac",
    "-ar",
    "48000",
    "-ac",
    "2",
    "-shortest",
    outPath,
  ]);
}

describe("GPT 《最后一班渡船》 live production verification fixes", () => {
  it("Fix 1: packs dock scene reference image into Flow seam pack (even when asset is named 码头 vs zone 露天码头 or unbound scene) while excluding 雨棚 and ignoring unlocked SVG refs", async () => {
    const ff = await probeFfmpegStatus();
    expect(ff.available).toBe(true);
    const base = mkdtempSync(path.join(tmpdir(), "aivora-gpt-fix1-"));
    tempDirs.push(base);

    const projects = new ProjectStore(path.join(base, "ws"));
    const globalConfig = new GlobalConfigStore(path.join(base, "app"), mockVault);
    await makeDistinctColorPng(ff.ffmpegPath!, path.join(base, "canopy.png"), "0xcc1111");
    await makeDistinctColorPng(ff.ffmpegPath!, path.join(base, "dock.png"), "0x1155dd");
    await makeDistinctColorPng(ff.ffmpegPath!, path.join(base, "linwan.png"), "0x11aa44");
    await makeDistinctColorPng(ff.ffmpegPath!, path.join(base, "shenshu.png"), "0xddaa11");
    await makeVideoWithToneMp4(ff.ffmpegPath!, path.join(base, "s15.mp4"), "0x334455", null, 2.5);
    await makeVideoWithToneMp4(ff.ffmpegPath!, path.join(base, "s16.mp4"), "0x445566", null, 2.5);

    const created = projects.createProject({ name: "最后一班渡船", aspectRatio: "16:9" });
    const projectId = created.project.id;
    const episodeId = created.episodes[0]!.id;
    const sceneId = created.scenes[0]!.id;

    const makeLocked = (kind: "character" | "scene", name: string, file: string) => {
      const a = projects.createAsset({ projectId, kind, name });
      projects.importAssetImageFromPath({ projectId, assetId: a.id, sourceFilePath: path.join(base, file) });
      projects.updateAsset({ projectId, assetId: a.id, lockedRef: true });
      return a;
    };
    const canopy = makeLocked("scene", "雨棚", "canopy.png");
    const dock = makeLocked("scene", "码头", "dock.png"); // Short name "码头" vs shot text "露天码头"!
    const linwan = makeLocked("character", "林晚", "linwan.png");
    const shenshu = makeLocked("character", "沈叔", "shenshu.png");
    const unlockedExtra = projects.createAsset({ projectId, kind: "character", name: "船客" }); // Default unlocked SVG

    // Scene was originally bound to "雨棚" (or unbound), and Shot 16 moves out of 雨棚 onto 露天码头 without explicit sceneAssetId!
    projects.withProjectDb(projectId, (db) => {
      db.run(`UPDATE scenes SET location_asset_id = ? WHERE id = ?`, canopy.id, sceneId);
    });

    const shot15 = projects.openProject(projectId).shots[0]!;
    const shot16 = projects.createShot({ projectId, episodeId, sceneId });

    projects.updateShot({
      projectId,
      shotId: shot15.id,
      title: "镜 15 · 雨棚下告别",
      visualPrompt: "林晚在雨棚下停步准备迈入夜雨",
      characterAssetIds: [linwan.id],
    });
    projects.updateShot({
      projectId,
      shotId: shot16.id,
      title: "镜 16 · 露天码头递钥匙道谢",
      visualPrompt: "离开雨棚来到露天码头，林晚与沈叔站在江边，沈叔接过钥匙说谢谢",
      characterAssetIds: [linwan.id, shenshu.id, unlockedExtra.id],
    });
    projects.importShotTakeFromPath({ projectId, shotId: shot15.id, kind: "video", sourceFilePath: path.join(base, "s15.mp4") });
    projects.importShotTakeFromPath({ projectId, shotId: shot16.id, kind: "video", sourceFilePath: path.join(base, "s16.mp4") });

    const packOutDir = path.join(base, "flow-pack");
    const res = await exportSeamContinuationFlowPack(
      { projects, globalConfig },
      {
        projectId,
        episodeId,
        prevShotId: shot15.id,
        nextShotId: shot16.id,
        strategy: "new_angle",
        placement: "replace_next",
        handoffTarget: "flow_ingredients",
        targetDir: packOutDir,
      },
    );

    expect(res.ok, res.message).toBe(true);
    const uploadedNames = readdirSync(path.join(res.outputDir!, "上传素材")).sort();
    // Must include the dock scene image ("场景_码头") + 2 character portraits, and MUST NOT include "雨棚"!
    expect(uploadedNames.some((n) => n.includes("场景_码头"))).toBe(true);
    expect(uploadedNames.some((n) => n.includes("角色_林晚"))).toBe(true);
    expect(uploadedNames.some((n) => n.includes("角色_沈叔"))).toBe(true);
    expect(uploadedNames.some((n) => n.includes("雨棚"))).toBe(false);
    expect(dock.id).toBeTruthy();

    await expectMissingSceneBlocked(projects, globalConfig, projectId, episodeId, shot15, shot16, dock, base, res.outputDir!);
    // Verify first_frame-mode video job credits character/scene refs sent into the anchored first-frame image job (M01)
    // AND unlocked SVG character does NOT trigger false-positive missing_required
    projects.withProjectDb(projectId, (db) => {
      db.run(
        `INSERT INTO jobs (id, project_id, shot_id, kind, status, idempotency_key, input_sha256, provider_snapshot, summary_text, progress, created_at, updated_at)
         VALUES ('job_s16_img', ?, ?, 'image', 'succeeded', 'idem_16_img', 'sha_16_img', ?, 'keyframe', 100, '2026-12-07T00:00:00Z', '2026-12-07T00:00:00Z')`,
        projectId,
        shot16.id,
        JSON.stringify({
          requestSnapshot: {
            sentReferenceItems: [
              { assetId: dock.id, role: "scene", label: "码头", mediaPath: "assets/dock.png" },
              { assetId: linwan.id, role: "character", label: "林晚", mediaPath: "assets/a.png" },
              { assetId: shenshu.id, role: "character", label: "沈叔", mediaPath: "assets/b.png" },
            ],
          },
        }),
      );
      db.run(
        `INSERT INTO jobs (id, project_id, shot_id, kind, status, idempotency_key, input_sha256, provider_snapshot, summary_text, progress, created_at, updated_at)
         VALUES ('job_s16_vid', ?, ?, 'video', 'succeeded', 'idem_16_vid', 'sha_16_vid', ?, 'seedance first_frame', 100, '2026-12-07T00:01:00Z', '2026-12-07T00:01:00Z')`,
        projectId,
        shot16.id,
        JSON.stringify({
          requestSnapshot: {
            sentReferenceItems: [
              { assetId: null, role: "first_frame", label: "镜 16 首帧", mediaPath: "media/shots/s16_kf.png" },
            ],
          },
        }),
      );
    });
    const audit = auditEpisodeSeamsContinuity(projects.openProject(projectId), episodeId);
    expect(audit.seams[0]?.refCheck.status).toBe("sent");
    expect(audit.seams[0]?.refCheck.sentLabels).toEqual(expect.arrayContaining(["码头", "林晚", "沈叔"]));
    expect(audit.seams[0]?.refCheck.missingLabels).not.toContain("船客");

    projects.closeAll();
    globalConfig.close();
  });

  it("Fix 2: 「只换画面，保留原声」 extracts embedded original voice from old video v1, mutes new candidate v2/v3 audio, and exports MP4 with v2 visual + v1 voice", async () => {
    const ff = await probeFfmpegStatus();
    expect(ff.available).toBe(true);
    const base = mkdtempSync(path.join(tmpdir(), "aivora-gpt-fix2-"));
    tempDirs.push(base);

    const projects = new ProjectStore(path.join(base, "ws"));
    const created = projects.createProject({ name: "保留原声测试", aspectRatio: "16:9" });
    const projectId = created.project.id;
    const episodeId = created.episodes[0]!.id;
    const sceneId = created.scenes[0]!.id;

    const shot15 = created.shots[0]!;
    const shot16 = projects.createShot({ projectId, episodeId, sceneId });

    // Shot 15: red visual, silent
    const s15Mp4 = path.join(base, "shot15.mp4");
    await makeVideoWithToneMp4(ff.ffmpegPath!, s15Mp4, "0xcc2222", null, 2.0);
    // Shot 16 v1 (old take): green visual + embedded original voice ("谢谢", 660Hz tone, NO separate speech take!)
    const s16V1Mp4 = path.join(base, "shot16_v1_with_voice.mp4");
    await makeVideoWithToneMp4(ff.ffmpegPath!, s16V1Mp4, "0x11aa33", 660, 2.4);
    // Shot 16 v2 (new Flow reshoot): blue visual + UNWANTED 1760Hz embedded audio that MUST be muted
    const s16V2SilentMp4 = path.join(base, "shot16_v2_new_visual_silent.mp4");
    await makeVideoWithToneMp4(ff.ffmpegPath!, s16V2SilentMp4, "0x1155ee", 1760, 2.4);
    // Shot 16 v3 (second reshoot via Storyboard): gold visual + silent audio
    const s16V3SilentMp4 = path.join(base, "shot16_v3_gold_silent.mp4");
    await makeVideoWithToneMp4(ff.ffmpegPath!, s16V3SilentMp4, "0xddaa11", null, 2.4);

    projects.updateShot({ projectId, shotId: shot15.id, title: "镜 15", durationSec: 2 });
    projects.updateShot({
      projectId,
      shotId: shot16.id,
      title: "镜 16 · 道谢",
      durationSec: 2.4,
      speaker: "沈叔",
      speakerStatus: "confirmed",
      dialogue: "谢谢。",
      subtitle: "谢谢。",
    });
    projects.importShotTakeFromPath({ projectId, shotId: shot15.id, kind: "video", sourceFilePath: s15Mp4, durationSec: 2.0 });
    projects.importShotTakeFromPath({ projectId, shotId: shot16.id, kind: "video", sourceFilePath: s16V1Mp4, durationSec: 2.4 });

    // Before swap: Shot 16 has NO separate speech take; voice lives inside s16V1Mp4
    expect(projects.openProject(projectId).shots.find((s) => s.id === shot16.id)?.selectedSpeechTakeId).toBeNull();

    // Import v2 as seam continuation candidate and adopt with keepOriginalAudio: true
    const imp = await importSeamContinuationCandidate(
      { projects },
      {
        projectId,
        episodeId,
        prevShotId: shot15.id,
        nextShotId: shot16.id,
        strategy: "new_angle",
        placement: "replace_next",
        handoffTarget: "flow_ingredients",
        sourceFilePath: s16V2SilentMp4,
      },
    );
    expect(imp.ok).toBe(true);

    await expectPreviewKeepsAudio(projects, projectId, episodeId, shot15, shot16, imp, ff.ffmpegPath!, base);
    const adopted = await adoptSeamContinuationCandidate(
      { projects },
      { projectId, episodeId, nextShotId: shot16.id, candidateId: imp.candidate!.id, keepOriginalAudio: true },
    );
    expect(adopted.ok).toBe(true);
    expect(adopted.message).toContain("剥离并保留原声");
    await expectPostAdoptTimelineInvariance(projects, projectId, episodeId, 2, shot15, shot16, imp, ff.ffmpegPath!);

    const wsAfterV2 = projects.openProject(projectId);
    const s16AfterV2 = wsAfterV2.shots.find((s) => s.id === shot16.id)!;
    expect(s16AfterV2.nativeAudioEnabled).toBe(false);
    expect(s16AfterV2.selectedSpeechTakeId).toBeNull();
    expect(s16AfterV2.preservedNativeAudio?.capturedDialogue).toBe("谢谢。");
    const effSpeech = resolveEffectiveSpeechTake(s16AfterV2, wsAfterV2.takes, wsAfterV2.assets);
    expect(effSpeech.status).toEqual({ state: "ready", label: "已保留原声" });

    // Export preview MP4 and verify Shot 16 has BLUE visual (v2) AND audible preserved audio from v1!
    const outMp4 = path.join(base, "exported_keep_voice.mp4");
    const exp = await exportEpisodeToMp4({
      workspace: wsAfterV2,
      projectDir: wsAfterV2.dirPath,
      episodeId,
      outputPath: outMp4,
      exportMode: "preview",
    });
    expect(exp.ok).toBe(true);

    const frameAtShot16 = path.join(base, "frame_s16.png");
    await runMediaBinary(ff.ffmpegPath!, [
      "-hide_banner", "-nostdin", "-y", "-ss", "3.0", "-i", outMp4, "-frames:v", "1", frameAtShot16,
    ]);
    const [r, g, b] = await sampleCenterRgb(ff.ffmpegPath!, frameAtShot16);
    expect(b).toBeGreaterThan(170); // Blue v2 visual!
    expect(r).toBeLessThan(80);
    expect(g).toBeLessThan(130);

    // Measure audio energy exclusively during Shot 16 (2.2s - 4.2s): MUST NOT be silent (-inf)!
    const volProbe = await runMediaBinary(ff.ffmpegPath!, [
      "-hide_banner", "-nostdin", "-ss", "2.2", "-t", "1.8", "-i", outMp4, "-af", "volumedetect", "-f", "null", "-",
    ]);
    const meanMatch = /mean_volume:\s*([-\d.]+)\s*dB/.exec(volProbe.stderr);
    expect(meanMatch).not.toBeNull();
    expect(Number(meanMatch![1])).toBeGreaterThan(-35); // Real 660Hz voice preserved loud & clear!

    // Swap AGAIN to v3 via Storyboard keepOriginalAudio helper -> preservedNativeAudio stays intact!
    const wsWithV3 = projects.importShotTakeFromPath({
      projectId,
      shotId: shot16.id,
      kind: "video",
      sourceFilePath: s16V3SilentMp4,
      durationSec: 2.4,
      preserveExistingSelection: true,
    });
    const v3Take = wsWithV3.takes
      .filter((t) => t.shotId === shot16.id && t.kind === "video")
      .sort((x, y) => y.versionNumber - x.versionNumber)[0]!;
    const secondPreserve = await preserveShotOriginalAudioBeforeVideoSwap({
      projects,
      projectId,
      shotId: shot16.id,
      incomingVideoTakeId: v3Take.id,
    });
    expect(secondPreserve.mode).toBe("kept_preserved_audio");
    expect(secondPreserve.preservedNativeAudio?.mediaPath).toBe(s16AfterV2.preservedNativeAudio?.mediaPath);

    projects.closeAll();
  }, 120_000);

  it("Fix 3: passes Gemini 1-scene 5-shot visual paraphrase ending (渡船驶入雨幕) without false alarm, and blocks genuinely truncated endings in backend unless overridden", async () => {
    const base = mkdtempSync(path.join(tmpdir(), "aivora-gpt-fix3-"));
    tempDirs.push(base);
    const projects = new ProjectStore(path.join(base, "ws"));
    closeStores.push(() => projects.closeAll());
    const globalConfig = new GlobalConfigStore(path.join(base, "app"), mockVault);
    closeStores.push(() => globalConfig.close());
    const oauth = new OAuthManager(globalConfig, async () => undefined);

    const gemProv = globalConfig.saveProvider({
      name: "Gemini Pro",
      protocol: "gemini-official",
      baseUrl: GEMINI_OFFICIAL_BASE_URL,
      models: ["gemini-2.5-pro"],
      apiKey: "AIzaTestKey",
      enabled: true,
    });
    const catalog = globalConfig.getProviderCredentials(gemProv.id, "catalog")!;
    expect(globalConfig.saveProviderModelsIfUnchanged(catalog, gemProv.models)).toBe(true);
    globalConfig.updateRouting({
      script: { source: "provider", sourceId: gemProv.id, modelId: "gemini-2.5-pro" },
      image: null,
      video: null,
      tts: null,
    });

    const scriptText = [
      "第1场 老渡口夜雨",
      "夜雨淅沥，林晚站在候船雨棚下把旧铜钥匙递向沈叔。",
      "沈叔接过钥匙，低声说：“谢谢。”",
      "林晚转身踏上末班渡船甲板，铁链缓缓收起。",
      "汽笛声渐渐散去，那艘末班渡船终于隐没在漆黑的江面雨幕之中。",
      "（全剧终）",
    ].join("\n");

    const ws = projects.createProject({
      name: "最后一班渡船·拆镜审片",
      aspectRatio: "16:9",
      initialScript: scriptText,
    });
    const projectId = ws.project.id;
    const episodeId = ws.episodes[0]!.id;

    // 1. Gemini Pro splits into 1 scene, 5 shots; Shot 5 paraphrases ending visually as "渡船驶入雨幕"
    const gemini5ShotJson = JSON.stringify({
      assets: [
        { kind: "character", name: "林晚", description: "深蓝雨衣女子" },
        { kind: "character", name: "沈叔", description: "老渡工" },
        { kind: "scene", name: "老渡口", description: "雨夜江边老渡口" },
      ],
      scenes: [
        {
          title: "第1场 · 老渡口夜雨",
          summary: "雨夜交接钥匙后渡船离岸驶入雨幕",
          shots: [
            { title: "镜 01 · 雨棚停步", scale: "中景", cameraMove: "缓推", durationSec: 4, visualPrompt: "夜雨淅沥，林晚站在候船雨棚下伸手递出旧铜钥匙", dialogue: "", speaker: "", subtitle: "", characters: ["林晚", "沈叔"] },
            { title: "镜 02 · 接钥道谢", scale: "近景", cameraMove: "固定", durationSec: 3, visualPrompt: "沈叔双手接过旧铜钥匙握紧", dialogue: "谢谢。", speaker: "沈叔", subtitle: "谢谢。", characters: ["沈叔"] },
            { title: "镜 03 · 踏上甲板", scale: "中景", cameraMove: "跟拍", durationSec: 4, visualPrompt: "林晚转身踏上末班渡船湿滑甲板", dialogue: "", speaker: "", subtitle: "", characters: ["林晚"] },
            { title: "镜 04 · 铁链收起", scale: "特写", cameraMove: "固定", durationSec: 3, visualPrompt: "渡船铁链缓缓收起，船身离岸", dialogue: "", speaker: "", subtitle: "", characters: [] },
            { title: "镜 05 · 收尾远景", scale: "远景", cameraMove: "缓拉", durationSec: 5, visualPrompt: "大远景缓拉，老旧渡船驶入茫茫雨幕，船尾灯影渐远", dialogue: "", speaker: "", subtitle: "", characters: [] },
          ],
        },
      ],
    });

    let nextModelReply = gemini5ShotJson;
    const mockGeminiFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          outputs: [{ type: "text", text: nextModelReply }],
          usage: { total_input_tokens: 1200, total_output_tokens: 640, total_tokens: 1840 },
        }),
        { status: 200 },
      );

    const director = new DirectorService(projects, globalConfig, oauth, mockGeminiFetch);
    const okPropRes = await director.proposeSplit({ projectId, episodeId, mode: "ai" });
    expect(okPropRes.ok).toBe(true);
    expect(okPropRes.proposal?.grounding?.endingCovered).toBe(true);
    expect(okPropRes.proposal?.reviewReport?.issues.filter((i) => i.category === "ending_uncovered")).toHaveLength(0);

    // Normal 1-click backend apply succeeds cleanly!
    const okApply = director.applyProposal({
      projectId,
      episodeId,
      proposal: okPropRes.proposal!,
    });
    expect(okApply.ok).toBe(true);
    // Bonus check for Fix 1: scene locationAssetId was auto-bound to a matching "老渡口*" scene asset even though locationName was omitted!
    const boundScene = okApply.workspace!.scenes.find((s) => s.episodeId === episodeId)!;
    const boundAsset = okApply.workspace!.assets.find((a) => a.id === boundScene.locationAssetId);
    expect(boundAsset?.kind).toBe("scene");
    expect(boundAsset?.name).toContain("老渡口");

    expectMixedEndingCoverage(okPropRes.proposal!);
    // 2. Now simulate a genuinely truncated proposal (stops at Shot 2, missing the ferry departure ending)
    nextModelReply = JSON.stringify({
      assets: [],
      scenes: [
        {
          title: "第1场 · 老渡口夜雨",
          summary: "截断测试",
          shots: [
            { title: "镜 01 · 雨棚停步", scale: "中景", cameraMove: "缓推", durationSec: 4, visualPrompt: "林晚站在候船雨棚下递出旧铜钥匙", dialogue: "", speaker: "", subtitle: "", characters: ["林晚"] },
            { title: "镜 02 · 接钥道谢", scale: "近景", cameraMove: "固定", durationSec: 3, visualPrompt: "沈叔接过旧铜钥匙", dialogue: "谢谢。", speaker: "沈叔", subtitle: "谢谢。", characters: ["沈叔"] },
          ],
        },
      ],
    });
    const truncPropRes = await director.proposeSplit({ projectId, episodeId, mode: "ai" });
    expect(truncPropRes.ok).toBe(true);
    expect(truncPropRes.proposal?.grounding?.endingCovered).toBe(false);

    // Backend MUST block unconfirmed adoption when review flagged ending_uncovered!
    const blockedApply = director.applyProposal({
      projectId,
      episodeId,
      proposal: truncPropRes.proposal!,
    });
    expect(blockedApply.ok).toBe(false);
    expect(blockedApply.message).toContain("未覆盖剧本结尾");
    expect(projects.openProject(projectId).shots.filter((s) => s.episodeId === episodeId)).toHaveLength(5);

    // Explicit user override succeeds
    const forcedApply = director.applyProposal({
      projectId,
      episodeId,
      proposal: truncPropRes.proposal!,
      allowIncompleteEnding: true,
    });
    expect(forcedApply.ok).toBe(true);

    // Negated final action & title-only departure MUST flag ending_uncovered and block backend apply; comma speech + action passes!
    const scenes5 = JSON.parse(gemini5ShotJson).scenes;
    nextModelReply = JSON.stringify({ assets: [], scenes: [{ ...scenes5[0], shots: [...scenes5[0].shots.slice(0, 4), { ...scenes5[0].shots[4], visualPrompt: "渡船没有驶入雨幕，停在码头" }] }] });
    const negRes = await director.proposeSplit({ projectId, episodeId, mode: "ai", softTargetShotsPerScene: 14 });
    expect(negRes.ok, negRes.message).toBe(true);
    expect(negRes.proposal?.grounding?.endingCovered).toBe(false);
    expect(negRes.proposal?.reviewReport?.issues.some((i) => i.category === "ending_uncovered")).toBe(true);
    expect(director.applyProposal({ projectId, episodeId, proposal: negRes.proposal! }).ok).toBe(false);

    nextModelReply = JSON.stringify({ assets: [], scenes: [{ ...scenes5[0], shots: [...scenes5[0].shots.slice(0, 4), { ...scenes5[0].shots[4], title: "镜 05 · 渡船驶入雨幕", visualPrompt: "沈叔站在雨棚下收拾缆绳" }] }] });
    const titleRes = await director.proposeSplit({ projectId, episodeId, mode: "ai", softTargetShotsPerScene: 15 });
    expect(titleRes.ok, titleRes.message).toBe(true);
    expect(titleRes.proposal?.grounding?.endingCovered).toBe(false);
    expect(titleRes.proposal?.reviewReport?.issues.some((i) => i.category === "ending_uncovered")).toBe(true);
    expect(director.applyProposal({ projectId, episodeId, proposal: titleRes.proposal! }).ok).toBe(false);

    projects.updateEpisode({ projectId, episodeId, scriptText: "沈叔低声说，谢谢。渡船驶入雨幕。" });
    nextModelReply = JSON.stringify({ assets: [], scenes: [{ title: "第1场", summary: "", shots: [scenes5[0].shots[1], scenes5[0].shots[4]] }] });
    const commaProp = await director.proposeSplit({ projectId, episodeId, mode: "ai" });
    expect(commaProp.ok, commaProp.message).toBe(true);
    expect(commaProp.proposal?.grounding?.endingCovered).toBe(true);
    expect(commaProp.proposal?.grounding?.missingDialogues).toEqual([]);
    expect(director.applyProposal({ projectId, episodeId, proposal: commaProp.proposal! }).ok).toBe(true);
  });

  it("Fix 4: routes Cloud PC remote API calls through Chromium net.fetch (with cross-realm FormData & zero duplicate POSTs) while keeping loopback direct", async () => {
    const netCalls: Array<{ url: string; method: string; contentType: string | null; bodyByteLen: number; bypass: boolean }> = [];
    let fallbackCalls = 0;

    const brokenCloudNodeUndiciFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      fallbackCalls += 1;
      if (url.startsWith("http://127.0.0.1:")) {
        return new Response(JSON.stringify({ local: true }), { status: 200 });
      }
      throw new TypeError("fetch failed: ConnectTimeoutError (Node undici bypassed OS proxy/CA)");
    };

    const chromiumElectronNet = {
      fetch: async (url: string, init?: RequestInit & { bypassCustomProtocolHandlers?: boolean }) => {
        const headers = new Headers(init?.headers);
        const body = init?.body;
        const bodyByteLen =
          body instanceof ArrayBuffer
            ? body.byteLength
            : typeof body === "string"
              ? Buffer.byteLength(body)
              : 0;
        netCalls.push({
          url,
          method: (init?.method ?? "GET").toUpperCase(),
          contentType: headers.get("content-type"),
          bodyByteLen,
          bypass: Boolean(init?.bypassCustomProtocolHandlers),
        });
        return new Response(
          JSON.stringify({ models: [{ name: "models/gemini-2.5-pro" }] }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
    };

    const desktopFetch = createDesktopFetcher({
      electronNet: chromiumElectronNet,
      isElectronReady: () => true,
      fallbackFetch: brokenCloudNodeUndiciFetch,
    });

    // 1. Direct Gemini official HTTPS connectivity succeeds on Cloud PC via Chromium net.fetch without any localhost proxy!
    const conn = await testProviderConnectivity(
      {
        providerId: "prv_gemini_cloud",
        protocol: "gemini-official",
        baseUrl: GEMINI_OFFICIAL_BASE_URL,
        apiKey: "AIzaCloudPcDirectKey",
        secondaryKey: null,
      },
      desktopFetch,
    );
    expect(conn.ok).toBe(true);
    expect(netCalls).toHaveLength(1);
    expect(netCalls[0]?.bypass).toBe(true);
    expect(fallbackCalls).toBe(0);

    // 2. Cross-realm FormData (multipart image upload) serializes cleanly into ArrayBuffer + multipart boundary
    const form = new FormData();
    form.append("model", "gpt-image-1");
    form.append("image[]", new Blob([Buffer.from([0x89, 0x50, 0x4e, 0x47])], { type: "image/png" }), "dock.png");
    const uploadRes = await desktopFetch("https://api.openai.com/v1/images/edits", {
      method: "POST",
      body: form,
    });
    expect(uploadRes.status).toBe(200);
    expect(netCalls[1]?.method).toBe("POST");
    expect(netCalls[1]?.contentType).toMatch(/^multipart\/form-data;\s*boundary=/i);
    expect(netCalls[1]?.bodyByteLen).toBeGreaterThan(80);

    // 3. Loopback (127.0.0.1) bypasses Chromium external proxy and hits loopback directly
    const localRes = await desktopFetch("http://127.0.0.1:8188/system_stats");
    expect(localRes.status).toBe(200);
    expect(fallbackCalls).toBe(1);
    expect(netCalls).toHaveLength(2);

    // 4. Non-idempotent POST failure NEVER retries on fallbackFetch (0 duplicate billing risk)
    const failingNetFetcher = createDesktopFetcher({
      electronNet: {
        fetch: async () => {
          throw new TypeError("net::ERR_CONNECTION_RESET");
        },
      },
      isElectronReady: () => true,
      fallbackFetch: brokenCloudNodeUndiciFetch,
    });
    const beforeFallback = fallbackCalls;
    await expect(
      failingNetFetcher("https://generativelanguage.googleapis.com/v1beta/models/veo:predictLongRunning", {
        method: "POST",
        body: JSON.stringify({ prompt: "paid" }),
      }),
    ).rejects.toThrow("ERR_CONNECTION_RESET");
    expect(fallbackCalls).toBe(beforeFallback);
  });
});
