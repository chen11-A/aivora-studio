import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { buildDirectorShotAssistantConnection, buildDirectorShotAssistantContext } from "../../shared/director-assistant-context";
import { OAuthManager } from "../auth/auth-manager";
import { prepareRepairSheet } from "../skills/director-repair-sheet";
import { DirectorService } from "../skills/director-service";
import { GlobalConfigStore } from "../storage/global-store";
import { ProjectStore } from "../storage/project-store";
import { listFeedbackAttempts, listShotFeedbackAiTurns } from "../storage/shot-feedback";
import { probeFfmpegStatus, runMediaBinary } from "./ffmpeg-locator";
import { sampleRepairFrames } from "./repair-contact-sheet";

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), "repair-sheet-"));
  const projects = new ProjectStore(join(root, "ws"));
  const globalConfig = new GlobalConfigStore(join(root, "cfg"), {
    isAvailable: () => true, encryptToBase64: s => Buffer.from(s).toString("base64"),
    decryptFromBase64: s => Buffer.from(s, "base64").toString(),
  });
  onTestFinished(() => {
    projects.closeAll();
    globalConfig.close();
    rmSync(root, { recursive: true, force: true });
    vi.restoreAllMocks();
  });
  const account = (accountLabel: string, declared = true) => globalConfig.saveOAuthSession({
    providerId: "chatgpt-web", status: "connected", accountLabel, models: ["gpt-5.4"],
    catalog: { names: { "gpt-5.4": "GPT-5.4" }, fetchedAt: new Date().toISOString(),
      listedCount: 1, imageInputs: { "gpt-5.4": declared ? "declared" : "unknown" } },
    sessionPayload: { accessToken: "fake-token", refreshToken: "fake-refresh", expiresAtMs: Date.now() + 3600000 },
  });
  account("A");
  globalConfig.updateRouting({ ...globalConfig.getSnapshot().routing,
    script: { source: "oauth", sourceId: "chatgpt-web", modelId: "gpt-5.4" } });
  const posts: string[] = [];
  const mockFetch: typeof fetch = vi.fn(async (_url, init) => {
    posts.push(String(init?.body));
    const text = JSON.stringify({ answer: "第八格可见变化", proposal: null });
    return new Response("data: " + JSON.stringify({ type: "response.completed",
      response: { output: [{ content: [{ type: "output_text", text }] }] } }) + "\n\ndata: [DONE]\n\n",
    { headers: { "Content-Type": "text/event-stream" } });
  });
  const oauth = new OAuthManager(globalConfig, async () => undefined, mockFetch);
  const director = new DirectorService(projects, globalConfig, oauth, mockFetch);
  const project = projects.createProject({ name: "拼图", aspectRatio: "9:16" });
  const projectId = project.project.id, shotId = project.shots[0]!.id;
  const ff = await probeFfmpegStatus();
  const clip = join(root, "clip.mp4");
  await runMediaBinary(ff.ffmpegPath!, ["-nostdin", "-v", "error", "-f", "lavfi", "-i",
    "testsrc2=s=360x640:r=24:d=4", "-f", "lavfi", "-i", "anullsrc=d=4",
    "-c:v", "libx264", "-preset", "veryfast", "-c:a", "aac", clip]);
  const ws = projects.importShotTakeFromPath({ projectId, shotId, kind: "video", sourceFilePath: clip, durationSec: 4 });
  const video = ws.takes.find(t => t.kind === "video")!;
  const snap = globalConfig.getSnapshot();
  const request = { projectId, shotId, candidateTakeId: video.id, approvedRoute: snap.routing.script!,
    approvedConnection: buildDirectorShotAssistantConnection(snap), approvedContext: buildDirectorShotAssistantContext(ws, shotId, video.id) };
  const preview = async () => {
    const res = await prepareRepairSheet(request, { projects, globalConfig });
    if (!res.ok) throw new Error(res.message);
    const { takeId, versionNumber, mediaSha256, sheetSha256 } = res.evidence;
    const ask = { ...request, feedback: "请检查手部动作", attachRepairSheet: {
      takeId, versionNumber, mediaSha256, sheetSha256, previewId: res.previewId, approved: true as const,
    } };
    return { res, ask };
  };
  return { projects, globalConfig, request, account, posts, preview, oauth, director, clip: join(ws.dirPath, video.mediaPath) };
}

