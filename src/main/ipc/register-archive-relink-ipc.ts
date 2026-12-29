import { dialog, type BrowserWindow } from "electron";
import { IPC_CHANNELS } from "../../shared/ipc-contract";
import type { ArchiveRelink, ArchiveRelinkResult } from "../../shared/types/archive-relink";
import { currentArchiveIssues, reconnectFile } from "../storage/archive-relink";
import { inspectFileFull } from "../storage/asset-cleanup-fs";
import type { ProjectStore } from "../storage/project-store";
import type { AuthorizedIpcRegistrar } from "./ipc-helpers";

export function registerArchiveRelink(handle: AuthorizedIpcRegistrar,
  deps: { getWindow: () => BrowserWindow | null; projects: ProjectStore }) {
  handle(IPC_CHANNELS.RELINK_ARCHIVE_MEDIA, async ({ projectId, repair }: ArchiveRelink): Promise<ArchiveRelinkResult> => {
    const issues = currentArchiveIssues(deps.projects, projectId);
    if (!repair) return { issues, message: issues.length ? "仅列当前镜头和候选的可能引用，历史资料仍需核对。" : "当前未发现缺件或摘要异常。" };
    const item = issues.find(i => i.path === repair.path && i.basis === repair.basis);
    if (!item?.expected) return { issues, message: "缺件已变化或没有唯一的原始摘要，未写入。" };
    const win = deps.getWindow();
    if (!win) throw new Error("请重新打开作品。");
    const chosen = await dialog.showOpenDialog(win, { title: "选择原始素材，文件名可以不同", properties: ["openFile"] });
    const source = chosen.filePaths[0];
    if (chosen.canceled || !source) return { issues, message: "已取消。" };
    if (inspectFileFull(source, true)?.sha256 !== item.expected)
      return { issues, message: "原始摘要不符或文件不可用。同名不能代替内容核验，未重连。" };
    const n = item.impacted.reduce((sum, e) => sum + e.shots.length, 0);
    const confirm = await dialog.showMessageBox(win, {
      type: "question", buttons: ["取消", "仅补回这一文件"], defaultId: 0, cancelId: 0,
      message: "已核对原始摘要，复制到本作品缺失位置？",
      detail: [source, "→ " + item.path, "SHA-256 " + item.expected,
        "可能涉及 " + item.impacted.length + " 集 " + n + " 镜。保留源文件、已有文件和镜头选版。"].join("\n"),
    });
    if (confirm.response !== 1) return { issues, message: "已取消重连。" };
    reconnectFile(deps.projects, projectId, item, source);
    const next = currentArchiveIssues(deps.projects, projectId);
    return { issues: next, message: "已补回 " + item.path + "，复读 SHA-256 " + item.expected +
      "。涉及 " + item.impacted.length + " 集 " + n + " 镜。" +
      (next.some(i => i.path === item.path) ? "仍有引用待核，请看清单。" : "当前原始摘要一致。") };
  });
}
