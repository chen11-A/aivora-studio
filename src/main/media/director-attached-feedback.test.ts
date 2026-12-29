import { runFeedbackCommand } from "../skills/feedback-candidate";
import { probeFfmpegStatus, runMediaBinary } from "./ffmpeg-locator";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildDirectorShotAssistantConnection, buildDirectorShotAssistantContext } from "../../shared/director-assistant-context";
import { previewTimelineSnapshotKey } from "../../shared/preview-timeline";
import { OAuthManager } from "../auth/auth-manager";
import { createSecretVault } from "../auth/secret-vault";
import { DirectorService } from "../skills/director-service";
import { runDirectorShotFeedbackAssist } from "../skills/director-feedback-assist";
import { GlobalConfigStore } from "../storage/global-store";
import { listFeedbackAttempts, listShotFeedbackAiTurns, listShotFeedbackBundle, saveShotFeedback } from "../storage/shot-feedback";
import { ProjectStore } from "../storage/project-store";

// Minimal valid 1x1 PNG bytes
const TINY_PNG = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360f8cf000001050101e226059b0000000049454e44ae426082",
  "hex",
);

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

function makeSseResponse(text: string): Response {
  const sse = [
    `data: ${JSON.stringify({ type: "response.output_text.delta", delta: text })}`,
    `data: ${JSON.stringify({ type: "response.completed", response: { output: [{ content: [{ type: "output_text", text }] }] } })}`,
    "data: [DONE]",
    "",
  ].join("\n\n");
  return new Response(sse, { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

function setupChatGptVisionHarness(imageInputs: Record<string, "declared" | "unknown">) {
  const root = mkdtempSync(path.join(tmpdir(), "aivora-gpt-still-"));
  const projects = new ProjectStore(path.join(root, "ws"));
  const vault = createSecretVault({
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => "dpapi",
    encryptString: (s) => Buffer.from(s),
    decryptString: (b) => b.toString(),
  });
  const globalConfig = new GlobalConfigStore(path.join(root, "config"), vault);
  cleanups.push(() => {
    projects.closeAll();
    globalConfig.close();
    rmSync(root, { recursive: true, force: true });
  });

  globalConfig.saveOAuthSession({
    providerId: "chatgpt-web",
    status: "connected",
    accountLabel: "tester@example.com",
    models: ["gpt-5.4"],
    catalog: {
      names: { "gpt-5.4": "GPT-5.4" },
      fetchedAt: new Date().toISOString(),
      listedCount: 1,
      imageInputs,
    },
    sessionPayload: {
      subject: "fixture", scopes: ["openid", "resource.invoke", "chatgpt.tokens.use.direct"], clientId: "fixture", accessToken: "fake-chatgpt-token",
      refreshToken: "fake-refresh",
      expiresAtMs: Date.now() + 3_600_000,
      email: "tester@example.com",
    },
  });
  globalConfig.updateRouting({
    ...globalConfig.getSnapshot().routing,
    script: { source: "oauth", sourceId: "chatgpt-web", modelId: "gpt-5.4" },
  });

  const ws = projects.createProject({ name: "晚照书店看图测试", aspectRatio: "16:9" });
  const projectId = ws.project.id;
  const shotId = ws.shots[0]!.id;
  const pngPath = path.join(root, "frame.png");
  writeFileSync(pngPath, TINY_PNG);
  const imported = projects.importShotTakeFromPath({
    projectId,
    shotId,
    kind: "image",
    sourceFilePath: pngPath,
    providerInfoLabel: "test-still",
  });
  const take = imported.takes.find((t) => t.shotId === shotId && t.kind === "image" && t.isSelected)!;
  const frameSha = createHash("sha256").update(TINY_PNG).digest("hex");

  return { root, projects, globalConfig, projectId, shotId, take, frameSha };
}

describe("Shot feedback and candidate round trip", () => {
  it("only sends the approved annotation fields and rechecks the selected note at dispatch", async () => {
    const { projects, globalConfig, projectId, shotId, take } = setupChatGptVisionHarness({});
    const ws = projects.openProject(projectId);
    const anchor = { projectId, shotId, expectedTakeId: take.id, episodeTimeSec: 1.2, sourceTimeSec: 0,
      expectedEpisodeDigest: previewTimelineSnapshotKey(ws, ws.shots[0]!.episodeId) };
    const note = await saveShotFeedback(projects, { ...anchor, text: "调整光线", annotations: [
      { id: "private-rect-id", kind: "rect", x: .25, y: .4, w: .2, h: .15, label: "主体" },
      { id: "private-pin-id", kind: "pin", x: .78, y: .18, label: "高光" },
    ] });
    await saveShotFeedback(projects, { ...anchor, text: note.text, annotations: [
      { id: "unselected", kind: "pin", x: .1, y: .5, label: "未选标签" },
    ] });
    const selected = listShotFeedbackBundle(projects, projectId, shotId).items.find(n => n.id === note.id)!;
    const plain = buildDirectorShotAssistantContext(ws, shotId);
    expect(plain).not.toMatch(/frameAnnotations|feedbackTimecode/);
    const approvedContext = buildDirectorShotAssistantContext(ws, shotId, undefined, selected);
    expect(JSON.parse(approvedContext)).toMatchObject({
      feedbackTimecode: { episodeTimeSec: 1.2, sourceTimeSec: 0 },
      frameAnnotations: [
        { index: 1, kind: "rect", x: .25, y: .4, w: .2, h: .15, label: "主体", regionSummary: "矩形框(25%-45%, 40%-55%)" },
        { index: 2, kind: "pin", x: .78, y: .18, label: "高光", regionSummary: "点位(78%, 18%)" },
      ],
    });
    const snap = globalConfig.getSnapshot();
    const request = { projectId, shotId, feedback: note.text, feedbackId: note.id, approvedContext,
      approvedConnection: buildDirectorShotAssistantConnection(snap), approvedRoute: snap.routing.script! };
    const sent: string[] = [];
    let change: (() => void) | undefined;
    const run = (input: typeof request) => runDirectorShotFeedbackAssist(input, {
      projects, globalConfig, runTextModel: async ({ userPrompt, beforeDispatch }) => {
        change?.();
        beforeDispatch!();
        sent.push(userPrompt);
        return { ok: true, rawText: JSON.stringify({ answer: "已收到", proposal: null }), providerSummary: "mock" };
      },
    });
    expect((await run({ ...request, approvedContext: plain })).ok).toBe(false);
    expect((await run({ ...request, approvedContext: approvedContext.replace("高光", "阴影") })).ok).toBe(false);
    expect((await run(request)).ok).toBe(true);
    expect(sent[0]).toContain(approvedContext);
    expect(sent[0]).not.toMatch(/private-rect-id|private-pin-id|未选标签/);
    for (const drift of [{ sourceTimeSec: .9 }, { episodeTimeSec: 2.1 },
      { annotations: note.annotations!.map(a => ({ ...a, x: a.x + .00001 })) },
      { annotations: note.annotations!.map(a => ({ ...a, label: "变化" })) }]) {
      const replace = (record: typeof note) => projects.withProjectDb(projectId, db =>
        db.run("UPDATE shot_feedback SET record_json = ? WHERE id = ?", JSON.stringify(record), note.id));
      change = () => { replace({ ...note, ...drift }); };
      expect((await run(request)).ok).toBe(false);
      replace(note);
    }
    expect(sent).toHaveLength(1);
    expect(listFeedbackAttempts(projects, projectId, shotId).filter(a => a.status === "not_sent")).toHaveLength(4);
  });

  it("binds verified feedback to an image request, compares real locked audio and restores the selection after reopen", async () => {
    const { root, projects, globalConfig, projectId, shotId, take, frameSha } = setupChatGptVisionHarness({ "gpt-5.4": "declared" });
    const receivedBodies: string[] = [];
    const fakeFetch: typeof fetch = vi.fn(async (_url, init) => {
      receivedBodies.push(String(init?.body ?? ""));
      return makeSseResponse(
        JSON.stringify({
          answer: "从静帧看主体偏暗，建议补一束暖色侧逆光突出人物轮廓。",
          proposal: {
            refinedVisualPrompt: "暖色侧逆光照亮林晚轮廓，书店木门玻璃微反光。",
            suggestedScale: "近景",
            suggestedCameraMove: "缓推",
            suggestedDurationSec: 4,
            actionBeats: ["推开木门", "侧身收伞"],
            keyBeat: true,
            keyBeatReason: "开场建立人物状态",
          },
        }),
      );
    });
    const oauth = new OAuthManager(globalConfig, async () => undefined, fakeFetch);
    const director = new DirectorService(projects, globalConfig, oauth, fakeFetch);
    const ff = await probeFfmpegStatus();
    const clips = [path.join(root, "original.mp4"), path.join(root, "new.mp4")];
    for (const [i, file] of clips.entries()) {
      await runMediaBinary(ff.ffmpegPath!, ["-hide_banner", "-nostdin", "-y", "-f", "lavfi", "-i",
        "color=c=" + (i ? "blue" : "red") + ":s=320x180:r=25:d=2", "-f", "lavfi", "-i",
        "sine=frequency=" + (i ? 880 : 440) + ":sample_rate=48000:duration=2",
        "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", file]);
    }
    projects.updateShot({ projectId, shotId, durationSec: 1, trimInSec: 0, trimOutSec: 1 });
    const ws = projects.importShotTakeFromPath({ projectId, shotId, kind: "video", sourceFilePath: clips[0]!, durationSec: 2 });
    const snap = globalConfig.getSnapshot();

    // Tampered SHA must fail closed with 0 HTTP calls
    const badRes = await director.runShotFeedbackAssist({
      projectId,
      shotId,
      feedback: "请看图提修改建议",
      approvedContext: buildDirectorShotAssistantContext(ws, shotId),
      approvedConnection: buildDirectorShotAssistantConnection(snap),
      approvedRoute: snap.routing.script!,
      attachStillFrame: { takeId: take.id, mediaSha256: "0".repeat(64) },
    });
    expect(badRes.ok).toBe(false);
    expect(badRes.message).toContain("哈希已变化");
    expect(receivedBodies).toHaveLength(0);

    const note = await saveShotFeedback(projects, { projectId, shotId, episodeId: ws.shots[0]!.episodeId,
      note: "请看图分析光线并给出修改提案" });
    // Verified SHA calls completeChatGptResponsesStill with input_image and returns separated answer + proposal
    const okRes = await director.runShotFeedbackAssist({
      projectId,
      shotId,
      feedback: note.text, feedbackId: note.id,
      approvedContext: buildDirectorShotAssistantContext(ws, shotId),
      approvedConnection: buildDirectorShotAssistantConnection(snap),
      approvedRoute: snap.routing.script!,
      attachStillFrame: { takeId: take.id, mediaSha256: frameSha },
    });
    expect(okRes.ok, okRes.message).toBe(true);
    expect(listShotFeedbackAiTurns(projects, projectId, shotId)[0]).toMatchObject({
      feedbackId: note.id, attachedFrame: { takeId: take.id, mediaSha256: frameSha }
    });
    const original = ws.shots[0]!;
    const imported = projects.importShotTakeFromPath({ projectId, shotId, kind: "video",
      sourceFilePath: clips[1]!, durationSec: 2, preserveExistingSelection: true });
    const candidateId = imported.takes.find(t => t.kind === "video" && t.shotId === shotId && !t.isSelected)!.id;
    const key = { projectId, shotId, turnId: okRes.turnId! };
    const compare = await runFeedbackCommand(projects, { ...key, candidateId, operation: "compare" });
    expect(compare.ok, compare.message).toBe(true);
    expect(projects.openProject(projectId).shots[0]).toEqual(original);
    const hash = async (file: string, stream: string) => (await runMediaBinary(ff.ffmpegPath!, [
      "-hide_banner", "-loglevel", "error", "-i", path.join(ws.dirPath, file), "-map", stream, "-f", "md5", "-"
    ])).stdout.trim();
    const a = compare.preview!.originalMediaPath!, b = compare.preview!.candidateMediaPath!;
    expect(await hash(a, "0:a")).toBe(await hash(b, "0:a"));
    expect(await hash(a, "0:v")).not.toBe(await hash(b, "0:v"));
    const adopt = { ...key, candidateId, operation: "adopt" as const, previewToken: compare.previewToken };
    expect((await runFeedbackCommand(projects, { ...adopt, previewToken: "wrong" })).ok).toBe(false);
    const accepted = await runFeedbackCommand(projects, adopt);
    expect(accepted.ok, accepted.message).toBe(true);
    expect(accepted.workspace!.shots[0]).toMatchObject({ selectedVideoTakeId: candidateId, durationSec: 1,
      nativeAudioEnabled: false, visualPrompt: okRes.proposal!.refinedVisualPrompt });
    expect(accepted.workspace!.shots[0]!.preservedNativeAudio).toBeTruthy();
    projects.closeAll();
    expect((await runFeedbackCommand(projects, adopt)).ok).toBe(false);
    const undo = await runFeedbackCommand(projects, { ...key, operation: "undo" });
    expect(undo.ok, undo.message).toBe(true);
    expect(undo.workspace!.shots[0]).toMatchObject({ selectedVideoTakeId: original.selectedVideoTakeId,
      visualPrompt: original.visualPrompt, durationSec: original.durationSec, nativeAudioEnabled: original.nativeAudioEnabled });
    expect(listShotFeedbackAiTurns(projects, projectId, shotId)[0]!.acceptedAt).toBeNull();
    const plain = await runFeedbackCommand(projects, key);
    expect(plain.ok, plain.message).toBe(true);
    expect(plain.workspace!.shots[0]!.durationSec).toBe(4);
    const reverted = await runFeedbackCommand(projects, { ...key, operation: "undo" });
    expect(reverted.ok, reverted.message).toBe(true);
    expect(reverted.workspace!.shots[0]!.trimOutSec).toBe(original.trimOutSec);
    const reapplied = await runFeedbackCommand(projects, key);
    expect(reapplied.ok, reapplied.message).toBe(true);
    projects.updateShot({ projectId, shotId, visualPrompt: "后来手动修改" });
    expect((await runFeedbackCommand(projects, { ...key, operation: "undo" })).ok).toBe(false);
    expect(projects.openProject(projectId).shots[0]!.visualPrompt).toBe("后来手动修改");
    const second = projects.importShotTakeFromPath({ projectId, shotId, kind: "image",
      sourceFilePath: path.join(ws.dirPath, take.mediaPath), providerInfoLabel: "new frame" });
    expect(second.shots.find(s => s.id === shotId)?.selectedImageTakeId).not.toBe(take.id);
    const request = { projectId, shotId, feedback: note.text,
      approvedContext: buildDirectorShotAssistantContext(second, shotId),
      approvedConnection: buildDirectorShotAssistantConnection(snap), approvedRoute: snap.routing.script! };
    expect((await director.runShotFeedbackAssist({ ...request,
      attachStillFrame: { takeId: take.id, mediaSha256: frameSha } })).ok).toBe(false);
    expect((await director.runShotFeedbackAssist({ ...request, feedbackId: "other" })).ok).toBe(false);
    expect(okRes.answer).toContain("暖色侧逆光");
    expect(okRes.proposal?.refinedVisualPrompt).toContain("林晚轮廓");
    expect(receivedBodies).toHaveLength(1);
    expect(receivedBodies[0]).toContain("input_image");
    expect(receivedBodies[0]).toContain("data:image/png;base64,");
  }, 120_000);
});
