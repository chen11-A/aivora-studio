import type { ProjectWorkspace } from "../../shared/types/domain";
import type { SharedLibraryAsset } from "../../shared/types/v23-features";
import { listSafeDesktopSharedAssets } from "../mcp/mcp-shared-review";
import type { ProjectStore } from "./project-store";

/** Existing libraries remain readable; unsafe global path/manifest mutations fail closed. */
export class SharedAssetLibrary {
  constructor(private readonly projects: ProjectStore) {}

  list(): SharedLibraryAsset[] { return listSafeDesktopSharedAssets(this.projects); }

  saveFromProject(input: { projectId: string; assetId: string; tags?: string[] }): { item: SharedLibraryAsset; message: string } {
    void input;
    throw new Error("共享库写入暂不可用：跨进程目录与清单保护尚未完成，未修改素材或共享库。");
  }

  importIntoProject(input: { projectId: string; sharedAssetId: string }): { workspace: ProjectWorkspace; assetId: string; message: string } {
    void input;
    throw new Error("直接引用已停用，请先查看导入预览并明确确认；不会覆盖现有资产。");
  }

  delete(sharedAssetId: string): { ok: boolean; message: string } {
    void sharedAssetId;
    return { ok: false, message: "共享库移除暂不可用：跨进程清单保护尚未完成，未修改共享库。" };
  }
}
