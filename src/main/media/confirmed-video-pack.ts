import { replaceWithTail, tailSource, type TailInput } from "./flow-tail-plan";
import { createHash } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import path from "node:path";
import { isDeepStrictEqual as equal } from "node:util";
import { evaluateEpisodeScriptSyncStatus } from "../../shared/script-sync";
import { compileSpatialBlockingPromptLine } from "../../shared/spatial-camera-axis";
import type { GenerationPlan } from "../../shared/types/jobs";
import type { ExternalPackExportResult } from "../../shared/types/external-pack";
import type { ProjectStore } from "../storage/project-store";
import type { GenerationJobQueue } from "../jobs/job-queue";
import { loadSingleReferenceImage } from "../jobs/dispatch-media-loader";

const sha = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");
const stale = { ok: false, message: "计划、表演单或参考已失效，请重新预览并确认单镜输入。" };

// Match the official dispatcher's first/last and multi-image branches independently
// of the preview list. Never silently drop an unaccounted first frame.
function matchesUpload(plan: GenerationPlan) {
  const l = plan.lockedInput;
  const actual = plan.visualInputs;
  if (!actual || actual.video || l.referenceVideoMediaPath) return false;
  const refs = l.videoGenMode === "multimodal_ref" && l.referenceItems?.length
    ? l.referenceItems.slice(0, 6)
    : [
        ...(l.referenceMediaPath ? [{ role: "first_frame", mediaPath: l.referenceMediaPath, mediaSha256: l.referenceMediaSha256 }] : []),
        ...(l.videoGenMode === "first_last" && l.lastFrameMediaPath
          ? [{ role: "last_frame", mediaPath: l.lastFrameMediaPath, mediaSha256: l.lastFrameMediaSha256 }] : []),
      ];
  return refs.length === actual.images.length && refs.every((r, i) => {
    const item = actual.images[i];
    return item && item.role === r.role && item.mediaPath === r.mediaPath && item.mediaSha256 === r.mediaSha256;
  }) && (!l.firstFrameMediaPath || refs.some(r => r.role === "first_frame" &&
    r.mediaPath === l.firstFrameMediaPath && r.mediaSha256 === l.firstFrameMediaSha256));
}

function eligible(p: GenerationPlan) {
  return p.blockingReason === null && !p.skippedStalePerformanceSheet &&
    (p.flowExportOnly === true ? p.canRun === false && p.providerSnapshotJson === "" : p.canRun === true);
}

export class ConfirmedVideoPacks {
  private readonly plans = new Map<string, GenerationPlan>();
  constructor(private readonly projects: ProjectStore,
    private readonly queue: Pick<GenerationJobQueue, "preparePlan" | "detectPlanDrift">) {}

  remember(plan: GenerationPlan) {
    if (plan.kind === "video" && !plan.assetId && plan.protocol === "gemini-official") {
      this.plans.set(plan.planId, structuredClone(plan));
      if (this.plans.size > 32) this.plans.delete(this.plans.keys().next().value!);
    }
    return plan;
  }

  async save(projectId: string, episodeId: string, supplied: GenerationPlan, target: string, tail?: TailInput): Promise<ExternalPackExportResult> {
    try {
      const built = await this.assemble(projectId, episodeId, supplied, tail);
      const { files, nativeVideo } = built;
      const info = built.tail;
      const url = (file: string) => "data:image/png;base64," + (files.get(file) as Buffer).toString("base64");
      const tailReceipt = info ? {
        prompt: String(files.get(nativeVideo.promptFile)), firstImage: url("02-first_frame.png"),
        lastImage: url("03-last_frame.png"), version: info.version, lockedFrames: info.firstFrameIndex + 1,
        flowSec: info.flowSec, contact: info.contact,
      } : undefined;
      const outputDir = mkdtempSync(path.join(target, "AIVORA-Flow-"));
      for (const [file, bytes] of files) writeFileSync(path.join(outputDir, file), bytes, { flag: "wx" });
      return { ok: true, message: "已导出确认原文与拟发送图片，未提交生成。", outputDir, nativeVideo, ...(tailReceipt ? {tailReceipt} : {}), exportedShotsCount: 1 };
    } catch (e) {
      if (tail && e instanceof Error && /^[\u4e00-\u9fff]/.test(e.message)) return {ok:false, message:e.message};
      return { ok: false, message: "导出未完成，请检查计划、参考文件和目录权限。请勿使用不完整的目录。" };
    }
  }

  async rebuild(projectId: string, episodeId: string, shotId: string, flowExportOnly: boolean, qualityTier?: "draft" | "final", tail?: TailInput) {
    const plan = this.queue.preparePlan({ projectId, shotId, kind: "video", flowExportOnly, qualityTier });
    if (!eligible(plan) || plan.protocol !== "gemini-official") throw new Error(stale.message);
    return this.assemble(projectId, episodeId, this.remember(plan), tail);
  }

