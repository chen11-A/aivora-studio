import { dialog, type BrowserWindow } from "electron";
import type { ConfirmedVideoPacks } from "../media/confirmed-video-pack";
import { linkFlowReturn } from "../media/flow-return";
import type { ProjectStore } from "../storage/project-store";

export async function pickFlowReturn(win: BrowserWindow | null, projects: ProjectStore, packs: ConfirmedVideoPacks,
  projectId: string, episodeId: string, shotId: string) {
  if (!win) throw new Error("窗口不可用");
  const pick = async (title: string, extensions: string[]) => {
    const choice = await dialog.showOpenDialog(win, { title, properties: ["openFile"], filters: [{ name: title, extensions }] });
    if (choice.canceled || !choice.filePaths[0]) throw new Error("已取消关联。");
    return choice.filePaths[0];
  };
  const manifest = await pick("选择本镜导出包中的 manifest.json", ["json"]);
  const video = await pick("选择对应的本地回片", ["mp4", "webm", "mov", "m4v", "mkv"]);
  return linkFlowReturn(projects, packs, { projectId, episodeId, shotId }, manifest, video, async (detail, readOnly, fit) => {
    const result = await dialog.showMessageBox(win, {
      type: "question", message: readOnly ? "旧包仅核对内容，无法确认镜头归属" : "确认将这个视频关联到本镜计划？",
      detail, buttons: readOnly ? ["关闭"] : ["取消", fit ? "同意整段变速，仅加入候选" : "仅加入候选"], defaultId: 0, cancelId: 0,
    });
    return result.response === 1;
  });
}
