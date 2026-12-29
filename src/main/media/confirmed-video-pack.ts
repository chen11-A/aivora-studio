import { randomUUID } from "node:crypto";
import { alignmentBasis, calibrationIdentity, contactBindingIssue, visibleRetainingEdge } from "../../shared/spatial-calibration";
import { observedCalibrationIssue } from "../../shared/contact-observation";
import { getSceneSpatialProfile } from "../storage/scene-spatial-profile-store";
import type { TailSelection } from "../../shared/tail-edit";
import type { ProjectWorkspace, Shot } from "../../shared/types/domain";
import type { FlowNotesQuery } from "../../shared/flow-notes";
import { FlowNotes } from "./flow-notes";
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
  private notes?: FlowNotes;
  private readonly previews = new Map<string, { planId:string; input:TailInput; signature:string; expires:number }>();
  configureNotes(root:string) { this.notes=new FlowNotes(root,this.projects); }
  findTask(projectId:string,episodeId:string,shotId:string,digest:string,localTaskId?:string) {
    return this.notes?.find(projectId,episodeId,shotId,digest,localTaskId);
  }
  reviewTasks(projectId:string,episodeId:string,query:FlowNotesQuery):ExternalPackExportResult {
    if (!this.notes) throw Error("本机待核记录目前不可用。");
    const tasks=this.notes.review(projectId,episodeId,query);
    return {ok:true,message:"仅本地手填记录，网页状态和实扣未核实。",tasks};
  }
  private calibration(ws:ProjectWorkspace,shot:Shot,tail:TailInput) {
    if (!tail.calibrationSha) return;
    const profile=getSceneSpatialProfile(this.projects,ws.project.id,shot.sceneId);
    const mark=profile?.pageAlignments?.find(r=>r.shotId===shot.id && r.takeId===tail.takeId &&
      r.phase==="夹紧" && sha(calibrationIdentity(r))===tail.calibrationSha);
    const start=Number(shot.performanceSheet?.beats.at(-2)?.timeRange.match(/^\s*(\d+(?:\.\d+)?)/)?.[1]);
    const locked=Math.ceil(start*24-1e-8);
    if (!mark || mark.mediaSha256!==tail.sourceSha || sha(alignmentBasis(shot,ws))!==mark.basis ||
        observedCalibrationIssue(ws,shot,mark,true) || contactBindingIssue(mark,locked,tail.side,start))
      throw Error("底片、标定、锁帧、抽向或机位已变化，请重新核对夹紧帧。");
    return mark;
  }
  private readonly plans = new Map<string, { plan: GenerationPlan; expires: number }>();
  private livePlan(id: string) {
    const item = this.plans.get(id);
    return item && Date.now() < item.expires ? item.plan : undefined;
  }
  constructor(private readonly projects: ProjectStore,
    private readonly queue: Pick<GenerationJobQueue, "preparePlan" | "detectPlanDrift">) {}

  remember(plan: GenerationPlan) {
    if (plan.kind === "video" && !plan.assetId && plan.protocol === "gemini-official") {
      if (!this.plans.has(plan.planId))
        this.plans.set(plan.planId, { plan: structuredClone(plan), expires: Date.now() + 15 * 60_000 });
      if (this.plans.size > 32) this.plans.delete(this.plans.keys().next().value!);
    }
    return plan;
  }

  async previewTail(projectId:string,episodeId:string,supplied:GenerationPlan,tail:TailInput):Promise<ExternalPackExportResult> {
    if (!tail.edit) throw Error("请先选择原速窗口或整段适配。");
    const {files,nativeVideo,tail:info,mark}=await this.assemble(projectId,episodeId,supplied,tail);
    if (!info) throw Error("未生成本机预览。");
    const reviewId=randomUUID();
    const signature=sha(String(files.get(nativeVideo.manifestFile)));
    this.previews.set(reviewId,{planId:supplied.planId,input:structuredClone(tail),signature,expires:Date.now()+10*60_000});
    if (this.previews.size>12) this.previews.delete(this.previews.keys().next().value!);
    const url=(name:string)=>"data:image/png;base64,"+(files.get(name) as Buffer).toString("base64");
    return {ok:true,message:"本机预览，尚未导出。请核对同机位、夹点、压边、保护区和取窗。",tailReceipt:{
      reviewId,firstImage:url("02-first_frame.png"),lastImage:url("03-last_frame.png"),version:info.version,
      flowSec:info.flowSec,contact:info.contact,prompt:String(files.get(nativeVideo.promptFile)),lockedFrames:info.firstFrameIndex+1,
      cut:info.cut,protectedRect:mark?.protectedRect,
      calibration:mark ? "已核对标定摘要。"+(visibleRetainingEdge(mark.witnesses)?"压边已人工标记，抽取比例是简模目标，实际夹持和位移须看回片。":"压边未知，画框不能充当书页边。") :
        "未绑定标定，机位、夹点与压边须人工核对。",
    }};
  }

  async save(projectId: string, episodeId: string, supplied: GenerationPlan, target: string, selected?: TailSelection): Promise<ExternalPackExportResult> {
    try {
      const review=selected?.reviewId ? this.previews.get(selected.reviewId) : undefined;
      if (selected) {
        if (!review || !selected.reviewId || review.planId!==supplied.planId || Date.now()>=review.expires ||
            !equal(review.input,{side:selected.side,flowSec:selected.flowSec,takeId:selected.takeId,sourceSha:selected.sourceSha,
              edit:selected.edit,calibrationSha:selected.calibrationSha,lastPath:review.input.lastPath}))
          throw Error("末段输入已过期或变更，请重新预览。");
        this.previews.delete(selected.reviewId);
      }
      const tail=review?.input;
      const built = await this.assemble(projectId, episodeId, supplied, tail);
      if (this.livePlan(supplied.planId) !== built.plan) throw Error(stale.message);
      const { files, nativeVideo } = built;
      const manifest=String(files.get(nativeVideo.manifestFile));
      if (review && (Date.now()>=review.expires || sha(manifest)!==review.signature))
        throw Error("原文、目标图或底片已改变，请重新核对。");
      const record=JSON.parse(manifest);
      const localTaskId=this.notes ? randomUUID() : undefined;
      if (localTaskId) files.set(nativeVideo.manifestFile,JSON.stringify({...record,localTaskId},null,2));
      const info = built.tail;
      const url = (file: string) => "data:image/png;base64," + (files.get(file) as Buffer).toString("base64");
      const tailReceipt = info ? {
        prompt: String(files.get(nativeVideo.promptFile)), firstImage: url("02-first_frame.png"),
        lastImage: url("03-last_frame.png"), version: info.version, lockedFrames: info.firstFrameIndex + 1,
        flowSec: info.flowSec, contact: info.contact,cut:info.cut,protectedRect:built.mark?.protectedRect,
      } : undefined;
      const outputDir = mkdtempSync(path.join(target, "AIVORA-Flow-"));
      for (const [file, bytes] of files) writeFileSync(path.join(outputDir, file), bytes, { flag: "wx" });
      if (this.notes && localTaskId) {
        try {
          this.notes.add(projectId,episodeId,supplied.shotId,{
            id:localTaskId,manifestSha:sha(String(files.get(nativeVideo.manifestFile))),promptSha:nativeVideo.promptSha256,
            model:record.model,seconds:record.durationSec,createdAt:new Date().toISOString(),revision:0,
            slots:record.images.map((i:{role:string;sha256:string})=>i.role+"/"+i.sha256.slice(0,12)),
          });
        } catch { return {ok:false,message:"文件已写入，但本机待核记录未保存。请勿提交或重复下单，先核对导出目录。",outputDir}; }
      }
      return { ok: true, localTaskId, message: "已导出确认原文与拟发送图片，未提交生成。", outputDir, nativeVideo, ...(tailReceipt ? {tailReceipt} : {}), exportedShotsCount: 1 };
    } catch (e) {
      if (selected && e instanceof Error && /^[\u4e00-\u9fff]/.test(e.message)) return {ok:false, message:e.message};
      return { ok: false, message: "导出未完成，请检查计划、参考文件和目录权限。请勿使用不完整的目录。" };
    }
  }

  async rebuild(projectId: string, episodeId: string, shotId: string, flowExportOnly: boolean, qualityTier?: "draft" | "final", tail?: TailInput) {
    const plan = this.queue.preparePlan({ projectId, shotId, kind: "video", flowExportOnly, qualityTier });
    if (!eligible(plan) || plan.protocol !== "gemini-official") throw new Error(stale.message);
    return this.assemble(projectId, episodeId, this.remember(plan), tail);
  }

  private async assemble(projectId: string, episodeId: string, supplied: GenerationPlan, tail?: TailInput) {
    const plan = this.livePlan(supplied.planId);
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
        this.livePlan(plan.planId) !== plan || this.queue.detectPlanDrift(plan).drifted) throw new Error(stale.message);
    const current = this.queue.preparePlan({ projectId, shotId: shot.id, kind: "video", qualityTier: plan.qualityTier, flowExportOnly: plan.flowExportOnly });
    if (!eligible(current) || current.protocol !== plan.protocol || current.flowExportOnly !== plan.flowExportOnly || current.modelId !== plan.modelId || current.inputSha256 !== plan.inputSha256 ||
        current.providerSnapshotJson !== plan.providerSnapshotJson || current.lockedInput.finalPrompt !== locked.finalPrompt ||
        !equal(structuredClone(current.visualInputs), visual)) throw new Error(stale.message);
    const line = compileSpatialBlockingPromptLine(shot.spatialBlocking, shot.visualPrompt, shot.characterAssetIds);
    const text = Boolean(line && locked.finalPrompt.includes(line));
    if (Boolean(visual.spatial?.text) !== text) throw new Error(stale.message);
    const image = visual.spatial?.image && images.length > 0;
    const firstFrameFile = images.find(i => i.role === "first_frame")?.file ?? null;
    const nativeVideo: NonNullable<ExternalPackExportResult["nativeVideo"]> = {
      promptFile, manifestFile: "manifest.json", firstFrameFile, promptSha256: sha(locked.finalPrompt),
      spatialUse: image ? (text ? "text+image" : "image") : text ? "text" : "none",
    };
    const up = plan.upstreamAdoptedTake;
    // Only the local route digest leaves the app. It does not attest to the web account.
    const route = plan.flowExportOnly ? null : JSON.parse(plan.providerSnapshotJson);
    const handoff = { channel: "google-flow-manual", routeSha256: sha(JSON.stringify([
      plan.protocol, plan.modelId, plan.flowExportOnly ? "manual" : "configured",
      route?.source, route?.sourceId, route?.baseUrl, route?.credentialGeneration,
    ])) };
    files.set(nativeVideo.manifestFile, JSON.stringify({
      ...nativeVideo, images,
      binding: {
        schema: 1, handoff, projectId, episodeId, shotId: shot.id, inputSha256: plan.inputSha256,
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
      this.calibration(ws,shot,tail);
      const result = await replaceWithTail(ws, shot, plan, files, nativeVideo.manifestFile, tail);
      const fresh = this.projects.openProject(projectId);
      const now = fresh.shots.find(s => s.id === shot.id);
      if (!now || fresh.dirPath !== dir || !equal(now, shot) || this.queue.detectPlanDrift(plan).drifted)
        throw new Error(stale.message);
      tailSource(fresh, now, tail);
      const mark = this.calibration(fresh, now, tail);
      const goal = files.get("03-last_frame.png");
      if (!Buffer.isBuffer(goal) || !goal.length) throw Error("缺少实际末帧图片，请重新选取。");
      if (mark?.goalReview && sha(goal) !== mark.goalReview.sha256)
        throw Error("标定所审目标图已变化，请回到接触预演重新核对。");
      if (this.livePlan(plan.planId) !== plan) throw Error(stale.message);
      return { files, ...result, plan, mark };
    }
    return { files, nativeVideo, plan, tail: undefined, mark:undefined };
  }
}