  private async assemble(projectId: string, episodeId: string, supplied: GenerationPlan, tail?: TailInput) {
    const plan = this.plans.get(supplied.planId);
    if (!plan || !equal(plan, structuredClone(supplied)) || plan.projectId !== projectId ||
        !eligible(plan) || !plan.lockedInput.finalPrompt.trim() ||
        !matchesUpload(plan) || this.queue.detectPlanDrift(plan).drifted) throw new Error(stale.message);
    const dir = this.projects.resolveProjectDir(projectId);
    if (!dir) throw new Error(stale.message);
    const locked = plan.lockedInput;
    const visual = plan.visualInputs!;
    const files = new Map<string, Buffer | string>();
    const promptFile = "01-提示词.txt";
    files.set(promptFile, locked.finalPrompt);
    const images = [];
    for (const item of visual.images) {
      const loaded = await loadSingleReferenceImage(dir, item.mediaPath, item.mediaSha256);
      const bytes = Buffer.from(loaded.base64, "base64");
      const file: string = "0" + (images.length + 2) + "-" + item.role + "." + loaded.mime.split("/")[1];
      files.set(file, bytes);
      images.push({ file, role: item.role, sourceSha256: item.mediaSha256, sha256: sha(bytes), compressed: loaded.compressed });
    }
    // Revalidate after asynchronous image conversion. Never export the recompiled plan.
    const ws = this.projects.openProject(projectId);
    const shot = ws.shots.find(s => s.id === plan.shotId && s.episodeId === episodeId);
    if (!shot || ws.dirPath !== dir || evaluateEpisodeScriptSyncStatus(ws, episodeId).isStale ||
        this.plans.get(plan.planId) !== plan || this.queue.detectPlanDrift(plan).drifted) throw new Error(stale.message);
    const current = this.queue.preparePlan({ projectId, shotId: shot.id, kind: "video", qualityTier: plan.qualityTier, flowExportOnly: plan.flowExportOnly });
    if (!eligible(current) || current.flowExportOnly !== plan.flowExportOnly || current.modelId !== plan.modelId || current.inputSha256 !== plan.inputSha256 ||
        current.providerSnapshotJson !== plan.providerSnapshotJson || current.lockedInput.finalPrompt !== locked.finalPrompt ||
        !equal(structuredClone(current.visualInputs), visual)) throw new Error(stale.message);
    const line = compileSpatialBlockingPromptLine(shot.spatialBlocking, shot.visualPrompt);
    const text = Boolean(line && locked.finalPrompt.includes(line));
    if (Boolean(visual.spatial?.text) !== text) throw new Error(stale.message);
    const image = visual.spatial?.image && images.length > 0;
    const firstFrameFile = images.find(i => i.role === "first_frame")?.file ?? null;
    const nativeVideo: NonNullable<ExternalPackExportResult["nativeVideo"]> = {
      promptFile, manifestFile: "manifest.json", firstFrameFile, promptSha256: sha(locked.finalPrompt),
      spatialUse: image ? (text ? "text+image" : "image") : text ? "text" : "none",
    };
    const up = plan.upstreamAdoptedTake;
    files.set(nativeVideo.manifestFile, JSON.stringify({
      ...nativeVideo, images,
      binding: {
        schema: 1, projectId, episodeId, shotId: shot.id, inputSha256: plan.inputSha256,
        flowExportOnly: Boolean(plan.flowExportOnly), qualityTier: plan.qualityTier ?? null,
        lines: locked.finalPrompt.split(/\r?\n/).length,
        performance: { used: Boolean(plan.usedPerformanceSheet), digest: locked.performanceSheetDigest ?? null },
        upstreamShotId: up?.shotId ?? null, upstreamTakeId: up?.takeId ?? null,
        selectedVideoTakeId: shot.selectedVideoTakeId ?? null,
      },
      spatialText: text ? (visual.spatial?.cameraOnly ? "仅运镜、光向和轴线，不含人物走位或手部动作示范" : "机位与走位") : undefined,
      model: plan.modelId, aspectRatio: locked.aspectRatio,
      durationSec: plan.modelId === "gemini-omni-1.2-flash" ? Math.ceil(locked.durationSec) : locked.durationSec,
      firstFrameSource: !firstFrameFile ? null : visual.verifiedTailFrame ? "前镜裁后尾帧" :
        image ? "含空间预演参考，请核对构图" : "本镜首帧",
      upstream: firstFrameFile && visual.verifiedTailFrame && up ? {
        version: up.takeVersion, trimInSec: up.trimInSec, trimOutSec: up.trimOutSec, mediaSha256: up.mediaSha256,
      } : undefined,
      notice: "仅为本地拟发送输入，未提交、未计费。未附预演视频。网页渠道的能力和报价需另行确认。",
    }, null, 2));
    if (tail) {
      const result = await replaceWithTail(ws, shot, plan, files, nativeVideo.manifestFile, tail);
      const fresh = this.projects.openProject(projectId);
      const now = fresh.shots.find(s => s.id === shot.id);
      if (!now || fresh.dirPath !== dir || !equal(now, shot) || this.queue.detectPlanDrift(plan).drifted)
        throw new Error(stale.message);
      tailSource(fresh, now, tail);
      return { files, ...result, plan };
    }
    return { files, nativeVideo, plan, tail: undefined };
  }
}
