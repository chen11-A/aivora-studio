import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runZeroTokenContinuityLint, lintDialogueVoiceTags } from "../../shared/continuity-linter";
import { buildCleanGridStoryboardPrompt, distillMotionOnlyVideoPrompt } from "../../shared/prompt-distiller";
import { analyzeShortDramaEpisodeBeats } from "../../shared/short-drama-diagnostics";
import { computeOtsReversePair, compileSpatialBlockingPromptLine, describeCameraTrajectoryPrompt } from "../../shared/spatial-camera-axis";
import { buildWanVaceManifest, roundToMultipleOf16, roundWanVaceFrameCount } from "../../shared/spatial-camera-export";
import { solveOrthogonalPerspective } from "../../shared/spatial-perspective-solver";
import type { Shot } from "../../shared/types/domain";
import { ShotSpatialBlockingSchema } from "../../shared/types/spatial-stage";
import { AmbiguousRemoteError } from "../providers/video-task-runtime";
import { runLipSyncRequest, runStsVoiceSwapRequest, synthesizeElevenLabsTts } from "../providers/dialogue-media-adapters";
import { extractDialogueTurnsFromParagraph } from "../skills/cast-extractor";
import { resolveActiveSkillPromptBlock, writeActiveSkills } from "../skills/active-skills";
import { syncSceneContinuityStatesFromAppliedEpisode } from "../skills/director-apply-continuity";
import { buildOfflinePerformanceSheet } from "../skills/performance-sheet";
import { SkillMdRegistry } from "../skills/skill-md-registry";
import { GlobalConfigStore } from "../storage/global-store";
import { ProjectStore } from "../storage/project-store";
import { V3_PRODUCTION_MIGRATIONS } from "../storage/schema-v3-migration";
import { openSqlite } from "../storage/sqlite-driver";
import { initProjectSchema } from "../storage/schema";
import { buildAigcMetadataFfmpegArgs, buildAigcWatermarkDrawtextFilter } from "./aigc-compliance";
import { syncEpisodeShotDurationsToSpeech } from "./audio-first-sync";
import { probeFfmpegStatus, runMediaBinary } from "./ffmpeg-locator";
import { exportJianyingDraftBundle } from "./jianying-exporter";
import { buildDialogueMicroFadeFilter, buildRoomToneLavfiSource, inferRoomTonePreset } from "./room-tone";
import { spliceVideoSegmentRetake } from "./segment-retake";
import { buildColorMatchFilter, matchShotMediaColorToReference, probeFrameColorStats } from "./shot-color-match";
import { translateEpisodeSubtitlesForDubbing } from "./subtitle-translate-service";
import { inspectShotVisuals } from "./visual-review-service";
import { extractCleanWavForSts, muxVoiceSwappedAudioLossless } from "./voice-stem-prep";
import { createSecretVault } from "../auth/secret-vault";

const tmpRoots: string[] = [];
const closers: Array<() => void> = [];
function makeTmp(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tmpRoots.push(dir);
  return dir;
}

