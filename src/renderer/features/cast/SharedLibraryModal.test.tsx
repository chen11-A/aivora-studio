// @vitest-environment happy-dom
import * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ProjectWorkspace } from "@shared/types/domain";
import { getDesktopClient } from "../../lib/desktop-client";
import { useStudioStore } from "../../store/useStudioStore";
import { SharedLibraryModal } from "./SharedLibraryModal";

const client = getDesktopClient();
const preview = {
  name: "新角色 2", kind: "character", description: "待导入的角色设定",
  hasImage: true, imageSha256: "digest", notice: "仅在确认后导入", canApply: true, blockedReason: null,
};
const approved = { ok: true, approvalId: "approval", preview, thumbnail: "data:image/png;base64,AA==", message: "previewed" };
let ws: ProjectWorkspace;
let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
const button = (id: string) => host.querySelector<HTMLButtonElement>('[data-testid="' + id + '"]')!;
const doubleClick = async (id: string) => act(async () => {
  const target = button(id);
  target.click();
  target.click();
});
beforeEach(async () => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  ws = await client.openDemoProject();
  useStudioStore.setState({ workspace: ws });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  vi.spyOn(client, "listSharedLibraryAssets").mockResolvedValue({ ok: true, items: [{
    id: "asset", name: "原角色", kind: "character", description: "设定", tags: [], mediaSha256: "digest",
    mediaRelPath: "asset.png", savedAt: "", sourceProjectName: "其他作品", voiceId: null,
  }] });
  vi.spyOn(client, "v33ListSharedImports").mockResolvedValue({ ok: true, items: [] });
  vi.spyOn(client, "previewSharedAssetImport").mockResolvedValue(approved);
  vi.spyOn(client, "v33ImportSharedAssetSafe").mockResolvedValue({ ok: true, workspace: ws, message: "imported" });
  await act(async () => root.render(<SharedLibraryModal open projectId={ws.project.id} onClose={() => {}} />));
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  useStudioStore.setState({ workspace: null });
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("reviews the requested name and image, imports exactly once with the approved name, and retains v33 undo", async () => {
  const projectId = ws.project.id;
  const input = host.querySelector("input")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "新角色");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await doubleClick("btn-import-shared-asset");
  expect(client.previewSharedAssetImport).toHaveBeenCalledExactlyOnceWith({ projectId, sharedAssetId: "asset", targetName: "新角色" });
  expect(client.v33ImportSharedAssetSafe).not.toHaveBeenCalled();
  expect(host.querySelector("img")?.getAttribute("src")).toBe(approved.thumbnail);
  expect(host.textContent).toContain("digest");
  expect(host.textContent).toContain(preview.name);
  vi.mocked(client.v33ListSharedImports).mockResolvedValueOnce({ ok: true, items: [{
    id: "journal", projectId, origin: "desktop", status: "applied", sharedAssetId: "asset", assetAction: "created",
    sourceSha256: "digest", destCreated: true, assetId: "created", message: null, destRelPath: "asset.png", createdAt: "", updatedAt: "",
  }] });
  await doubleClick("confirm-shared-import");
  expect(client.v33ImportSharedAssetSafe).toHaveBeenCalledExactlyOnceWith({
    projectId, sharedAssetId: "asset", targetName: preview.name, approvalId: "approval", conflictPolicy: "rename",
  });
  vi.spyOn(client, "v33UndoSharedImport").mockResolvedValue({ ok: true, workspace: ws, message: "undone" });
  await doubleClick("btn-undo-shared-import-journal");
  expect(client.v33UndoSharedImport).toHaveBeenCalledExactlyOnceWith({ projectId, importId: "journal" });
});

it("never applies a blocked preview", async () => {
  vi.mocked(client.previewSharedAssetImport).mockResolvedValueOnce({
    ...approved, preview: { ...preview, canApply: false, blockedReason: "图片已变化" },
  });
  await doubleClick("btn-import-shared-asset");
  expect(button("confirm-shared-import").disabled).toBe(true);
  expect(host.textContent).toContain("图片已变化");
  expect(client.v33ImportSharedAssetSafe).not.toHaveBeenCalled();
});

it.each(["preview", "import"])("drops a late %s result after switching workspaces", async stage => {
  const other = { ...ws, project: { ...ws.project, id: "other" } };
  const switchWorkspace = () => useStudioStore.setState({ workspace: other });
  if (stage === "preview") {
    vi.mocked(client.previewSharedAssetImport).mockImplementationOnce(async () => { switchWorkspace(); return approved; });
  } else {
    vi.mocked(client.v33ImportSharedAssetSafe).mockImplementationOnce(async () => {
      switchWorkspace();
      return { ok: true, workspace: ws, message: "obsolete" };
    });
  }
  await doubleClick("btn-import-shared-asset");
  if (stage === "import") await doubleClick("confirm-shared-import");
  expect(useStudioStore.getState().workspace).toBe(other);
  expect(host.querySelector('[data-testid="shared-import-preview"]')).toBeNull();
  expect(client.v33ListSharedImports).toHaveBeenCalledTimes(1);
});
