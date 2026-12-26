import { lstatSync, realpathSync } from "node:fs";
import { ensureSafeDirectoryChild, resolveSafeLibraryRoot } from "../storage/shared-library-safe-io";
import { randomUUID } from "node:crypto";
import type { ProjectStore } from "../storage/project-store";
import type { SharedAssetLibrary } from "../storage/shared-asset-library";

type Request = { projectId: string; sharedAssetId: string; targetName?: string };
type Approval = Required<Request> & { id: string; item: string; directories: string; expires: number };
const approvals = new WeakMap<object, Approval>();

function directoryStamp(projects: ProjectStore, projectId: string): string {
  const project = projects.resolveProjectDir(projectId);
  const root = resolveSafeLibraryRoot(projects.getWorkspaceRoot(), false);
  if (!project || !root) throw new Error("共享库或作品目录已变化，请重新核对。");
  const target = realpathSync.native(project);
  return JSON.stringify([root, ensureSafeDirectoryChild(root, "assets", false), target, ensureSafeDirectoryChild(target, "assets", false)].map(dir => {
    if (!dir) return null;
    const stat = lstatSync(dir, { bigint: true });
    if (!stat.isDirectory() || !stat.ino) throw new Error("无法核对导入目录身份。");
    return [dir, String(stat.dev), String(stat.ino), String(stat.birthtimeNs)];
  }));
}

export function approveSharedImport(projects: ProjectStore, library: SharedAssetLibrary, input: Request) {
  try {
    const { projectId, sharedAssetId } = input;
    const db = projects.withProjectDb(projectId, connection => connection);
    approvals.delete(db);
    const directories = directoryStamp(projects, projectId);
    const { item, thumbnail } = library.previewItem(sharedAssetId);
    const name = (input.targetName ?? item.name).trim();
    if (!name || name.length > 80 || /[\0\r\n]/.test(name)) throw new Error("请填写有效的资产名称。");
    const approvalId = randomUUID();
    if (directories !== directoryStamp(projects, projectId)) throw new Error("预览期间目录变化，请重试。");
    approvals.set(db, {
      directories,
      id: approvalId, projectId, sharedAssetId, targetName: name,
      item: JSON.stringify(item), expires: Date.now() + 5 * 60_000,
    });
    return {
      ok: true, approvalId, thumbnail, message: "请核对导入内容。",
      preview: {
        name, kind: item.kind, description: item.description, imageSha256: item.mediaSha256,
        hasImage: !!item.mediaRelPath, canApply: true, blockedReason: null,
        notice: "可返回修改名称或跳过。同名不同内容仅在确认改名后新建。相同内容不会重复导入。",
      },
    };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : "预览失败。" };
  }
}

export function importReviewedAsset(projects: ProjectStore, library: SharedAssetLibrary,
  input: Request & { approvalId: string; conflictPolicy?: "reject" | "rename" }) {
  const db = projects.withProjectDb(input.projectId, connection => connection);
  const approval = approvals.get(db);
  if (!approval || approval.id !== input.approvalId) throw new Error("请先预览并确认共享资产。");
  approvals.delete(db);
  if (approval.expires <= Date.now() || approval.directories !== directoryStamp(projects, input.projectId) || approval.projectId !== input.projectId ||
      approval.sharedAssetId !== input.sharedAssetId || approval.targetName !== (input.targetName ?? approval.targetName).trim()) {
    throw new Error("预览过期或导入内容已变化，请重新核对。");
  }
  return library.importIntoProject({
    projectId: approval.projectId, sharedAssetId: approval.sharedAssetId, targetName: approval.targetName,
    conflictPolicy: input.conflictPolicy === "rename" ? "rename" : "reject", expectedItem: approval.item,
  });
}
