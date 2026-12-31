import {heldReviewShots} from "../film/feedback";
import { randomUUID } from "node:crypto";
import { realpathSync, lstatSync, statSync, existsSync } from "node:fs";
import { mkdtemp, copyFile, link, rm } from "node:fs/promises";
import { constants } from "node:fs";
import { extname, isAbsolute, join, resolve } from "node:path";
import type { ProjectRepository, ProjectSnapshot, ProjectAsset } from "../core";
import { type RenderPlan, type TimelineDocument } from "../timeline";
import { exportMp4, type MediaTools, type MediaRenderOptions, type LoudnessTarget, type LoudnessReport } from "../media";
import { fingerprint } from "../media/process";
import {hasWordHighlights} from "../app/word-highlight";
import { prepareProductionComposition } from "../app/production-composition";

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
type State = { exportId: string; revision: number; episodeId: string | null; fileName: string; status: "prepared" | "rendering" | "completed" | "failed" | "cancelled"; sha256?: string; byteLength?: number; frames: number; durationTick: number; normalizeAudio: boolean; loudnessTarget?: LoudnessTarget; loudness?: LoudnessReport; subtitleNotes?: string[] };
type Job = { state: State; expires: number; plan: RenderPlan; assets: ProjectAsset[]; options: MediaRenderOptions; font?: { path: string; sha256: string; byteLength: number }; controller?: AbortController };
export class LocalExports {
  private jobs = new Map<string, Job>();
  constructor(private repo: ProjectRepository<TimelineDocument>, private scope: OutputScope, private tools: MediaTools) {}
  private assertCurrent(snapshot: ProjectSnapshot<TimelineDocument>, revision: number) {
    if (this.repo.snapshot().revision !== revision || snapshot.revision !== revision) throw new Error("工程版本变化，请重新准备。");
  }
  private async verify(asset: ProjectAsset, path: string, signal?: AbortSignal) {
    const digest = await fingerprint(path, signal);
    if (digest.sha256 !== asset.sha256 || digest.byteLength !== asset.byteLength) throw new Error("素材身份变化，请重新准备。");
  }
  private async prepareFont(path: string) {
    if (!isAbsolute(path)) throw new Error("字幕字体须由本机宿主指定绝对路径。");
    const real = realpathSync(path);
    if (!lstatSync(real).isFile() || ![".ttf", ".otf", ".ttc"].includes(extname(real).toLowerCase())) throw new Error("字幕字体文件无效。");
    return { path: real, ...await fingerprint(real) };
  }
  async prepare(snapshot: ProjectSnapshot<TimelineDocument>, normalizeAudio = false) {
    verifyScope(this.scope);
    if (this.jobs.size >= 100) throw new Error("当前会话导出记录已满，请重启。");
    if(heldReviewShots(snapshot).length)throw Error("当前选版含未解决的退回意见。");
    const { plan, options, assetIds,subtitleNotes } = prepareProductionComposition(snapshot, { delivery:true, subtitleFontPath: process.env.AIVORA_V4_SUBTITLE_FONT, validateAppliedVoice: true, normalizeAudio,speechEvidence:hasWordHighlights(snapshot)?this.repo.listSpeechEvidence():undefined });
    const font = options.subtitles ? await this.prepareFont(options.subtitles.fontPath) : undefined;
    const assets = assetIds.map(id => {
      const asset = snapshot.assets.find(item => item.id === id);
      if (!asset) throw new Error("素材未登记。");
      return asset;
    });
    for (const asset of assets) await this.verify(asset, this.repo.resolveAssetPath(asset.id));
    this.assertCurrent(snapshot, snapshot.revision);
    const exportId = randomUUID();
    const state: State = { exportId, revision: snapshot.revision, episodeId: snapshot.production.activeEpisodeId ?? null, fileName: `aivora-${exportId}.mp4`, status: "prepared", frames: plan.totalFrames, durationTick: plan.totalTicks, normalizeAudio, ...(subtitleNotes.length?{subtitleNotes}:{}), ...(options.loudness ? { loudnessTarget: options.loudness } : {}) };
    this.jobs.set(exportId, { state, expires: Date.now() + 300000, plan, assets, options, font });
    return { ...state, assets: assets.map(({ id, sha256, byteLength }) => ({ id, sha256, byteLength })), subtitleCues: options.subtitles?.plan.cues.length ?? 0, overlayClips: options.overlay?.clips.length ?? 0, transitionCount: plan.transitions.length, note: "合成当前主画面、实际混音、已绑定叠加与字幕，不联网；请明确确认后执行。" };
  }
  cancel(id: string) {
    const job = this.jobs.get(id);
    if (!job) throw new Error("本会话不存在此导出记录。");
    if (job.state.status === "prepared" || job.state.status === "rendering") {
      job.controller?.abort();
      job.state.status = "cancelled";
    }
    return { ...job.state };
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
  async apply(id: string, snapshot: ProjectSnapshot<TimelineDocument>, externalSignal?: AbortSignal) {
    const job = this.jobs.get(id);
    if (!job || job.state.status !== "prepared" || job.expires <= Date.now() || job.state.revision !== snapshot.revision) throw new Error("导出准备记录无效。");
    const controller = new AbortController();
    job.controller = controller;
    const signal = externalSignal ? AbortSignal.any([externalSignal, controller.signal]) : controller.signal;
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
        await this.verify(asset, source, signal);
        const suffix = extname(asset.relativePath);
        const path = join(staging, `source-${index}${suffix}`);
        await copyFile(source, path, constants.COPYFILE_EXCL);
        await this.verify(asset, path, signal);
        paths.set(asset.id, path);
      }
      const options = structuredClone(job.options);
      if (job.font && options.subtitles) {
        const copied = join(staging, "subtitle-font" + extname(job.font.path));
        await copyFile(job.font.path, copied, constants.COPYFILE_EXCL);
        const digest = await fingerprint(copied, signal);
        if (digest.sha256 !== job.font.sha256 || digest.byteLength !== job.font.byteLength) throw new Error("字幕字体已变化，请重新准备。");
        options.subtitles.fontPath = copied;
      }
      const result = await exportMp4(job.plan, id => {
        const path = paths.get(id); if (!path) throw new Error("素材不存在。"); return path;
      }, join(staging, "film.mp4"), this.tools, signal, options);
      if (signal.aborted) throw new Error("导出已取消。");
      for (const asset of job.assets) await this.verify(asset, this.repo.resolveAssetPath(asset.id), signal);
      this.assertCurrent(snapshot, job.state.revision);
      verifyScope(this.scope);
      await link(result.path, join(this.scope.path, job.state.fileName));
      Object.assign(job.state, { status: "completed", sha256: result.sha256, byteLength: result.byteLength, ...(result.loudness ? { loudness: result.loudness } : {}) });
      return { ...job.state };
    } catch (error) {
      job.state.status = signal.aborted ? "cancelled" : "failed";
      throw error;
    }
    finally {
      job.controller = undefined;
      if (staging) { verifyScope(this.scope); await rm(staging, { recursive: true, force: true }); }
    }
  }
}
