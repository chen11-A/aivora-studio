import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import assert from "node:assert/strict";

// Keep the actual main, sandbox bridge, local plan, manifest and SQLite code.
// Substitute only OS dialogs in the disposable, offline desktop process.
export async function checkFlowIpc(app, page, dir) {
  const bundled = resolve("resources/media", process.platform === "win32" ? "ffmpeg.exe" : "ffmpeg");
  const clip = join(dir, "离线 回片.mp4");
  execFileSync(process.env.AIVORA_FFMPEG_PATH || (existsSync(bundled) ? bundled : "ffmpeg"),
    ["-v", "error", "-f", "lavfi", "-i", "color=blue:s=90x160:r=24:d=4", "-c:v", "libx264", clip],
    { windowsHide: true });
  await app.evaluate(({ dialog }, target) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [target] });
  }, dir);
  const pack = await page.evaluate(async () => {
    const api = window.aivora;
    const [project] = await api.listProjects();
    const ws = await api.openProject(project.id);
    const shot = ws.shots[0];
    const ids = { projectId: project.id, shotId: shot.id };
    await api.updateShot({ ...ids, visualPrompt: "窗边一只纸船随水轻轻摇动。", durationSec: 4, videoGenMode: "multimodal_ref" });
    const missing = await api.prepareGenerationPlan({ ...ids, kind: "video", flowExportOnly: true });
    if (missing.canRun || !missing.blockingReason?.includes("多参考模式缺少")) throw Error("missing multimodal input must be rejected");
    await api.updateShot({ ...ids, videoGenMode: "first_frame" });
    const plan = await api.prepareGenerationPlan({ ...ids, kind: "video", flowExportOnly: true });
    if (plan.canRun || !plan.flowExportOnly || plan.blockingReason) throw Error(plan.blockingReason || "Unexpected paid route");
    const result = await api.exportExternalShotPack({
      projectId: project.id, episodeId: shot.episodeId, confirmedVideoPlan: plan,
    });
    if (!result.ok) throw Error(result.message);
    return { ...ids, episodeId: shot.episodeId, output: result.outputDir,
      selected: shot.selectedVideoTakeId, prompt: plan.lockedInput.finalPrompt };
  });
  const request = { projectId: pack.projectId, shotId: pack.shotId, kind: "video", flowReturnEpisodeId: pack.episodeId };
  const link = (changes = {}) => page.evaluate(async input => {
    const result = await window.aivora.importShotTake(input);
    return { ok: result.ok, message: result.message };
  }, { ...request, ...changes });
  assert.equal((await link({ adoptImmediately: true })).ok, false);
  assert.equal((await link({ sourceFilePath: clip })).ok, false);
  await app.evaluate(({ dialog }, [manifest, video]) => {
    dialog.showOpenDialog = async (_win, opts) => ({
      canceled: false, filePaths: [opts.filters[0].extensions.includes("json") ? manifest : video],
    });
    dialog.showMessageBox = async () => ({ response: 0 });
  }, [join(pack.output, "manifest.json"), clip]);
  assert.match((await link()).message, /取消/);
  await app.evaluate(({ dialog }) => { dialog.showMessageBox = async () => ({ response: 1 }); });
  assert.match((await link({ flowReturnEpisodeId: "wrong" })).message, /不属于/);
  const linked = await link();
  assert.equal(linked.ok, true, linked.message);
  assert.match((await link()).message, /重复/);
  const saved = await page.evaluate(async ({ projectId, shotId }) => {
    const ws = await window.aivora.openProject(projectId);
    return { selected: ws.shots.find(s => s.id === shotId).selectedVideoTakeId,
      candidates: ws.takes.filter(t => t.shotId === shotId && t.providerInfo.includes("Flow 手动关联")) };
  }, request);
  assert.equal(saved.selected, pack.selected);
  assert.equal(saved.candidates.length, 1);
  assert.equal(saved.candidates[0].promptSnapshot, pack.prompt);
  assert.equal(saved.candidates[0].isSelected, false);
  const check = await page.evaluate(async ({ projectId, shotId, takeId }) => {
    const api = window.aivora;
    const ids = { projectId, shotId };
    const selected = await api.selectTake({ ...ids, takeId, kind: "video" });
    const original = selected.shots.find(s => s.id === shotId);
    const request = { ...ids, expectedTakeId: takeId, expectedTrimInSec: original.trimInSec,
      expectedTrimOutSec: original.trimOutSec, cutPointsSec: [1, 2.5] };
    const refused = async input => {
      try { await api.splitLongTakeMultiCut(input); return ""; }
      catch (error) { return String(error); }
    };
    const stale = await refused({ ...request, expectedTrimInSec: 0.25 });
    await api.updateShot({ ...ids, locked: true });
    const locked = await refused(request);
    await api.updateShot({ ...ids, locked: false });
    const split = await api.splitLongTakeMultiCut(request);
    if (!split.ok || split.shotIds.length !== 3) throw Error(split.message);
    const [, target, skip] = split.shotIds;
    const previous = split.workspace.shots.find(s => s.id === target).selectedVideoTakeId;
    await api.updateShot({ projectId, shotId: skip, locked: true });
    const assigned = await api.assignSharedTakeSegments({ projectId, sourceTakeId: takeId, assignments: [
      { shotId: target, trimInSec: 0, trimOutSec: 1 },
      { shotId: skip, trimInSec: 1, trimOutSec: 2 },
    ] });
    const ws = await api.openProject(projectId);
    return { stale, locked, count: ws.shots.length - selected.shots.length,
      preserved: !!previous && ws.shots.find(s => s.id === target).selectedVideoTakeId === previous,
      candidate: ws.takes.some(t => t.shotId === target && !t.isSelected && !split.workspace.takes.some(old => old.id === t.id)),
      assigned: assigned.ok && assigned.assignedShotIds.join() === target && assigned.skippedLockedShotIds.join() === skip };
  }, { projectId: pack.projectId, shotId: pack.shotId, takeId: saved.candidates[0].id });
  assert.match(check.stale, /裁切范围已变化/);
  assert.match(check.locked, /锁定/);
  assert.equal(check.count, 2);
  assert.ok(check.preserved && check.candidate && check.assigned, JSON.stringify(check));
}
