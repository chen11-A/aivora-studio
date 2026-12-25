// @vitest-environment happy-dom
import * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { getDesktopClient } from "../../lib/desktop-client";
import { useStudioStore } from "../../store/useStudioStore";
import { SharedLibraryModal } from "./SharedLibraryModal";

it("previews a renamed text import before confirmation and visibly blocks image import", async () => {
  vi.stubGlobal("React", React); vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const client = getDesktopClient(), ws = await client.openDemoProject(), old = useStudioStore.getState();
  const common = { kind: "character" as const, description: "描述", voiceId: null, mediaSha256: null, sourceProjectName: "来源", tags: [], savedAt: "now" };
  vi.spyOn(client, "listSharedLibraryAssets").mockResolvedValue({ ok: true, items: [{ ...common, id: "image", name: "图片角色", mediaRelPath: "assets/a.png" }, { ...common, id: "text", name: "文字角色", mediaRelPath: null }] });
  const preview = vi.spyOn(client, "previewSharedAssetImport").mockResolvedValueOnce({ ok: true, approvalId: "image-draft", preview: { name: "图片角色", kind: "character", description: "描述", imageSha256: "sha", hasImage: true, canApply: false, blockedReason: "图片导入暂未开放", notice: "不覆盖" }, message: "预览" }).mockResolvedValueOnce({ ok: true, approvalId: "text-draft", preview: { name: "改名角色", kind: "character", description: "描述", imageSha256: null, hasImage: false, canApply: true, blockedReason: null, notice: "不覆盖" }, message: "预览" });
  const apply = vi.spyOn(client, "importSharedAssetToProject").mockResolvedValue({ ok: true, workspace: ws, changeId: "change", message: "已新建" });
  const host = document.createElement("div"); document.body.append(host); const root = createRoot(host);
  try {
    await act(async () => { useStudioStore.setState({ workspace: ws }); root.render(<SharedLibraryModal open projectId={ws.project.id} onClose={() => undefined} />); });
    await act(async () => (host.querySelector('[data-testid="btn-import-shared-image"]') as HTMLButtonElement).click());
    expect(host.textContent).toContain("图片导入暂未开放");
    expect([...host.querySelectorAll("button")].find((b) => b.textContent === "确认新建设定")!.disabled).toBe(true);
    expect(apply).not.toHaveBeenCalled();
    const name = host.querySelector<HTMLInputElement>('input[aria-label="目标名称 文字角色"]')!;
    await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(name, "改名角色"); name.dispatchEvent(new Event("input", { bubbles: true })); });
    await act(async () => (host.querySelector('[data-testid="btn-import-shared-text"]') as HTMLButtonElement).click());
    expect(preview).toHaveBeenLastCalledWith(expect.objectContaining({ targetName: "改名角色" })); expect(apply).not.toHaveBeenCalled();
    await act(async () => [...host.querySelectorAll("button")].find((b) => b.textContent === "确认新建设定")!.click());
    expect(apply).toHaveBeenCalledWith({ projectId: ws.project.id, sharedAssetId: "text", approvalId: "text-draft" });
    expect(host.textContent).toContain("撤销本次引用");
  } finally { await act(async () => { root.unmount(); useStudioStore.setState(old); }); host.remove(); vi.restoreAllMocks(); vi.unstubAllGlobals(); }
});
