import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { buildDirectorShotAssistantConnection } from "../../shared/director-assistant-context";
import { supportsRepairSheet } from "../../shared/director-repair-sheet";
import type {
  DirectorShotAssistantRequest, PrepareRepairSheetRequest, RepairSheetEvidence, RepairSheetPreview,
} from "../../shared/director-v33-types";
import { resolveConfinedMediaPath } from "../media/media-protocol";
import { renderRepairContactSheet } from "../media/repair-contact-sheet";
import type { GlobalConfigStore } from "../storage/global-store";
import type { ProjectStore } from "../storage/project-store";
import { linkedShotFeedbackContext } from "../storage/shot-feedback";
import { verifyRepairFile } from "../storage/shot-feedback-repair";

type Dependencies = { projects: ProjectStore; globalConfig: GlobalConfigStore };
type Sheet = {
  binding: string;
  expires: number;
  bytes: Buffer;
  evidence: RepairSheetEvidence;
};

const previews = new WeakMap<ProjectStore, Map<string, Sheet>>();
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const stale = "返修版本、拼图或模型连接已变化，请重新预览并勾选。";
const ttl = 10 * 60_000;

function source(input: PrepareRepairSheetRequest, deps: Dependencies) {
  const snap = deps.globalConfig.getSnapshot();
  if (!supportsRepairSheet(snap)) throw new Error("请选择账号目录已声明支持图片输入的 ChatGPT 模型。");
  const { projectId, shotId, candidateTakeId, approvedContext, approvedConnection, approvedRoute } = input;
  const ws = deps.projects.openProject(projectId);
  if (!candidateTakeId || ws.project.id !== projectId || !isDeepStrictEqual(approvedRoute, snap.routing.script) ||
      approvedConnection !== buildDirectorShotAssistantConnection(snap) ||
      approvedContext !== linkedShotFeedbackContext(deps.projects, ws, shotId, {
        feedbackId: input.feedbackId, candidateTakeId,
      })) throw new Error(stale);
  verifyRepairFile(ws, shotId, candidateTakeId);
  const take = ws.takes.find(t => t.id === candidateTakeId && t.shotId === shotId)!;
  const file = resolveConfinedMediaPath(ws.dirPath, take.mediaPath);
  if (!file || !take.mediaSha256) throw new Error(stale);
  const binding = digest(Buffer.from(JSON.stringify([projectId, shotId, candidateTakeId, file, take.mediaSha256,
    take.versionNumber, input.feedbackId ?? null, approvedContext, approvedConnection, snap.routing.script])));
  return { binding, file, takeId: candidateTakeId, mediaSha256: take.mediaSha256, versionNumber: take.versionNumber };
}

export async function prepareRepairSheet(
  input: PrepareRepairSheetRequest, deps: Dependencies,
): Promise<RepairSheetPreview> {
  try {
    const { binding, file, ...video } = source(input, deps);
    const { bytes, columns, timesSec } = await renderRepairContactSheet(file).catch(() => {
      throw new Error("本地取帧失败，请检查视频及 FFmpeg。未发送任何内容。");
    });
    if (source(input, deps).binding !== binding) throw new Error(stale);
    const previewId = randomUUID();
    const sheets = previews.get(deps.projects) ?? new Map<string, Sheet>();
    previews.set(deps.projects, sheets);
    // Keep the precise JPEG shown in the UI, never accept arbitrary bytes/paths from the renderer.
    for (const [id, old] of sheets) if (old.binding === binding || old.expires <= Date.now()) sheets.delete(id);
    if (sheets.size >= 4) sheets.delete(sheets.keys().next().value!);
    const evidence = { ...video, columns, timesSec, sheetSha256: digest(bytes) };
    sheets.set(previewId, { binding, evidence, bytes, expires: Date.now() + ttl });
    setTimeout(() => sheets.delete(previewId), ttl).unref();
    return { ok: true, previewId, evidence: structuredClone(evidence), imageUrl: "data:image/jpeg;base64," + bytes.toString("base64") };
  } catch (error) {
    return { ok: false, message: error instanceof Error && !("code" in error) ? error.message : stale };
  }
}

export function consumeRepairSheet(input: DirectorShotAssistantRequest, deps: Dependencies) {
  const approval = input.attachRepairSheet;
  if (approval === undefined) return undefined;
  const sheets = previews.get(deps.projects);
  const sheet = approval && sheets?.get(approval.previewId);
  if (!input.candidateTakeId || input.attachStillFrame || !approval || approval.approved !== true || !sheet) {
    throw new Error("请先预览返修拼图，明确同意本次发送。不可同时附首帧。");
  }
  sheets!.delete(approval.previewId);
  const { evidence, bytes } = sheet;
  const request = { ...input, candidateTakeId: input.candidateTakeId };
  const validate = () => {
    if (sheet.expires <= Date.now() || approval.takeId !== evidence.takeId ||
        approval.versionNumber !== evidence.versionNumber || approval.mediaSha256 !== evidence.mediaSha256 ||
        approval.sheetSha256 !== evidence.sheetSha256 || digest(bytes) !== evidence.sheetSha256 ||
        source(request, deps).binding !== sheet.binding) throw new Error(stale);
  };
  validate();
  return { evidence, bytes, validate };
}
