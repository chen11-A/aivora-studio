import { dialog, type BrowserWindow } from "electron";
import path from "node:path";
import { IPC_CHANNELS } from "../../shared/ipc-contract";
import type { ProjectStore } from "../storage/project-store";
import type { AuthorizedIpcRegistrar } from "./ipc-helpers";

function describeDamage(serialized: string): string {
  try {
    const items = JSON.parse(serialized) as { path: string; kind: string }[];
    const labels: Record<string, string> = { missing: "文件缺失", mismatch: "摘要不符", unreadable: "引用记录无法解析" };
    return items.map((item) => `${item.path}：${labels[item.kind] ?? "需要核对"}`).join("\n");
  } catch { return "素材问题清单无法读取，请取消并重试。"; }
}

export function registerArchiveIpc(handle: AuthorizedIpcRegistrar, deps: { getWindow: () => BrowserWindow | null; projects: ProjectStore }, allowedRevealPaths: Set<string>): void {
  handle(IPC_CHANNELS.EXPORT_ARCHIVE, async (projectId: string) => {
    const win = deps.getWindow();
    if (!win) return { ok: false, message: "窗口不可用" };
    const ws = deps.projects.openProject(projectId);
    const chosen = await dialog.showSaveDialog(win, {
      title: "导出工程备份包（含数据库与工程素材，不含 exports/ 成片）",
      defaultPath: `${ws.project.name}-备份.zip`,
      filters: [{ name: "AIVORA 工程备份", extensions: ["zip"] }],
    });
    if (chosen.canceled || !chosen.filePath) {
      return { ok: false, message: "已取消导出备份" };
    }
    try {
      const report = await deps.projects.exportArchiveToPath(projectId, chosen.filePath);
      allowedRevealPaths.add(path.resolve(chosen.filePath));
      const unverified = report.issues.filter((item) => item.kind === "unverified").length;
      return { ok: true, path: chosen.filePath, message: `工程备份包已保存${unverified ? `；${unverified} 项素材无原始摘要，无法核验原始内容` : ""}（不含外部导出成片）。` };
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      if (detail.startsWith("[DAMAGED_CONFIRM]")) {
        const damage = detail.slice("[DAMAGED_CONFIRM]".length);
        const choice = await dialog.showMessageBox(win, { type: "warning", title: "素材不完整", message: "部分素材缺失或摘要不符。是否导出标记为不完整的救援备份？", detail: describeDamage(damage), buttons: ["取消", "导出救援备份"], defaultId: 0, cancelId: 0 });
        if (choice.response === 1) {
          try {
            const report = await deps.projects.exportArchiveToPath(projectId, chosen.filePath, { allowDamaged: true, expectedDamage: damage });
            allowedRevealPaths.add(path.resolve(chosen.filePath));
            return { ok: true, path: chosen.filePath, message: `已导出不完整救援备份，包含 ${report.issues.length} 项素材问题；请保留原工程并核对报告。` };
          } catch (retryError) { return { ok: false, message: `导出救援备份失败：${String(retryError)}` }; }
        }
        return { ok: false, message: "已取消导出救援备份，原作品未改变。" };
      }
      return { ok: false, message: `导出工程备份失败：${err instanceof Error ? err.message : String(err)}` };
    }
  });

  handle(IPC_CHANNELS.IMPORT_ARCHIVE, async () => {
    const win = deps.getWindow();
    if (!win) return { ok: false, message: "窗口不可用" };
    const chosen = await dialog.showOpenDialog(win, {
      title: "导入工程备份包",
      properties: ["openFile"],
      filters: [{ name: "AIVORA 工程备份", extensions: ["zip"] }],
    });
    if (chosen.canceled || !chosen.filePaths[0]) {
      return { ok: false, canceled: true, message: "已取消导入" };
    }
    try {
      const project = await deps.projects.importArchiveFromPath(chosen.filePaths[0]);
      return { ok: true, project, message: `已导入作品「${project.project.name}」。${project.archiveRecoveryWarnings?.length ? `有 ${project.archiveRecoveryWarnings.length} 项素材缺少原始摘要，请核对。` : ""}历史提案须重新生成；未完成费用需核对。` };
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      if (detail.startsWith("[RESCUE_CONFIRM]")) {
        const damage = detail.slice("[RESCUE_CONFIRM]".length);
        const choice = await dialog.showMessageBox(win, { type: "warning", title: "不完整救援备份", message: "此备份含缺失或摘要不符的素材。是否导入救援副本？", detail: describeDamage(damage), buttons: ["取消", "导入救援副本"], defaultId: 0, cancelId: 0 });
        if (choice.response === 1) {
          try {
            const project = await deps.projects.importArchiveFromPath(chosen.filePaths[0], { allowDamaged: true, expectedDamage: damage });
            return { ok: true, project, message: `已导入不完整救援副本「${project.project.name}」，请核对 ${project.archiveRecoveryWarnings?.length ?? 0} 项素材问题；历史提案须重新生成。` };
          } catch (retryError) { return { ok: false, canceled: false, message: `导入救援副本失败：${String(retryError)}` }; }
        }
        return { ok: false, canceled: true, message: "已取消导入救援副本。" };
      }
      return { ok: false, canceled: false, message: `导入备份包失败（未写入任何工程，文件可能损坏或已截断）：${detail}` };
    }
  });

}
