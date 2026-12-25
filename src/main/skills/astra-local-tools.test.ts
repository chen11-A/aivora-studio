import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { shotFeedbackConnection, shotFeedbackContext } from "../../shared/shot-feedback-context";
import { OAuthManager } from "../auth/auth-manager";
import { probeFfmpegStatus, runMediaBinary } from "../media/ffmpeg-locator";
import { GlobalConfigStore } from "../storage/global-store";
import { ProjectStore } from "../storage/project-store";
import { applyAstraLocalCut, listAstraLocalChanges, runAstraLocalTool, undoAstraLocalCut } from "./astra-local-tools";
import { DirectorService } from "./director-service";

it("executes only model-suggested local tools with explicit calls, isolated preview, second approval and guarded undo", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "aivora-astra-tools-")), projects = new ProjectStore(path.join(root, "projects"));
  const config = new GlobalConfigStore(path.join(root, "config"), { isAvailable: () => true, encryptToBase64: (s) => Buffer.from(s).toString("base64"), decryptFromBase64: (s) => Buffer.from(s, "base64").toString() });
  try {
    const ff = await probeFfmpegStatus(); expect(ff.ffmpegPath && ff.ffprobePath).toBeTruthy();
    const created = projects.createProject({ name: "本地工具", aspectRatio: "16:9" }), projectId = created.project.id, episodeId = created.episodes[0]!.id, shotId = created.shots[0]!.id;
    const second = projects.createShot({ projectId, episodeId, sceneId: created.scenes[0]!.id }).id;
    const source = path.join(root, "source.mp4");
    await runMediaBinary(ff.ffmpegPath!, ["-hide_banner", "-nostdin", "-y", "-f", "lavfi", "-i", "color=c=blue:s=320x180:r=30:d=2", "-c:v", "libx264", "-threads", "1", "-pix_fmt", "yuv420p", source]);
    for (const id of [shotId, second]) { projects.importShotTakeFromPath({ projectId, shotId: id, kind: "video", sourceFilePath: source, durationSec: 2 }); projects.updateShot({ projectId, shotId: id, durationSec: 2, trimInSec: 0, trimOutSec: 2 }); }
    const provider = config.saveProvider({ name: "offline", protocol: "openai-chat", baseUrl: "https://example.test", apiKey: "test", models: ["text"], enabled: true });
    const route = { source: "provider" as const, sourceId: provider.id, modelId: "text" }; config.updateRouting({ script: route, image: null, video: null, tts: null });
    const fetcher = vi.fn(async () => Response.json({ choices: [{ message: { content: JSON.stringify({ answer: "我只看到文本，画面未知。", proposal: null, localTools: [{ kind: "read_current_shot" }, { kind: "show_keyframe", edge: "first" }, { kind: "preview_timeline" }, { kind: "preview_cut", trimInSec: 0.2, trimOutSec: 1.6 }] }) } }] }));
    const director = new DirectorService(projects, config, new OAuthManager(config, async () => undefined), fetcher), ws = projects.openProject(projectId);
    const response = await director.proposeActionPolish({ projectId, shotId, feedbackRequest: { feedback: "试排这个镜头", approvedContext: shotFeedbackContext(ws, shotId), approvedConnection: shotFeedbackConnection(config.getSnapshot()), approvedRoute: route } });
    expect(response.ok).toBe(true); expect(response.turnId).toBeTruthy(); expect(fetcher).toHaveBeenCalledTimes(1);
    const req = { projectId, shotId, turnId: response.turnId!, toolIndex: 0 };
    expect((await runAstraLocalTool(projects, req)).message).toContain("没有上传媒体");
    const frame = await runAstraLocalTool(projects, { ...req, toolIndex: 1 }); expect(frame.mediaPath).toContain(".cache/seam-previews/"); expect(frame.message).toContain("模型没有看到");
    const timeline = await runAstraLocalTool(projects, { ...req, toolIndex: 2 }); expect(timeline.text).toContain(shotId);
    await expect(runAstraLocalTool(projects, { ...req, toolIndex: 99 })).rejects.toThrow(/没有此项/);
    const preview = await runAstraLocalTool(projects, { ...req, toolIndex: 3 });
    expect(preview.approvalId && preview.mediaPath).toBeTruthy();
    const previewFile = path.join(ws.dirPath, preview.mediaPath!);
    const probe = await runMediaBinary(ff.ffprobePath!, ["-v", "error", "-show_entries", "stream=codec_type", "-of", "json", previewFile]); expect(probe.stdout).toContain("video");
    expect(projects.openProject(projectId).shots.find((s) => s.id === shotId)!.trimInSec).toBe(0);
    const changed = projects.openProject(projectId).takes.find((take) => take.id === projects.openProject(projectId).shots.find((s) => s.id === shotId)!.selectedVideoTakeId)!;
    const media = path.join(ws.dirPath, changed.mediaPath), saved = readFileSync(media); appendFileSync(media, "modified");
    expect(() => applyAstraLocalCut(projects, { projectId, shotId, turnId: req.turnId, approvalId: preview.approvalId! })).toThrow(/素材|摘要|变化/);
    writeFileSync(media, saved);
    const fresh = await runAstraLocalTool(projects, { ...req, toolIndex: 3 });
    const changeId = applyAstraLocalCut(projects, { projectId, shotId, turnId: req.turnId, approvalId: fresh.approvalId! });
    expect(projects.openProject(projectId).shots.find((s) => s.id === shotId)!.trimInSec).toBe(0.2);
    expect(listAstraLocalChanges(projects, { projectId, turnId: req.turnId }).map((c) => c.id)).toContain(changeId);
    appendFileSync(media, "replaced after approval");
    expect(() => undoAstraLocalCut(projects, { projectId, turnId: req.turnId, changeId })).toThrow(/素材|摘要/);
    writeFileSync(media, saved);
    undoAstraLocalCut(projects, { projectId, turnId: req.turnId, changeId });
    expect(projects.openProject(projectId).shots.find((s) => s.id === shotId)!.trimInSec).toBe(0);
    expect(fetcher).toHaveBeenCalledTimes(1);
  } finally { projects.closeAll(); config.close(); rmSync(root, { recursive: true, force: true }); }
}, 90000);
