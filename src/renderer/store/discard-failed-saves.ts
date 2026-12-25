import type { ProjectWorkspace } from "../../shared/types/domain";
import type { SaveState } from "../lib/persistence-queue";

/** Keep failed drafts and retry tasks until a same-session disk reload succeeds. */
export async function discardFailedDrafts(args: {
  workspace: ProjectWorkspace | null;
  currentWorkspace: () => ProjectWorkspace | null;
  reload: (projectId: string) => Promise<ProjectWorkspace>;
  reset: () => void;
  clearErrors: () => void;
  set: (value: { workspace?: ProjectWorkspace; saveState: SaveState; saveError: string | null }) => void;
  formatError: (error: unknown) => string;
}): Promise<void> {
  const ws = args.workspace;
  if (!ws) { args.reset(); args.clearErrors(); args.set({ saveState: "idle", saveError: null }); return; }
  try {
    const clean = await args.reload(ws.project.id);
    if (!clean || clean.project.id !== ws.project.id || args.currentWorkspace() !== ws)
      throw new Error("作品已改变，未放弃未保存的修改");
    args.reset(); args.clearErrors();
    args.set({ workspace: clean, saveState: "saved", saveError: null });
  } catch (err) {
    args.set({ saveState: "error", saveError: `重读失败，未保存的草稿仍保留（${args.formatError(err)}）` });
  }
}
