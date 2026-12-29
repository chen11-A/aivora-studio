import { retainEndFrame } from "../storage/end-frame-candidates";
import type { Job } from "../../shared/types/domain";
import type { JobExecutionResult } from "../../shared/types/jobs";
import type { GlobalConfigStore } from "../storage/global-store";
import type { ProjectStore } from "../storage/project-store";
import { detectRasterImageMime } from "../providers/model-registry";
import { saveContentAddressedBytes } from "../storage/cas-file";
import { fetchGeminiMediaBytes } from "../providers/gemini-http";
import { recordAssetPortraitCandidateInDb, recordSuccessfulTakeInDb, resolveTrustedLockedSecrets, settleBudgetByJobIdInDb, updateJobRow, type LockedProviderSnapshot } from "./job-persistence";
import type { OAuthManager } from "../auth/auth-manager";
import { activeJobIdsForProject } from "./in-flight-generation";
import { commitRecoveryIfCurrent } from "./job-recovery";

export async function recoverImageResult(input: { projectId: string; remoteTaskId?: string }, job: Job, projects: ProjectStore, globalConfig: GlobalConfigStore, oauth: OAuthManager, fetcher: typeof fetch, active: boolean): Promise<JobExecutionResult | null> {
    if (job.remoteTaskId?.startsWith("image-result:")) {
      if (active || job.status === "running" || activeJobIdsForProject(input.projectId).has(job.id)) {
        return { ok: false, job, message: "原任务仍在运行，请等待完成后再找回。" };
      }
      if (input.remoteTaskId && input.remoteTaskId.trim() !== job.remoteTaskId) {
        return { ok: false, job, message: "结果凭据不匹配，请使用原任务记录找回。" };
      }
      try {
        const decryptRecovery = (
          globalConfig as GlobalConfigStore & { decryptRecoveryReference?: (value: string) => string }
        ).decryptRecoveryReference;
        if (!decryptRecovery) throw new Error("当前版本尚未启用远端图片结果解密接口");
        const ref = JSON.parse(decryptRecovery.call(globalConfig, job.remoteTaskId.slice("image-result:".length))) as { url: string; assetId: string | null; targetRole: string; prompt: string };
        const url = new URL(ref.url);
        if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error("结果地址无效");
        const snapshot = JSON.parse(job.providerSnapshot) as LockedProviderSnapshot;
        let bytes: Buffer;
        if (snapshot.protocol === "gemini-official") {
          const creds = await resolveTrustedLockedSecrets(snapshot, globalConfig, oauth);
          bytes = await fetchGeminiMediaBytes({ uri: ref.url, baseUrl: creds.trustedBaseUrl, apiKey: creds.apiKey }, fetcher);
        } else {
          let headers: Record<string, string> | undefined;
          if (snapshot.protocol === "comfy-worker") {
            const creds = await resolveTrustedLockedSecrets(snapshot, globalConfig, oauth);
            if (url.origin !== new URL(creds.trustedBaseUrl).origin) throw new Error("Worker 图片地址不属于已授权地址");
            headers = { Authorization: `Bearer ${creds.apiKey}` };
          }
          const response = await fetcher(ref.url, { headers, redirect: snapshot.protocol === "comfy-worker" ? "error" : "follow", signal: AbortSignal.timeout(60_000) });
          if (!response.ok) throw new Error(`下载结果失败 (HTTP ${response.status})`);
          bytes = Buffer.from(await response.arrayBuffer());
        }
        const mime = detectRasterImageMime(bytes);
        if (!mime) throw new Error("下载结果不是有效图片");
        const dir = projects.resolveProjectDir(input.projectId);
        if (!dir) throw new Error("作品目录不存在");
        const media = saveContentAddressedBytes(dir, bytes, mime.ext);
        return commitRecoveryIfCurrent(projects, job, job.remoteTaskId, () => {
          if (ref.assetId) recordAssetPortraitCandidateInDb(projects, { projectId: input.projectId, assetId: ref.assetId, media });
          else if (job.shotId && ref.targetRole === "end_frame") projects.withProjectDb(input.projectId, db => retainEndFrame(db, job.shotId!, media));
          else if (job.shotId) recordSuccessfulTakeInDb(projects, { projectId: input.projectId, shotId: job.shotId, kind: "image", candidateOnly: true, jobId: job.id, media, promptSnapshot: ref.prompt, providerInfo: "远端结果找回", durationSec: null });
          else throw new Error("结果缺少目标");
          const completed = updateJobRow(projects, input.projectId, job.id, { status: "succeeded", progress: 100, errorMessage: null });
          settleBudgetByJobIdInDb(projects, input.projectId, job.id, "succeeded", job.remoteTaskId);
          return { ok: true, job: completed, message: ref.targetRole === "end_frame" ? "尾帧已找回至候选，原绑定未变。" : "已找回远端图片，未重新提交生成请求。" };
        });
      } catch (error) {
        const message = `远端结果已保留，找回失败，请勿重新提交：${error instanceof Error ? error.message : String(error)}`;
        return commitRecoveryIfCurrent(projects, job, job.remoteTaskId, () => {
          const pending = updateJobRow(projects, input.projectId, job.id, { status: "unknown", errorMessage: message });
          return { ok: false, job: pending, message };
        });
      }
    }

    return null;
}
