import { createHash } from "node:crypto";
import { readFile, realpath, stat, unlink, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { mapVideoFrame } from "../timeline";
import { checkAbort, fingerprint, publishNew } from "./process";
import { previewFrame } from "./render";
import type { MediaRenderOptions, MediaRenderPlan, MediaTools, ResolveMedia } from "./types";

export interface PreviewIdentity { id: string; sha256: string; byteLength: number }
export interface ExactPreviewRequest {
  projectId: string; revision: number; plan: MediaRenderPlan; frame: number;
  resolveMedia: ResolveMedia; assets: readonly PreviewIdentity[]; outputPath: string;
  tools: MediaTools; signal?: AbortSignal; options?: MediaRenderOptions;
}
interface SourceIdentity { id: string; originalPath: string; path: string; stat: string; sha256: string; byteLength: number }
type PreviewResult = { cache: "hit" | "miss" | "bypass" };
type Limits = { entries: number; bytes: number; verifiedSources: number };
const defaultLimits: Limits = { entries: 24, bytes: 16 * 1024 * 1024, verifiedSources: 64 };

async function sourceStat(originalPath: string): Promise<{ path: string; stat: string }> {
  const path = await realpath(resolve(originalPath));
  const value = await stat(path, { bigint: true });
  if (!value.isFile()) throw new Error("预览素材不是普通文件");
  return { path, stat: [value.dev, value.ino, value.size, value.mtimeNs, value.ctimeNs].join(":") };
}

/** Only exact decoded base/dissolve PNGs, process-local and bounded by bytes/count.
 * No protocol token, disk cache path, decoder approximation or mixed render basis is reused.
 */
export class ExactFramePreviewCache {
  private readonly limits: Limits;
  private frames = new Map<string, Buffer>();
  private verified = new Map<string, SourceIdentity>();
  private usedBytes = 0;
  private scope?: { projectId: string; revision: number };
  private generation = 0;

  constructor(limits: Partial<Limits> = {}) {
    this.limits = { ...defaultLimits, ...limits };
    if (Object.values(this.limits).some(value => !Number.isSafeInteger(value) || value <= 0)) throw new Error("预览缓存容量无效");
  }
  private clearFrames(): void { this.frames.clear(); this.usedBytes = 0; }
  clear(): void {
    this.clearFrames(); this.verified.clear(); this.scope = undefined; this.generation++;
  }
  setScope(projectId: string, revision: number): void {
    if (!projectId || !Number.isSafeInteger(revision) || revision < 0) throw new Error("预览缓存工程身份无效");
    if (this.scope?.projectId === projectId && this.scope.revision > revision) throw new Error("预览缓存修订已过期");
    if (this.scope?.projectId === projectId && this.scope.revision === revision) return;
    this.clear();
    this.scope = { projectId, revision };
  }
  stats(): { entries: number; bytes: number; verifiedSources: number } {
    return { entries: this.frames.size, bytes: this.usedBytes, verifiedSources: this.verified.size };
  }
  private active(generation: number, signal?: AbortSignal): void {
    checkAbort(signal);
    if (generation !== this.generation) throw new Error("预览缓存工程或修订已变化");
  }
  private async verify(
    asset: PreviewIdentity, originalPath: string, generation: number, signal?: AbortSignal,
  ): Promise<SourceIdentity> {
    let identity;
    try { identity = await sourceStat(originalPath); }
    catch (error) { this.clearFrames(); this.verified.delete(asset.id); throw error; }
    this.active(generation, signal);
    const existing = this.verified.get(asset.id);
    if (existing && existing.path === identity.path && existing.stat === identity.stat &&
        existing.sha256 === asset.sha256 && existing.byteLength === asset.byteLength) {
      this.verified.delete(asset.id); this.verified.set(asset.id, existing);
      return { ...existing, originalPath };
    }
    if (existing) { this.verified.delete(asset.id); this.clearFrames(); }
    const digest = await fingerprint(identity.path, signal);
    const after = await sourceStat(originalPath);
    this.active(generation, signal);
    if (after.path !== identity.path || after.stat !== identity.stat ||
        digest.sha256 !== asset.sha256 || digest.byteLength !== asset.byteLength) {
      this.clearFrames();
      throw new Error("预览素材内容已改变或身份校验失败");
    }
    const value: SourceIdentity = { id: asset.id, sha256: asset.sha256, byteLength: asset.byteLength, originalPath, ...identity };
    this.verified.set(asset.id, value);
    while (this.verified.size > this.limits.verifiedSources) {
      const oldest = this.verified.keys().next().value;
      if (oldest === undefined) break;
      this.verified.delete(oldest);
    }
    return value;
  }
  private async assertSources(sources: readonly SourceIdentity[], generation: number, signal?: AbortSignal): Promise<void> {
    for (const source of sources) {
      this.active(generation, signal);
      let current;
      try { current = await sourceStat(source.originalPath); }
      catch (error) { this.clearFrames(); this.verified.delete(source.id); throw error; }
      if (current.path !== source.path || current.stat !== source.stat) {
        this.clearFrames(); this.verified.delete(source.id);
        throw new Error("预览素材在渲染期间已改变");
      }
    }
    this.active(generation, signal);
  }
  private store(key: string, value: Buffer): void {
    if (value.length > this.limits.bytes) return;
    const previous = this.frames.get(key);
    if (previous) { this.usedBytes -= previous.length; this.frames.delete(key); }
    this.frames.set(key, value); this.usedBytes += value.length;
    while (this.frames.size > this.limits.entries || this.usedBytes > this.limits.bytes) {
      const oldest = this.frames.keys().next().value;
      if (oldest === undefined) break;
      this.usedBytes -= this.frames.get(oldest)!.length; this.frames.delete(oldest);
    }
  }

  async preview(input: ExactPreviewRequest): Promise<PreviewResult> {
    this.setScope(input.projectId, input.revision);
    const generation = this.generation;
    const { frame, outputPath, tools, signal, assets } = input;
    const plan = structuredClone(input.plan), options = structuredClone(input.options ?? {});
    this.active(generation, signal);
    // Do not cache font/overlay render state until their full external dependency
    // identity is part of this key. Existing exact path remains authoritative.
    if (options.subtitles || options.overlay) {
      await previewFrame(plan, frame, input.resolveMedia, outputPath, tools, signal, options);
      try { this.active(generation, signal); }
      catch (error) { await unlink(outputPath).catch(() => undefined); throw error; }
      return { cache: "bypass" };
    }
    const mapping = mapVideoFrame(plan, frame);
    if (!mapping) throw new Error("请求帧不在成片时间线内");
    const sources: SourceIdentity[] = [];
    for (const id of new Set(mapping.contributors.map(item => item.span.assetId))) {
      const asset = assets.find(item => item.id === id);
      if (!asset) throw new Error("预览素材身份不存在");
      sources.push(await this.verify(asset, await input.resolveMedia(id), generation, signal));
    }
    const key = createHash("sha256").update(JSON.stringify([input.projectId,input.revision,frame,plan,options,tools,sources])).digest("hex");
    const cached = this.frames.get(key);
    if (cached) {
      await publishNew(outputPath, ".png", signal, async temporary => {
        await writeFile(temporary, cached, { flag: "wx" });
        await this.assertSources(sources, generation, signal);
      });
      try { await this.assertSources(sources, generation, signal); }
      catch (error) { await unlink(outputPath).catch(() => undefined); throw error; }
      this.store(key, cached);
      return { cache: "hit" };
    }
    let bytes: Buffer | undefined;
    await publishNew(outputPath, ".png", signal, async temporary => {
      // Use the ordinary exact decoder in the same private publication transaction.
      await previewFrame(plan, frame, id => {
        const source = sources.find(item => item.id === id);
        if (!source) throw new Error("预览素材未通过身份校验");
        return source.path;
      }, temporary, tools, signal, options);
      await this.assertSources(sources, generation, signal);
      const size = (await stat(temporary)).size;
      if (size <= this.limits.bytes) bytes = await readFile(temporary);
      await this.assertSources(sources, generation, signal);
    });
    try { await this.assertSources(sources, generation, signal); }
    catch (error) { await unlink(outputPath).catch(() => undefined); throw error; }
    if (bytes) this.store(key, bytes);
    return { cache: "miss" };
  }
}
