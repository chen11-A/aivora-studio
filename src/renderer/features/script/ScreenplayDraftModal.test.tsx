// @vitest-environment happy-dom
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createBrowserPreviewApi } from "../../lib/browser-preview-api";
import { useStudioStore } from "../../store/useStudioStore";
import { ScreenplayDraftModal } from "./ScreenplayDraftModal";

let root: Root;
let host: HTMLDivElement;
const oldState = useStudioStore.getState();
const draftA = "第一场 · 渡口 · 夜\n渡口上亮起了最后一盏灯，船夫停下了手里的活，转过头看向来人。他悄悄把票根捏在手里。";
const draftB = draftA.replace("票根", "钥匙");
const apply = () => document.querySelector<HTMLButtonElement>('[data-testid="apply-screenplay-draft"]');
const preview = () => document.querySelector<HTMLTextAreaElement>('[data-testid="screenplay-preview"]');
const button = (label: string) => [...document.querySelectorAll("button")].find((b) => b.textContent?.includes(label))!;
const click = async (label: string) => { await act(async () => button(label).click()); };

function type(label: string, value: string) {
  const el = document.querySelector<HTMLTextAreaElement | HTMLInputElement>(`[aria-label="${label}"]`)!;
  act(() => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value")!.set!.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

beforeEach(async () => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const api = createBrowserPreviewApi();
  const workspace = await api.openDemoProject();
  const episode = workspace.episodes[0]!;
  window.aivora = { ...api, updateEpisode: vi.fn(api.updateEpisode), openExternalUrl: vi.fn().mockResolvedValue({ ok: true }) };
  vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
  useStudioStore.setState({ workspace, activeEpisodeId: episode.id, saveState: "saved" });
  await act(async () => root.render(<ScreenplayDraftModal episode={episode} projectId={workspace.project.id} style="清新" />));
  await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="open-screenplay-draft"]')!.click());
  await click("用 Google 网页写");
  type("粘贴网页剧本", draftA);
  await click("预览网页草稿");
  expect(apply()?.disabled).toBe(false);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  delete window.aivora;
  useStudioStore.setState(oldState, true);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("网页剧本只采用本轮有效预览", () => {
  it("换回复后立即失效，预览失败不恢复旧稿；保留旧编辑供复制，重新预览成功才可写入", async () => {
    type("剧本草稿", draftA + "他没有回头。");
    type("粘贴网页剧本", "无效");
    expect(apply()).toBeNull();
    expect(preview()?.readOnly).toBe(true);
    expect(preview()?.value).toContain("没有回头");
    await click("预览网页草稿");
    expect(document.body.textContent).toContain("没有得到完整剧本");
    expect(apply()).toBeNull();
    expect(window.aivora!.updateEpisode).not.toHaveBeenCalled();
    type("粘贴网页剧本", draftB);
    expect(apply()).toBeNull();
    await click("预览网页草稿");
    expect(preview()?.readOnly).toBe(false);
    await click("采用草稿并写入本集");
    expect(window.aivora!.updateEpisode).toHaveBeenCalledOnce();
    expect(window.aivora!.updateEpisode).toHaveBeenCalledWith(expect.objectContaining({ scriptText: expect.stringContaining(draftB) }));
  });

  it.each([["创意或改编要求", "换个视角"], ["目标片长，秒", "120"]])("修改 %s 后不再沿用旧回复", (label, value) => {
    type(label!, value!);
    expect(apply()).toBeNull();
    expect(document.querySelector('[aria-label="粘贴网页剧本"]')).toBeNull();
  });

  it("转用配置模型失败时不恢复上次网页草稿", async () => {
    await click("用已配置模型写草稿");
    expect(apply()).toBeNull();
    expect(preview()?.readOnly).toBe(true);
  });

  it("模型迟到而正文已改时，不展示为可采用草稿", async () => {
    let finish!: () => void;
    window.aivora!.proposeScreenplayDraft = () => new Promise((resolve) => {
      finish = () => resolve({ ok: true, message: "成功", scriptText: draftB });
    });
    await click("用已配置模型写草稿");
    expect(apply()).toBeNull();
    const ws = useStudioStore.getState().workspace!;
    useStudioStore.setState({ workspace: { ...ws, episodes: ws.episodes.map((ep) => ({ ...ep, scriptText: "已改稿" })) } });
    await act(async () => finish());
    expect(document.body.textContent).toContain("分集或正文已变化");
    expect(apply()).toBeNull();
    expect(preview()?.value).not.toContain("钥匙");
    expect(window.aivora!.updateEpisode).not.toHaveBeenCalled();
  });
});

it("改稿时逐场显示实际行动线，必拍段不足只提醒，不替过场加戏", () => {
  expect(document.body.textContent).toContain("1 场不足两段必拍");
  type("剧本草稿", draftA + "\n【必拍】末班船已经开走。\n【必拍】船夫收起票根，转向小路。");
  expect(document.body.textContent).toContain("末班船已经开走。 → 船夫收起票根");
  expect(document.body.textContent).not.toContain("不足两段必拍");
  expect(apply()?.disabled).toBe(false);
});
