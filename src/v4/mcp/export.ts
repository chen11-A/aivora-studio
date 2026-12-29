import { randomUUID } from "node:crypto";
import { realpathSync, lstatSync, statSync, existsSync } from "node:fs";
import { mkdtemp, copyFile, link, rm } from "node:fs/promises";
import { constants } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { getEpisodeOverlayStatus, type ProjectRepository, type ProjectSnapshot, type ProjectAsset } from "../core";
import { compileTimeline, type RenderPlan, type TimelineDocument } from "../timeline";
import { exportMp4, type MediaTools } from "../media";
import { fingerprint } from "../media/process";
import { compileSubtitles } from "../subtitles";

export type OutputScope = { path: string; dev: number; ino: number };
export function approveOutput(path: string): OutputScope {
  if (!isAbsolute(path) || realpathSync(path) !== resolve(path) || !lstatSync(path).isDirectory()) throw new Error("输出目录须为已批准的真实绝对目录。");
  const { dev, ino } = statSync(path);
  return { path: resolve(path), dev, ino };
}
function verifyScope(scope: OutputScope) {
  const current = approveOutput(scope.path);
  if (scope.dev !== current.dev || scope.ino !== current.ino) throw new Error("输出目录已变化。");
}
type State = { exportId: string; revision: number; episodeId: string | null; fileName: string; status: "prepared" | "rendering" | "completed" | "failed"; sha256?: string; byteLength?: number; frames: number; durationTick: number };
type Job = { state: State; expires: number; plan: RenderPlan; assets: ProjectAsset[] };
export class LocalExports {
  private jobs = new Map<string, Job>();
  constructor(private repo: ProjectRepository<TimelineDocument>, private scope: OutputScope, private tools: MediaTools) {}
  private assertCurrent(snapshot: ProjectSnapshot<TimelineDocument>, revision: number) {
    if (this.repo.snapshot().revision !== revision || snapshot.revision !== revision) throw new Error("工程版本变化，请重新准备。");
  }
  private async verify(asset: ProjectAsset, path: string) {
    const digest = await fingerprint(path);
    if (digest.sha256 !== asset.sha256 || digest.byteLength !== asset.byteLength) throw new Error("素材身份变化，请重新准备。");
  }
  async prepare(snapshot: ProjectSnapshot<TimelineDocument>) {
    verifyScope(this.scope);
    if (this.jobs.size >= 100) throw new Error("当前会话导出记录已满，请重启。");
    const plan = compileTimeline(snapshot.timeline);
    if (!plan.totalFrames || !plan.videoSpans.length) throw new Error("没有可导出的成片画面。");
    if (getEpisodeOverlayStatus(snapshot)) throw new Error("本地 MCP 尚不能导出叠加轨，请使用桌面端。");
    const subtitle = snapshot.production.subtitleDocuments.find(item => item.episodeId === snapshot.production.activeEpisodeId)?.document;
    // The local tool deliberately cannot silently omit authored subtitles or unsupported finishing.
    if (subtitle) {
      const compiled = compileSubtitles(subtitle, plan);
      if (compiled.cues.length || compiled.issues.some(issue => issue.severity === "error")) throw new Error("本地 MCP 尚不能导出带字幕的版本，请使用桌面端。");
    }
    const assets = [...new Set([...plan.videoSpans, ...plan.audioSpans].map(span => span.assetId))].map(id => {
      const asset = snapshot.assets.find(item => item.id === id);
      if (!asset) throw new Error("素材未登记。");
      return asset;
    });
    for (const asset of assets) await this.verify(asset, this.repo.resolveAssetPath(asset.id));
    this.assertCurrent(snapshot, snapshot.revision);
    const exportId = randomUUID();
    const state: State = { exportId, revision: snapshot.revision, episodeId: snapshot.production.activeEpisodeId ?? null, fileName: `aivora-${exportId}.mp4`, status: "prepared", frames: plan.totalFrames, durationTick: plan.totalTicks };
    this.jobs.set(exportId, { state, expires: Date.now() + 300000, plan, assets });
    return { ...state, assets: assets.map(({ id, sha256, byteLength }) => ({ id, sha256, byteLength })), note: "仅导出当前画面与混音，不联网；请明确确认后执行。" };
  }
  async status(id: string) {
    const job = this.jobs.get(id);
    if (!job) throw new Error("本会话不存在此记录；重启后不推断完成状态。");
    if (job.state.status === "prepared" && job.expires <= Date.now()) job.state.status = "failed";
    if (job.state.status === "completed") {
      verifyScope(this.scope);
      const path = join(this.scope.path, job.state.fileName);
      if (!lstatSync(path).isFile()) throw new Error("输出文件已不可用。");
      const digest = await fingerprint(path);
      if (digest.sha256 !== job.state.sha256 || digest.byteLength !== job.state.byteLength) throw new Error("输出文件已变化。");
    }
    return { ...job.state };
  }
  async apply(id: string, snapshot: ProjectSnapshot<TimelineDocument>) {
    const job = this.jobs.get(id);
    if (!job || job.state.status !== "prepared" || job.expires <= Date.now() || job.state.revision !== snapshot.revision) throw new Error("导出准备记录无效。");
    job.state.status = "rendering";
    let staging: string | undefined;
    try {
      verifyScope(this.scope);
      this.assertCurrent(snapshot, job.state.revision);
      if (existsSync(join(this.scope.path, job.state.fileName))) throw new Error("导出文件已存在。");
      staging = await mkdtemp(join(this.scope.path, ".aivora-mcp-"));
      const paths = new Map<string, string>();
      for (const [index, asset] of job.assets.entries()) {
        const source = this.repo.resolveAssetPath(asset.id);
        await this.verify(asset, source);
        const path = join(staging, `source-${index}`);
        await copyFile(source, path, constants.COPYFILE_EXCL);
        await this.verify(asset, path);
        paths.set(asset.id, path);
      }
      const result = await exportMp4(job.plan, id => {
        const path = paths.get(id); if (!path) throw new Error("素材不存在。"); return path;
      }, join(staging, "film.mp4"), this.tools);
      for (const asset of job.assets) await this.verify(asset, this.repo.resolveAssetPath(asset.id));
      this.assertCurrent(snapshot, job.state.revision);
      verifyScope(this.scope);
      await link(result.path, join(this.scope.path, job.state.fileName));
      Object.assign(job.state, { status: "completed", sha256: result.sha256, byteLength: result.byteLength });
      return { ...job.state };
    } catch (error) { job.state.status = "failed"; throw error; }
    finally { if (staging) { verifyScope(this.scope); await rm(staging, { recursive: true, force: true }); } }
  }
}
