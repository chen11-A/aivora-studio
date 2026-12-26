import { expect, it, vi } from "vitest";
import { IPC_CHANNELS } from "../../shared/ipc-contract";
import { registerArchiveIpc } from "./register-archive-ipc";

const dialogs = vi.hoisted(() => ({ showSaveDialog: vi.fn(), showOpenDialog: vi.fn(), showMessageBox: vi.fn() }));
vi.mock("electron", () => ({ dialog: dialogs }));

it("requires explicit confirmation of the same damage list before exporting or importing rescue archives", async () => {
  const damage = JSON.stringify([{ path: "assets/missing.mp4", kind: "missing" }]);
  const handlers = new Map<string, (...args: never[]) => unknown>();
  const exportArchiveToPath = vi.fn().mockRejectedValueOnce(new Error(`[DAMAGED_CONFIRM]${damage}`)).mockResolvedValueOnce({ issues: JSON.parse(damage), rescue: true });
  const importArchiveFromPath = vi.fn().mockRejectedValueOnce(new Error(`[RESCUE_CONFIRM]${damage}`)).mockResolvedValueOnce({ project: { name: "copy" }, archiveRecoveryWarnings: ["missing"] });
  const projects = { openProject: () => ({ project: { name: "source" } }), exportArchiveToPath, importArchiveFromPath };
  dialogs.showSaveDialog.mockResolvedValue({ canceled: false, filePath: "rescue.zip" });
  dialogs.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: ["rescue.zip"] });
  dialogs.showMessageBox.mockResolvedValue({ response: 1 });
  registerArchiveIpc(((channel: string, fn: (...args: never[]) => unknown) => handlers.set(channel, fn)) as never, { getWindow: () => ({}) as never, projects: projects as never }, new Set());
  expect(await handlers.get(IPC_CHANNELS.EXPORT_ARCHIVE)!("project" as never)).toMatchObject({ ok: true, message: expect.stringContaining("救援") });
  expect(exportArchiveToPath).toHaveBeenLastCalledWith("project", "rescue.zip", { allowDamaged: true, expectedDamage: damage });
  expect(await handlers.get(IPC_CHANNELS.IMPORT_ARCHIVE)!()).toMatchObject({ ok: true, message: expect.stringContaining("救援") });
  expect(importArchiveFromPath).toHaveBeenLastCalledWith("rescue.zip", { allowDamaged: true, expectedDamage: damage, confirm: expect.any(Function) });
});

it("does not retry export if the user cancels rescue", async () => {
  const handlers = new Map<string, (...args: never[]) => unknown>();
  const exportArchiveToPath = vi.fn().mockRejectedValue(new Error("[DAMAGED_CONFIRM][]"));
  dialogs.showSaveDialog.mockResolvedValue({ canceled: false, filePath: "rescue.zip" });
  dialogs.showMessageBox.mockResolvedValue({ response: 0 });
  registerArchiveIpc(((channel: string, fn: (...args: never[]) => unknown) => handlers.set(channel, fn)) as never,
    { getWindow: () => ({}) as never, projects: { openProject: () => ({ project: { name: "source" } }), exportArchiveToPath } as never }, new Set());
  expect(await handlers.get(IPC_CHANNELS.EXPORT_ARCHIVE)!("project" as never)).toMatchObject({ ok: false });
  expect(exportArchiveToPath).toHaveBeenCalledTimes(1);
});
