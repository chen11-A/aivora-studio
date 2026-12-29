import type { BrowserWindow } from "electron";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { IPC_CHANNELS } from "../../shared/ipc-contract";
import type { ExternalDropScanResult, ExternalPackExportResult } from "../../shared/types/external-pack";
import { registerExternalAndModelExtraIpc, stopDownloadFolderWatcher } from "../ipc/register-external-ipc";
import { GlobalConfigStore } from "../storage/global-store";
import { ProjectStore } from "../storage/project-store";
import { exportExternalShotPack } from "./external-pack";

const { handlers, pick } = vi.hoisted(() => ({
  handlers: new Map<string, (event: object, input: unknown) => unknown>(),
  pick: vi.fn(),
}));
vi.mock("electron", () => ({
  app: { once: vi.fn(), getPath: () => "" },
  ipcMain: {
    handle: (channel: string, fn: (event: object, input: unknown) => unknown) => handlers.set(channel, fn),
    removeHandler: (channel: string) => handlers.delete(channel),
  },
  dialog: { showOpenDialog: pick },
}));

const cleanups: Array<() => void> = [];
afterEach(() => {
  stopDownloadFolderWatcher();
  handlers.clear();
  pick.mockReset();
  while (cleanups.length) cleanups.pop()!();
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "aivora-pack-revision-"));
  const projects = new ProjectStore(join(root, "ws"));
  cleanups.push(() => {
    projects.closeAll();
    rmSync(root, { recursive: true, force: true });
  });
  const ws = projects.createProject({ name: "山路", aspectRatio: "16:9" });
  const first = ws.shots[0]!;
  const ids = { projectId: ws.project.id, episodeId: first.episodeId };
  const edit = (visualPrompt: string) => projects.updateShot({
    projectId: ids.projectId, shotId: first.id, visualPrompt, videoPlanMode: "paid_video",
  });
  edit("行人经过山口。");
  return { root, projects, ids, edit, shotId: first.id, target: join(root, "out") };
}

it("exports a fresh episode directory and defaults the chooser to the current run without rewriting old returns", async () => {
  const { root, projects, ids, edit, shotId, target } = fixture();
  const config = new GlobalConfigStore(join(root, "cfg"), {
    isAvailable: () => false, encryptToBase64: () => { throw new Error(); }, decryptFromBase64: () => { throw new Error(); },
  });
  cleanups.push(() => config.close());
  const revealed = new Set<string>();
  registerExternalAndModelExtraIpc({
    projects, globalConfig: config, getWindow: () => ({} as BrowserWindow), assertAuthorized: () => {},
    allowedRevealPaths: revealed, fetcher: async () => { throw new Error("Offline test"); },
  });
  mkdirSync(target);
  pick.mockImplementation(async (_window, options) => ({ canceled: false, filePaths: [options.defaultPath ?? target] }));
  const exportPack = async () => {
    const result = await handlers.get(IPC_CHANNELS.EXPORT_EXTERNAL_PACK)!({}, ids) as ExternalPackExportResult;
    expect(result.ok, result.message).toBe(true);
    expect(revealed.has(result.outputDir!)).toBe(true);
    return result.outputDir!;
  };
  const scan = async (folderDir?: string) =>
    await handlers.get(IPC_CHANNELS.SCAN_EXTERNAL_DROP)!({}, { ...ids, folderDir }) as ExternalDropScanResult;
  const first = await exportPack();
  expect(basename(first)).toMatch(/_外采包$/);
  const firstDrop = join(first, "回流放入这里");
  const oldReturn = join(firstDrop, "01.mp4");
  writeFileSync(oldReturn, "synthetic-old-return");
  const notes = join(first, "首帧图", "留档.txt");
  writeFileSync(notes, "user note");
  const snapshot = [notes, oldReturn, join(first, "pack-manifest.json"), join(first, "提示词总表.md"), join(first, "提示词总表.txt")]
    .map(file => ({ file, bytes: readFileSync(file) }));
  expect((await scan()).matchedCount).toBe(1);

  edit("镜头转向山谷。");
  const second = await exportPack();
  expect(second).not.toBe(first);
  expect(dirname(second)).toBe(target);
  for (const { file, bytes } of snapshot) expect(readFileSync(file)).toEqual(bytes);
  const secondDrop = join(second, "回流放入这里");
  expect((await scan()).items).toEqual([]);
  expect(pick.mock.calls.at(-1)?.[1].defaultPath).toBe(secondDrop);
  expect((await scan(firstDrop)).items[0]).toMatchObject({ matchedShotId: null, provenanceStatus: "manual_review" });
  writeFileSync(join(secondDrop, "01.mp4"), "synthetic-new-return");
  expect((await scan()).items).toMatchObject([{ matchedShotId: shotId, provenanceStatus: "matched" }]);
  expect((await scan(firstDrop)).matchedCount).toBe(0);
});

it.each(["directory", "file"])("leaves a pre-existing %s with the preferred pack name untouched", kind => {
  const { projects, ids, root, target } = fixture();
  const workspace = projects.openProject(ids.projectId);
  const save = (targetDir: string) => exportExternalShotPack({
    workspace, projectDir: workspace.dirPath, episodeId: ids.episodeId, targetDir,
  });
  const preferred = basename(save(join(root, "initial")).outputDir!);
  const reserved = join(target, preferred);
  mkdirSync(target);
  if (kind === "directory") mkdirSync(join(reserved, "首帧图"), { recursive: true });
  const note = kind === "directory" ? join(reserved, "首帧图", "01.jpg") : reserved;
  writeFileSync(note, "pre-existing file");
  const one = save(target);
  const two = save(target);
  expect(one.ok && two.ok).toBe(true);
  expect(new Set([reserved, one.outputDir, two.outputDir]).size).toBe(3);
  expect(readFileSync(note, "utf8")).toBe("pre-existing file");
  if (kind === "directory") expect(readdirSync(reserved)).toEqual(["首帧图"]);
});
