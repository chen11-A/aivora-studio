import { approveLocalCancel, type LocalCancelScope } from "./local-cancel";
import { approveOutput, type OutputScope } from "./export";
import { realpathSync } from "node:fs";
import { isAbsolute } from "node:path";
import { openProject, type ProjectAsset } from "../core";
import { compileTimeline, type TimelineDocument } from "../timeline";

export type ProjectScope = { projectPath: string; projectId: string; allowEdits: boolean; output?: OutputScope; localCancel?:LocalCancelScope };

/** Scope is fixed by the trusted local process launcher, never by an MCP request. */
export function parseScope(args: readonly string[]): ProjectScope {
  let projectPath: string | undefined;
  let projectId: string | undefined;
  let allowEdits = false;
  let output: OutputScope | undefined;
  let profile:string|undefined, cancelJob:string|undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--project" && projectPath === undefined) projectPath = args[++i];
    else if (arg === "--project-id" && projectId === undefined) projectId = args[++i];
    else if (arg === "--output-directory" && output === undefined) output = approveOutput(args[++i] ?? "");
    else if (arg === "--comfy-user-data-directory" && profile === undefined) profile=args[++i]??"";
    else if (arg === "--allow-local-comfy-cancel-job" && cancelJob === undefined) cancelJob=args[++i]??"";
    else if (arg === "--allow-edits" && !allowEdits) allowEdits = true;
    else throw new Error("MCP 启动参数无效。");
  }
  if (!projectPath || !isAbsolute(projectPath) || !projectId || !projectId.trim()) {
    throw new Error("请从本地明确指定 v4 工程的绝对路径和工程 ID。");
  }
  if((profile===undefined)!==(cancelJob===undefined))throw Error("本机取消必须同时批准桌面数据目录和单个工程任务 ID。");
  const localCancel=profile!==undefined&&cancelJob!==undefined?approveLocalCancel(profile,cancelJob):undefined;
  return { projectPath: realpathSync(projectPath), projectId, allowEdits, output, localCancel };
}

function validateTimeline(timeline: TimelineDocument, assets: readonly ProjectAsset[]): void {
  const plan = compileTimeline(timeline);
  for (const span of [...plan.videoSpans, ...plan.audioSpans]) {
    const asset = assets.find(item => item.id === span.assetId);
    if (!asset || asset.durationTick === undefined || span.sourceOutTick > asset.durationTick) {
      throw new Error("时间线引用不存在或长度不足的素材。");
    }
  }
  if (plan.videoSpans.some(span => assets.find(item => item.id === span.assetId)?.kind !== "video")) {
    throw new Error("主画面轨必须由视频组成。");
  }
}

export function openScopedProject(scope: ProjectScope) {
  const repo = openProject<TimelineDocument>(scope.projectPath, validateTimeline);
  try {
    if (repo.snapshot().project.id !== scope.projectId) throw new Error("工程 ID 不匹配。");
    return repo;
  } catch (error) {
    repo.close();
    throw error;
  }
}
export { validateTimeline as validateMcpTimeline };