it("selects real first and last frames, including variable frame timing", () => {
  expect(sampleRepairFrames([1, 1.02, 1.07, 1.23]).map(f => f.timeSec)).toEqual([0, 0.02, 0.07, 0.23]);
  expect(() => sampleRepairFrames([1, 1.05, NaN, 1.08])).toThrow();
});

it("sends the exact locally previewed JPEG once, without video, audio or a text-only retry", async () => {
  const { projects, posts, preview, director, request, clip } = await fixture();
  const { res, ask } = await preview();
  expect(posts).toHaveLength(0);
  expect(res.evidence.timesSec).toEqual([0, 0.417, 0.792, 1.208, 1.583, 2.083, 2.417, 2.708, 3, 3.292, 3.625, 3.958]);
  const bytes = Buffer.from(res.imageUrl.split(",")[1]!, "base64");
  expect(createHash("sha256").update(bytes).digest("hex")).toBe(res.evidence.sheetSha256);
  const reply = await director.runShotFeedbackAssist(ask);
  expect(reply.ok, reply.message).toBe(true);
  const body = JSON.parse(posts[0]!);
  const content = body.input[0].content;
  expect(content).toHaveLength(2);
  expect(content[0].text).toContain("2.708");
  expect(content[1]).toEqual({ type: "input_image", image_url: res.imageUrl });
  expect(body.instructions).toContain("已附作者确认的一张多帧拼图");
  expect(body.instructions).not.toContain("没有看到视频");
  expect(posts[0]).not.toContain("data:video");
  expect(posts[0]).not.toContain("data:audio");
  const turns = listShotFeedbackAiTurns(projects, request.projectId, request.shotId);
  expect(turns[0]?.attachedRepairSheet).toEqual(res.evidence);
  expect(turns[0]?.attachedFrame).toBeUndefined();
  const audit = listFeedbackAttempts(projects, request.projectId, request.shotId);
  expect(JSON.stringify([turns, audit])).not.toMatch(/previewId|data:image/);
  expect((await director.runShotFeedbackAssist(ask)).ok).toBe(false);
  const next = await preview();
  writeFileSync(clip, "new bytes");
  expect((await director.runShotFeedbackAssist(next.ask)).ok).toBe(false);
  expect(posts).toHaveLength(1);
});

it("blocks missing consent, forged digest, mixed first-frame and stale model evidence without HTTP", async () => {
  const f = await fixture();
  const { ask } = await f.preview();
  const send = async (a: typeof ask | (typeof ask & { attachStillFrame: { takeId: string; mediaSha256: string } })) =>
    expect((await f.director.runShotFeedbackAssist(a)).ok).toBe(false);
  await send({ ...ask, attachRepairSheet: { ...ask.attachRepairSheet, approved: false as never } });
  await send({ ...ask, attachStillFrame: { takeId: "other", mediaSha256: "a".repeat(64) } });
  await send({ ...ask, attachRepairSheet: { ...ask.attachRepairSheet, sheetSha256: "a".repeat(64) } });
  const next = await f.preview();
  await send({ ...next.ask, attachRepairSheet: { ...next.ask.attachRepairSheet, mediaSha256: "b".repeat(64) } });
  const old = await f.preview();
  f.account("B");
  await send({ ...old.ask, approvedConnection: buildDirectorShotAssistantConnection(f.globalConfig.getSnapshot()) });
  f.account("A", false);
  expect((await prepareRepairSheet(f.request, f)).ok).toBe(false);
  expect(f.posts).toHaveLength(0);
});

it("checks the file again after the token wait, before dispatch", async () => {
  const f = await fixture();
  const { ask } = await f.preview();
  vi.spyOn(f.oauth, "getValidAccessToken").mockImplementationOnce(async () => {
    writeFileSync(f.clip, "replaced while queued");
    return "fake";
  });
  expect((await f.director.runShotFeedbackAssist(ask)).ok).toBe(false);
  expect(f.posts).toHaveLength(0);
  expect(listFeedbackAttempts(f.projects, ask.projectId, ask.shotId)[0]?.status).toBe("not_sent");
});