afterEach(() => {
  while (closers.length > 0) {
    closers.pop()!();
  }
  while (tmpRoots.length > 0) {
    rmSync(tmpRoots.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

function makeShot(partial: Partial<Shot> & { id: string }): Shot {
  return {
    sceneId: "sc_1",
    episodeId: "ep_1",
    orderIndex: 0,
    title: "镜 01",
    scale: "中景",
    cameraMove: "固定",
    durationSec: 3,
    trimInSec: 0,
    trimOutSec: 0,
    visualPrompt: "",
    negativePrompt: "",
    dialogue: "",
    speechStyle: "",
    speaker: "",
    speakerAssetId: null,
    speakerStatus: "none",
    subtitle: "",
    sourceSpan: null,
    keyBeat: false,
    keyBeatReason: "",
    videoPlanMode: "paid_video",
    characterAssetIds: [],
    selectedImageTakeId: null,
    selectedVideoTakeId: null,
    selectedSpeechTakeId: null,
    updatedAt: new Date().toISOString(),
    ...partial,
  };
}

describe("v3 Roadmap — Phase 0–3 End-to-End Coverage", () => {
  it("loads active SKILL.md prompt block for screenplay & storyboard stages", () => {
    const dir = makeTmp("aivora-skill-");
    const reg = new SkillMdRegistry(path.join(dir, ".aivora", "skills"));
    const md = "---\nname: 悬疑快节奏\nversion: 1.0.0\nstage: storyboard\n---\n每 2 秒制造眼神或物证反差。\n";
    const saved = reg.saveSkill("suspense-fast", md);
    writeActiveSkills(dir, { screenplaySkillId: "screenplay-default", storyboardSkillId: saved.id });
    const resolved = resolveActiveSkillPromptBlock(dir, "storyboard");
    expect(resolved?.name).toBe("悬疑快节奏");
    expect(resolved?.block).toContain("眼神或物证反差");
  });

  it("runs zero-token continuity linter & dialogue voice tag checks", () => {
    const shots = [
      makeShot({ id: "s1", orderIndex: 0, scale: "特写", visualPrompt: "正面平视面部，不要看镜头，锁好门", speaker: "林晚", dialogue: "[whispers] [shouts] 你听我说呵呵" }),
      makeShot({ id: "s2", orderIndex: 1, scale: "特写", visualPrompt: "再次去锁门", speaker: "林晚", dialogue: "这是一句超过二十二个字的特别长的单镜台词很容易让口型崩溃 [sighs]" }),
    ];
    const issues = runZeroTokenContinuityLint({ shots, stylePreset: "3D国漫半写实" });
    const codes = new Set(issues.map((i) => i.code));
    expect(codes.has("STYLE_3D_FLAT_CLOSEUP")).toBe(true);
    expect(codes.has("DEAD_STARE_NEGATIVE_PROMPT")).toBe(true);
    expect(codes.has("REPEATED_COMPLETED_ACTION")).toBe(true);
    expect(codes.has("STATIC_MONOLOGUE_STREAK")).toBe(true);
    expect(codes.has("LONG_SINGLE_LINE")).toBe(true);
    expect(codes.has("TTS_TAG_CONFLICT")).toBe(true);
    expect(codes.has("TTS_TAG_TRAILING")).toBe(true);
    expect(lintDialogueVoiceTags("呵呵，你也配？").some((i) => i.code === "TTS_LITERAL_HEHE")).toBe(true);
    expect(lintDialogueVoiceTags("[sighs] 你终于来了").length).toBe(0);
    // Multi-turn split suppresses LONG_SINGLE_LINE warning
    const splitShot = makeShot({
      id: "s3",
      dialogue: "这是一句超过二十二个字的特别长的单镜台词但是我已经拆成两句了",
      dialogueTurns: [
        { id: "t1", speaker: "林晚", text: "前一句" },
        { id: "t2", speaker: "陆照", text: "后一句" },
      ],
    });
    expect(runZeroTokenContinuityLint({ shots: [splitShot], stylePreset: "写实电影" }).some((i) => i.code === "LONG_SINGLE_LINE")).toBe(false);
  });

  it("extracts multi-turn dialogue segments without collapsing A/B speakers", () => {
    const turns = extractDialogueTurnsFromParagraph("林晚低声说：“你来了？”陆照冷笑：“别碰门。”", ["林晚", "陆照"]);
    expect(turns).toHaveLength(2);
    expect(turns[0]).toMatchObject({ speaker: "林晚", text: "你来了？" });
    expect(turns[1]).toMatchObject({ speaker: "陆照", text: "别碰门。" });
  });

  it("analyzes short-drama retention beats (hook, dead zone, cliffhanger)", () => {
    const bad = analyzeShortDramaEpisodeBeats([makeShot({ id: "s1", durationSec: 40, visualPrompt: "拉开窗帘慢慢喝咖啡" })]);
    expect(bad.items.some((i) => i.code === "HOOK_3S_BANNED_OPENING")).toBe(true);
    expect(bad.items.some((i) => i.code === "PACING_DEAD_ZONE")).toBe(true);
    const good = analyzeShortDramaEpisodeBeats([
      makeShot({ id: "s1", orderIndex: 0, durationSec: 2.5, keyBeat: true, visualPrompt: "啪！巴掌甩下，茶杯摔碎" }),
      makeShot({ id: "s2", orderIndex: 1, durationSec: 3.0, visualPrompt: "门突然被推开，他瞳孔骤缩！" }),
    ]);
    expect(good.items.some((i) => i.code === "HOOK_3S_PASS")).toBe(true);
    expect(good.items.some((i) => i.code === "CLIFFHANGER_PASS")).toBe(true);
  });

  it("distills motion-only video prompt & builds zero-text CLEAN_GRID prompt", () => {
    const distilled = distillMotionOnlyVideoPrompt({
      visualPrompt: "瓜子脸，长发微卷，8k，masterpiece，缓缓拔剑出鞘并抬头瞪向门外",
      cameraMove: "缓推",
      durationSec: 4,
      hasLockedFirstFrame: true,
    });
    expect(distilled).not.toContain("masterpiece");
    expect(distilled).toContain("拔剑出鞘");
    const grid = buildCleanGridStoryboardPrompt({ layout: "2x2", sceneTitle: "雨夜书店", sceneDesc: "暖灯木架", shotBeats: ["全景", "近景"], aspectRatio: "16:9" });
    expect(grid).toContain("零文字");
    expect(grid).toContain("2×2");
  });

  it("verifies schema v3 migration idempotency, persistence of variants/voiceProfile/turns/overrides, & scene_continuity_states sync", () => {
    const root = makeTmp("aivora-v3db-");
    const store = new ProjectStore(root);
    closers.push(() => store.closeAll());
    const created = store.createProject({ name: "v3工程", aspectRatio: "16:9" });
    const pid = created.project.id;
    const ep = created.episodes[0]!;
    const shot = created.shots[0]!;
    const char = store.createAsset({ projectId: pid, kind: "character", name: "林晚" });

    store.updateAsset({
      projectId: pid,
      assetId: char.id,
      variants: [{ id: "v1", label: "雨夜湿衣", description: "湿透外套", mediaPath: null, mediaSha256: null, baseLookDerived: true }],
      voiceProfile: { voiceId: "fish_linwan", refAudioPath: null, speed: 1.05, styleNotes: "冷静", pronunciationDict: { "陆照": "陆 zhào" } },
    });
    store.updateShot({
      projectId: pid,
      shotId: shot.id,
      characterAssetIds: [char.id],
      dialogueTurns: [{ id: "t1", speaker: "林晚", text: "别动。" }],
      assetVariantMap: { [char.id]: "v1" },
      modelOverride: { draftQuality: true },
    });

    const reloaded = store.openProject(pid);
    expect(reloaded.assets.find((a) => a.id === char.id)?.variants?.[0]?.label).toBe("雨夜湿衣");
    expect(reloaded.assets.find((a) => a.id === char.id)?.voiceProfile?.voiceId).toBe("fish_linwan");
    expect(reloaded.shots[0]?.dialogueTurns?.[0]?.text).toBe("别动。");
    expect(reloaded.shots[0]?.assetVariantMap?.[char.id]).toBe("v1");
    expect(reloaded.shots[0]?.modelOverride?.draftQuality).toBe(true);

    // Re-running v3 migration must be strictly idempotent
    store.withProjectDb(pid, (db, dirPath) => {
      V3_PRODUCTION_MIGRATIONS.forEach((m) => m.apply(db));
      // No director prop continuity → must NOT create rows (would silently enable the strict v2 gate)
      syncSceneContinuityStatesFromAppliedEpisode(db, pid, ep.id, dirPath);
      expect(db.all("SELECT * FROM scene_continuity_states").length).toBe(0);
    });
    const curWs = store.openProject(pid);
    const baseSheet = buildOfflinePerformanceSheet(curWs, curWs.shots[0]!);
    store.updateShot({
      projectId: pid,
      shotId: shot.id,
      performanceSheet: { ...baseSheet, continuityOut: { propHolders: [{ propName: "铜钥匙", holder: "林晚", hand: "right" }] } },
    });
    store.withProjectDb(pid, (db, dirPath) => {
      syncSceneContinuityStatesFromAppliedEpisode(db, pid, ep.id, dirPath);
      syncSceneContinuityStatesFromAppliedEpisode(db, pid, ep.id, dirPath);
      const rows = db.all("SELECT * FROM scene_continuity_states");
      expect(rows.length).toBe(1);
      expect(JSON.stringify(rows[0])).toContain("铜钥匙");
    });


    // Export Jianying draft bundle
    const jyDir = path.join(root, "jy_out");
    const jy = exportJianyingDraftBundle({ workspace: reloaded, episodeId: ep.id, outputDir: jyDir });
    expect(jy.ok).toBe(true);
    expect(existsSync(path.join(jyDir, "draft_content.json"))).toBe(true);
    expect(existsSync(path.join(jyDir, "draft_meta_info.json"))).toBe(true);

    // Direct sqlite migration test on clean DB
    const cleanDb = openSqlite(path.join(root, "clean.db"));
    initProjectSchema(cleanDb, root);
    const cols = cleanDb.all<{ name: string }>("PRAGMA table_info(shots)").map((c) => c.name);
    expect(cols).toContain("dialogue_turns_json");
    expect(cols).toContain("model_override_json");
    cleanDb.close();
  });

  it("solves fSpy orthogonal 2-VP perspective, OTS reverse pair, CameraCtrl/VACE export, and turnaround hysteresis", () => {
    const res = solveOrthogonalPerspective({
      width: 1280,
      height: 720,
      xAxisLines: [
        { a: { x: 100, y: 600 }, b: { x: 300, y: 400 } },
        { a: { x: 100, y: 200 }, b: { x: 300, y: 320 } },
      ],
      zAxisLines: [
        { a: { x: 1180, y: 600 }, b: { x: 960, y: 400 } },
        { a: { x: 1180, y: 200 }, b: { x: 960, y: 320 } },
      ],
    });
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.calibration.vFovDeg).toBeGreaterThan(15);

    const blocking = ShotSpatialBlockingSchema.parse({
      actors: [
        { assetId: "a", label: "甲", colorHex: "#38bdf8", startPos: [-1.2, 0, 0], endPos: [-1.2, 0, 0], yawDeg: 90 },
        { assetId: "b", label: "乙", colorHex: "#f59e0b", startPos: [1.2, 0, 0], endPos: [1.2, 0, 0], yawDeg: -90 },
      ],
      cameraStart: { position: [0, 1.5, 4], target: [0, 1.3, 0], fovDeg: 40 },
      cameraEnd: { position: [0, 1.5, 3], target: [0, 1.3, 0], fovDeg: 40 },
    });
    const pair = computeOtsReversePair(blocking);
    expect(pair).not.toBeNull();
    expect(compileSpatialBlockingPromptLine(blocking)).toContain("画面左侧固定为甲");
    expect(describeCameraTrajectoryPrompt(blocking)).toMatch(/前推|推进/);

    expect(roundWanVaceFrameCount(80)).toBe(81);
    expect(roundToMultipleOf16(722)).toBe(720);
    const manifest = buildWanVaceManifest({ blocking, fps: 24, durationSec: 3, width: 1280, height: 720 });
    expect(manifest.cameraCtrlTxt.split("\n").length).toBeGreaterThan(10);
  });

  it("enforces honest errors & AmbiguousRemoteError on dialogue/vision/translate adapters", async () => {
    const root = makeTmp("aivora-http-");
    const store = new ProjectStore(root);
    closers.push(() => store.closeAll());
    const vault = createSecretVault({
      isEncryptionAvailable: () => true,
      encryptString: (s) => Buffer.from(s, "utf8"),
      decryptString: (b) => b.toString("utf8"),
    });
    const cfg = new GlobalConfigStore(root, vault);
    closers.push(() => cfg.close());
    const created = store.createProject({ name: "诚实测试", aspectRatio: "16:9" });

    // No vision route -> honest error
    const noVision = await inspectShotVisuals({ projects: store, globalConfig: cfg, projectId: created.project.id, shotId: created.shots[0]!.id });
    expect(noVision.ok).toBe(false);

    // HTTP 503 on billed POST -> AmbiguousRemoteError (never auto-retried!)
    const fetch503: typeof fetch = async () => new Response("upstream down", { status: 503 });
    await expect(synthesizeElevenLabsTts({ baseUrl: "https://api.test", apiKey: "k", voiceId: "v", text: "你好" }, fetch503)).rejects.toThrow(AmbiguousRemoteError);
    await expect(runLipSyncRequest({ baseUrl: "https://api.test", apiKey: "k", modelId: "m", videoBase64: "AA==", audioBase64: "AA==", audioMime: "audio/wav" }, fetch503)).rejects.toThrow(AmbiguousRemoteError);
    await expect(runStsVoiceSwapRequest({ protocol: "sts-elevenlabs", modelId: "test-model", voiceId: "voice", baseUrl: "https://api.test", apiKey: "k", sourceWavBytes: Buffer.from("RIFF") }, fetch503)).rejects.toThrow(AmbiguousRemoteError);

    // Subtitle translate without script route -> honest error
    const trFail = await translateEpisodeSubtitlesForDubbing({ workspace: created, episodeId: created.episodes[0]!.id, targetLang: "English", globalConfig: cfg });
    expect(trFail.ok).toBe(false);

    // Room tone & AIGC compliance strings
    expect(inferRoomTonePreset("暴雨打在窗外")).toBe("rain_window");
    expect(buildRoomToneLavfiSource("quiet_room", 3)).toContain("anoisesrc");
    expect(buildDialogueMicroFadeFilter(2.5)).toContain("afade=");
    expect(buildAigcWatermarkDrawtextFilter("AI生成")).toContain("drawtext=");
    expect(buildAigcMetadataFfmpegArgs({ author: "tester" })).toContain("-metadata");

    // Audio-first sync helper
    const syncRes = syncEpisodeShotDurationsToSpeech({ projects: store, projectId: created.project.id, episodeId: created.episodes[0]!.id });
    expect(syncRes.ok).toBe(true);
  });

  it("runs real FFmpeg color-match, segment-retake, and STS wav extract/mux end-to-end", async () => {
    const ff = await probeFfmpegStatus();
    if (!ff.available || !ff.ffmpegPath) return;
    const dir = makeTmp("aivora-ffv3-");
    const vidA = path.join(dir, "a.mp4");
    const vidB = path.join(dir, "b.mp4");
    const cmOut = path.join(dir, "cm.mp4");
    const rtOut = path.join(dir, "rt.mp4");
    const wavOut = path.join(dir, "a.wav");
    const muxOut = path.join(dir, "mux.mp4");

    await runMediaBinary(ff.ffmpegPath, ["-y", "-f", "lavfi", "-i", "color=c=0x223355:s=320x180:d=4:r=24", "-f", "lavfi", "-i", "sine=f=440:d=4", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", vidA]);
    await runMediaBinary(ff.ffmpegPath, ["-y", "-f", "lavfi", "-i", "color=c=0xcc9966:s=320x180:d=2:r=24", "-f", "lavfi", "-i", "sine=f=520:d=2", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", vidB]);

    const sA = await probeFrameColorStats(vidA);
    const sB = await probeFrameColorStats(vidB);
    expect(sB.luma).toBeGreaterThan(sA.luma);
    expect(buildColorMatchFilter(sA, sB)).toContain("colorbalance=");
    const cm = await matchShotMediaColorToReference({ sourceAbsPath: vidA, referenceAbsPath: vidB, outputAbsPath: cmOut });
    expect(cm.ok).toBe(true);
    expect(existsSync(cmOut)).toBe(true);

    const choice = { baseVideoAbsPath: vidA, replacementAbsPath: vidB, inSec: 60 / 24, outSec: 63 / 24, outputAbsPath: rtOut };
    expect((await spliceVideoSegmentRetake(choice)).ok).toBe(false);
    expect((await spliceVideoSegmentRetake({ ...choice, window: { first: 45, actionFirst: 45, actionLast: 48 } })).message).toContain("原速无解");
    expect(existsSync(rtOut)).toBe(false);
    const rt = await spliceVideoSegmentRetake({ ...choice, window: { first: 46, actionFirst: 46, actionLast: 48 } });
    expect(rt.message).toContain("补片第 46–48 帧");
    expect(rt.ok, rt.message).toBe(true);
    expect(rt.replacedDurationSec).toBe(0.125);
    expect(rt.message).toContain("第 61–63 帧");
    const invalid = await spliceVideoSegmentRetake({ baseVideoAbsPath: vidA, replacementAbsPath: vidB,
      inSec: 0.5, outSec: 1.2, outputAbsPath: path.join(dir, "off-grid.mp4") });
    expect(invalid.ok).toBe(false);
    expect(invalid.message).toContain("整帧");
    expect(existsSync(rtOut)).toBe(true);

    const ex = await extractCleanWavForSts({ videoAbsPath: vidA, outputWavAbsPath: wavOut });
    expect(ex.ok).toBe(true);
    const mx = await muxVoiceSwappedAudioLossless({ videoAbsPath: vidA, swappedAudioAbsPath: wavOut, outputVideoAbsPath: muxOut });
    expect(mx.ok).toBe(true);
    expect(existsSync(muxOut)).toBe(true);
    mkdirSync(path.join(dir, "ok"), { recursive: true });
    writeFileSync(path.join(dir, "ok", "done"), readFileSync(muxOut).subarray(0, 8));
  }, 60_000);

  it("keeps ipc-contract runtime imports pure so sandboxed Electron preload never requires zod", () => {
    const contractSrc = readFileSync(path.resolve(__dirname, "../../shared/ipc-contract.ts"), "utf8");
    const runtimeImports = contractSrc
      .split(/\r?\n/)
      .filter((line) => /^import\s+(?!type\b)/.test(line.trim()));
    // Every runtime import in ipc-contract must come from a pure zero-dep *-ipc / workbench constants module
    for (const imp of runtimeImports) {
      expect(imp).not.toContain("v3-production");
      const m = imp.match(/from\s+["'](\.[^"']+)["']/);
      if (m?.[1]) {
        const depSrc = readFileSync(path.resolve(__dirname, "../../shared", `${m[1]}.ts`), "utf8");
        expect(depSrc).not.toMatch(/from\s+["']zod["']/);
      }
    }
    const builtPreload = path.resolve(__dirname, "../../../out/preload/index.js");
    if (existsSync(builtPreload)) {
      const preloadJs = readFileSync(builtPreload, "utf8");
      expect(preloadJs).not.toContain('require("zod")');
    }
  });
});

