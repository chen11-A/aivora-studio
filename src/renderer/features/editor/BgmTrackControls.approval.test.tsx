// @vitest-environment happy-dom
import * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { AuxiliaryActionPreview } from "@shared/types/auxiliary-approval";
import type { ProviderConfigView } from "@shared/types/provider";
import { getDesktopClient } from "../../lib/desktop-client";
import { useStudioStore } from "../../store/useStudioStore";
import { BgmTrackControls } from "./BgmTrackControls";

const provider: ProviderConfigView = {
  id: "general", name: "通用连接", protocol: "gemini-official", purpose: "general",
  baseUrl: "https://music.test", models: ["gemini-omni-1.2-flash", "lyria-3.5"],
  catalogModels: ["gemini-omni-1.2-flash", "lyria-3.5"],
  enabled: true, hasSecret: true, keyHint: null, lastTestOk: null, lastTestMessage: null, updatedAt: "2026-01-01",
};
const video: ProviderConfigView = { ...provider, id: "video", name: "仅限视频", purpose: "video-only" };
const eligible = [video, { ...provider, id: "first", name: "旧通用连接", purpose: undefined }, provider];
const previous = useStudioStore.getState();
let cleanup: () => void;

async function mount(providers: ProviderConfigView[]) {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const client = getDesktopClient(); // In-memory browser preview, with both music calls stubbed below.
  const workspace = await client.openDemoProject();
  const center = { ...await client.getModelCenter(), providers };
  const projectId = workspace.project.id;
  const preview: AuxiliaryActionPreview = {
    kind: "music", approvalId: "one-use", provider: provider.name, modelId: "lyria-3.5",
    endpoint: "https://music.test/v1beta/interactions", media: "仅上传配乐需求", content: "测试描述",
    quotedCents: 12, costNote: "实际费用未知", expiresAt: Date.now() + 60_000,
  };
  const prepare = vi.spyOn(client, "prepareAuxiliaryAction").mockResolvedValue({ ok: true, preview });
  const send = vi.spyOn(client, "generateProjectBgm").mockResolvedValue({ ok: true, projectId, workspace, message: "仅测试" });
  const apply = vi.fn(), toast = vi.fn();
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  cleanup = () => { act(() => root.unmount()); host.remove(); };
  act(() => {
    useStudioStore.setState({ workspace, modelCenter: center, applyIncomingWorkspace: apply, showToast: toast });
    root.render(<BgmTrackControls projectId={projectId} projectName="私人作品" episodeId="ep" stylePreset="style"
      episodeTitle="本集标题" shotCount={1} activeShotIndex={0} bgmCues={[]} selectedCueId={null}
      onSelectCue={vi.fn()} bgmAsset={null} musicAssets={[]} bgmCandidates={[]} bgmVolumeDb={-18}
      onImportBgm={vi.fn()} onClearBgm={vi.fn()} onVolumeChange={vi.fn()} />);
  });
  const button = (name: string) => [...host.querySelectorAll("button")].find((item) => item.textContent === name)!;
  const click = async (name: string) => act(async () => { button(name).click(); });
  const select = () => host.querySelector<HTMLSelectElement>('[aria-label="配乐连接与模型"]')!;
  const choose = (index: number) => act(() => {
    select().selectedIndex = index;
    select().dispatchEvent(new Event("change", { bubbles: true }));
  });
  const edit = (text: string) => act(() => {
    const field = host.querySelector<HTMLTextAreaElement>('[aria-label="配乐描述"]')!;
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, text);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  return { host, projectId, center, preview, prepare, send, apply, toast, button, click, select, choose, edit };
}

afterEach(() => {
  cleanup?.();
  useStudioStore.setState(previous, true);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("keeps import and the built-in library without exposing restricted or unavailable connections", async () => {
  const ui = await mount([video, { ...provider, enabled: false }, { ...provider, hasSecret: false },
    { ...provider, catalogModels: [] }, { ...provider, models: ["not-lyria"] }, { ...provider, protocol: "openai-chat" }]);
  expect(ui.button("AI 配乐")).toBeUndefined();
  expect(ui.button("内置配乐")).toBeDefined();
  expect(ui.button("导入")).toBeDefined();
  expect(ui.prepare).not.toHaveBeenCalled();
  expect(ui.send).not.toHaveBeenCalled();
});

it("requires an explicit choice, previews only the typed prompt, and sends one approved request", async () => {
  const ui = await mount(eligible);
  await ui.click("AI 配乐");
  expect(ui.select().value).toBe("");
  expect([...ui.select().options].map((option) => option.textContent)).toEqual([
    "选择配乐连接与模型", "旧通用连接 · lyria-3.5", "通用连接 · lyria-3.5",
  ]);
  ui.edit(" 测试描述 ");
  expect(ui.button("核对发送内容与费用").disabled).toBe(true);
  ui.choose(2);
  expect(ui.prepare).not.toHaveBeenCalled();
  await ui.click("核对发送内容与费用");
  const input = { projectId: ui.projectId, providerId: "general", modelId: "lyria-3.5", prompt: "测试描述" };
  expect(ui.prepare).toHaveBeenCalledWith({ kind: "music", ...input });
  expect(ui.host.textContent).toContain(ui.preview.endpoint);
  expect(ui.host.textContent).toContain("$0.12");
  expect(ui.host.querySelector("pre")?.textContent).toBe("测试描述");
  expect(ui.send).not.toHaveBeenCalled();
  const confirm = ui.button("确认发送");
  await act(async () => { confirm.click(); confirm.click(); });
  expect(ui.send).toHaveBeenCalledOnce();
  expect(ui.send).toHaveBeenCalledWith({ ...input, approvalId: "one-use" });
  expect(ui.apply).toHaveBeenCalledOnce();
  expect(ui.button("确认发送")).toBeUndefined();
});

it("drops approval on cancellation, prompt edits, model changes and connection revocation", async () => {
  const ui = await mount(eligible);
  await ui.click("AI 配乐");
  ui.choose(2);
  ui.edit("测试描述");
  await ui.click("核对发送内容与费用");
  await ui.click("取消");
  expect(ui.button("确认发送")).toBeUndefined();
  await ui.click("核对发送内容与费用");
  ui.edit("改动描述");
  expect(ui.button("确认发送")).toBeUndefined();
  ui.edit("测试描述");
  await ui.click("核对发送内容与费用");
  ui.choose(1);
  expect(ui.button("确认发送")).toBeUndefined();
  ui.choose(2);
  await ui.click("核对发送内容与费用");
  const changed = { ...provider, baseUrl: "https://changed.test" };
  act(() => useStudioStore.setState({ modelCenter: { ...ui.center, providers: [video, eligible[1]!, changed] } }));
  expect(ui.button("确认发送")).toBeUndefined();
  expect(ui.select().value).toBe("");
  act(() => useStudioStore.setState({ modelCenter: { ...ui.center, providers: [video] } }));
  expect(ui.button("确认发送")).toBeUndefined();
  expect(ui.button("AI 配乐")).toBeUndefined();
  expect(ui.send).not.toHaveBeenCalled();
});

it("does not merge a late candidate into another project", async () => {
  const ui = await mount(eligible);
  await ui.click("AI 配乐");
  ui.choose(2);
  ui.edit("测试描述");
  await ui.click("核对发送内容与费用");
  const workspace = useStudioStore.getState().workspace!;
  ui.send.mockImplementationOnce(async () => {
    useStudioStore.setState({ workspace: { ...workspace, project: { ...workspace.project, id: "new-project" } } });
    return { ok: true, projectId: ui.projectId, workspace, message: "旧作品" };
  });
  await ui.click("确认发送");
  expect(ui.send).toHaveBeenCalledOnce();
  expect(ui.apply).not.toHaveBeenCalled();
  expect(ui.toast).not.toHaveBeenCalled();
});

it("refuses an unavailable, mismatched or expired preview", async () => {
  const ui = await mount(eligible);
  await ui.click("AI 配乐");
  ui.choose(2);
  ui.edit("测试描述");
  ui.prepare.mockResolvedValueOnce({ ok: false, message: "连接未启用" })
    .mockResolvedValueOnce({ ok: true, preview: { ...ui.preview, provider: "旧通用连接" } })
    .mockResolvedValueOnce({ ok: true, preview: { ...ui.preview, expiresAt: 0 } });
  await ui.click("核对发送内容与费用");
  expect(ui.toast).toHaveBeenCalledWith("连接未启用");
  expect(ui.button("确认发送")).toBeUndefined();
  await ui.click("核对发送内容与费用");
  expect(ui.button("确认发送")).toBeUndefined();
  await ui.click("核对发送内容与费用");
  await ui.click("确认发送");
  expect(ui.toast).toHaveBeenCalledWith(expect.stringContaining("已过期"));
  expect(ui.send).not.toHaveBeenCalled();
});
