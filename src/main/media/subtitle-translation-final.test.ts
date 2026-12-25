import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { buildTranslatedSrt } from "../../shared/translated-srt";
import { GlobalConfigStore } from "../storage/global-store";
import { ProjectStore } from "../storage/project-store";
import { prepareAuxiliaryAction } from "../jobs/auxiliary-approval";
import { buildFinalizedEpisodeTimelinePlan } from "./episode-timeline-plan";
import { exportEpisodeToMp4 } from "./export-pipeline";
import { probeFfmpegStatus, runMediaBinary } from "./ffmpeg-locator";
import { parseSrtCues } from "./srt-parser";
import { translateEpisodeSubtitlesForDubbing } from "./subtitle-translate-service";

it("translates repeated final cues independently, retries only the missing cue and round-trips timed SRT through real FFmpeg", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "aivora-final-translated-srt-"));
  const projects = new ProjectStore(path.join(root, "projects"));
  const config = new GlobalConfigStore(path.join(root, "config"), { isAvailable: () => true, encryptToBase64: (s) => Buffer.from(s).toString("base64"), decryptFromBase64: (s) => Buffer.from(s, "base64").toString() });
  try {
    const ff = await probeFfmpegStatus();
    expect(ff.ffmpegPath && ff.ffprobePath).toBeTruthy();
    const created = projects.createProject({ name: "字幕时间", aspectRatio: "16:9" });
    const projectId = created.project.id, episodeId = created.episodes[0]!.id, first = created.shots[0]!.id;
    const second = projects.createShot({ projectId, episodeId, sceneId: created.scenes[0]!.id }).id;
    const video = path.join(root, "source.mp4");
    await runMediaBinary(ff.ffmpegPath!, ["-hide_banner", "-nostdin", "-y", "-f", "lavfi", "-i", "color=c=blue:s=320x180:r=30:d=2", "-c:v", "libx264", "-threads", "1", "-pix_fmt", "yuv420p", video]);
    for (const shotId of [first, second]) projects.importShotTakeFromPath({ projectId, shotId, kind: "video", sourceFilePath: video, durationSec: 2 });
    projects.updateShot({ projectId, shotId: first, durationSec: 2, trimInSec: 0, trimOutSec: 2, dialogueCues: [{ startSec: 0.1, endSec: 0.6, text: "Wait" }, { startSec: 0.8, endSec: 1.2, text: "Wait" }], seamTransitionType: "dissolve", seamTransitionSec: 0.4 });
    projects.updateShot({ projectId, shotId: second, durationSec: 2, trimInSec: 0, trimOutSec: 2, dialogueCues: [{ startSec: 0.2, endSec: 0.8, text: "Wait" }] });
    const workspace = projects.openProject(projectId);
    const plan = await buildFinalizedEpisodeTimelinePlan({ workspace, projectDir: workspace.dirPath, episodeId, ffprobePath: ff.ffprobePath! });
    expect(plan.cues).toHaveLength(3);
    expect(plan.cues.map((cue) => cue.text)).toEqual(["Wait", "Wait", "Wait"]);
    expect(plan.cues[2]!.start).toBeCloseTo(1.8, 3);
    const provider = config.saveProvider({ name: "offline text", protocol: "openai-chat", baseUrl: "https://example.test/v1", apiKey: "offline", models: ["text-model"], enabled: true });
    config.updateRouting({ script: { source: "provider", sourceId: provider.id, modelId: "text-model" }, image: null, video: null, tts: null });
    const input = { kind: "translation" as const, projectId, episodeId, targetLang: "English" };
    const preview = await prepareAuxiliaryAction(projects, config, input);
    const lines = JSON.parse(preview.content.split("\n").at(-1)!) as Array<{ cueId: string; text: string; startSec: number; endSec: number }>;
    expect(lines).toHaveLength(3);
    expect(new Set(lines.map((line) => line.cueId)).size).toBe(3);
    let sentPrompt = "";
    const firstResult = await translateEpisodeSubtitlesForDubbing({ projects, globalConfig: config, workspace, episodeId, targetLang: "English", approvalId: preview.approvalId, fetcher: async (_url, init) => {
      sentPrompt = JSON.parse(String(init?.body)).messages[0].content;
      return Response.json({ choices: [{ message: { content: JSON.stringify([{ cueId: lines[0]!.cueId, translated: "First" }, { cueId: lines[2]!.cueId, translated: "Third" }]) } }] });
    } });
    expect(sentPrompt).toBe(preview.content);
    expect(firstResult.missingCueIds).toEqual([lines[1]!.cueId]);
    expect(firstResult.cues![1]!.translated).toBe("");
    const retryInput = { ...input, cueIds: firstResult.missingCueIds };
    const retryPreview = await prepareAuxiliaryAction(projects, config, retryInput);
    const retryLines = JSON.parse(retryPreview.content.split("\n").at(-1)!) as typeof lines;
    expect(retryLines.map((line) => line.cueId)).toEqual([lines[1]!.cueId]);
    const retry = await translateEpisodeSubtitlesForDubbing({ projects, globalConfig: config, workspace: projects.openProject(projectId), episodeId, targetLang: "English", cueIds: retryInput.cueIds, approvalId: retryPreview.approvalId, fetcher: async () => Response.json({ choices: [{ message: { content: JSON.stringify([{ cueId: lines[1]!.cueId, translated: "Second" }]) } }] }) });
    expect(retry.missingCueIds).toEqual([]);
    expect(retry.timingSnapshotKey).toBe(firstResult.timingSnapshotKey);
    const cues = firstResult.cues!.map((cue) => cue.cueId === lines[1]!.cueId ? retry.cues![0]! : cue);
    const srt = path.join(root, "translated.srt"); writeFileSync(srt, buildTranslatedSrt(cues));
    const mp4 = path.join(root, "final.mp4");
    const exported = await exportEpisodeToMp4({ workspace, projectDir: workspace.dirPath, episodeId, outputPath: mp4, exportMode: "preview" });
    expect(exported.ok, exported.message).toBe(true);
    const mux = path.join(root, "with-translated-subs.mp4"), extracted = path.join(root, "roundtrip.srt");
    await runMediaBinary(ff.ffmpegPath!, ["-hide_banner", "-nostdin", "-y", "-i", mp4, "-i", srt, "-map", "0", "-map", "1:0", "-c", "copy", "-c:s", "mov_text", mux]);
    await runMediaBinary(ff.ffmpegPath!, ["-hide_banner", "-nostdin", "-y", "-i", mux, "-map", "0:s:0", extracted]);
    const probe = await runMediaBinary(ff.ffprobePath!, ["-v", "error", "-show_entries", "stream=codec_type,codec_name", "-of", "json", mux]);
    const streams = (JSON.parse(probe.stdout) as { streams: Array<{ codec_type: string; codec_name: string }> }).streams;
    expect(streams).toEqual(expect.arrayContaining([expect.objectContaining({ codec_type: "subtitle", codec_name: "mov_text" }), expect.objectContaining({ codec_type: "video" })]));
    await runMediaBinary(ff.ffmpegPath!, ["-hide_banner", "-nostdin", "-i", mux, "-map", "0:v:0", "-f", "null", "-"]);
    const decoded = parseSrtCues(readFileSync(extracted, "utf8"));
    expect(decoded.map((cue) => cue.text)).toEqual(["First", "Second", "Third"]);
    for (let i = 0; i < decoded.length; i++) { expect(Math.abs(decoded[i]!.startSec - plan.cues[i]!.start)).toBeLessThan(1 / 30); expect(Math.abs(decoded[i]!.endSec - plan.cues[i]!.end)).toBeLessThan(1 / 30); }
    const trimPreview = await prepareAuxiliaryAction(projects, config, input);
    projects.updateShot({ projectId, shotId: first, trimOutSec: 1.5 });
    let trimPosts = 0;
    const staleTrim = await translateEpisodeSubtitlesForDubbing({ projects, globalConfig: config, workspace: projects.openProject(projectId), episodeId, targetLang: "English", approvalId: trimPreview.approvalId, fetcher: async () => { trimPosts++; return Response.json({}); } });
    expect(staleTrim.ok).toBe(false);
    expect(trimPosts).toBe(0);
    const stalePreview = await prepareAuxiliaryAction(projects, config, input);
    const current = projects.openProject(projectId), selected = current.takes.find((take) => take.id === current.shots.find((shot) => shot.id === first)!.selectedVideoTakeId)!;
    appendFileSync(path.join(current.dirPath, selected.mediaPath), "modified");
    let stalePosts = 0;
    const stale = await translateEpisodeSubtitlesForDubbing({ projects, globalConfig: config, workspace: current, episodeId, targetLang: "English", approvalId: stalePreview.approvalId, fetcher: async () => { stalePosts++; return Response.json({}); } });
    expect(stale.ok).toBe(false);
    expect(stale.message).toContain("变化");
    expect(stalePosts).toBe(0);
  } finally { projects.closeAll(); config.close(); rmSync(root, { recursive: true, force: true }); }
}, 90000);

it("blocks translation preview when a stored episode subtitle track is stale", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "aivora-stale-srt-"));
  const projects = new ProjectStore(path.join(root, "projects"));
  const config = new GlobalConfigStore(path.join(root, "config"), { isAvailable: () => true, encryptToBase64: (s) => Buffer.from(s).toString("base64"), decryptFromBase64: (s) => Buffer.from(s, "base64").toString() });
  try {
    const ws = projects.createProject({ name: "过期字幕", aspectRatio: "16:9" });
    projects.withProjectDb(ws.project.id, (db) => db.run("UPDATE episodes SET subtitle_cues_json = ?, subtitle_cut_digest = ? WHERE id = ?", JSON.stringify([{ id: "old", startSec: 0, endSec: 1, text: "旧字幕" }]), "obsolete", ws.episodes[0]!.id));
    await expect(prepareAuxiliaryAction(projects, config, { kind: "translation", projectId: ws.project.id, episodeId: ws.episodes[0]!.id, targetLang: "English" })).rejects.toThrow(/字幕与当前剪辑不一致/);
  } finally { projects.closeAll(); config.close(); rmSync(root, { recursive: true, force: true }); }
});
