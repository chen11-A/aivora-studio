// @vitest-environment happy-dom
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AboutButton } from "./AboutButton";
import { aboutBuild, previewReport } from "./issue-report";

const version = "3.3.0-rc.1";
const stamp = { version, commit: "acbd".repeat(10), channel: "internal-rc", platform: "win32", arch: "x64" };
const sensitive = "C:\\private\\story.mp4?token=confidential";

describe("版本与报告边界", () => {
  it("识别构建身份，不将开发版、缺失的源码版本或不一致的运行时标为冻结版", () => {
    expect(aboutBuild(version, stamp)).toEqual({ version, commit: stamp.commit, target: "Windows x64", channel: "内测候选版" });
    expect(aboutBuild(version).channel).toContain("非冻结");
    expect(aboutBuild(version, { ...stamp, channel: "development" }).channel).toContain("非冻结");
    expect(aboutBuild(version, { ...stamp, commit: sensitive }).commit).toBe("");
    expect(aboutBuild(version, { ...stamp, commit: "" }).channel).toContain("非冻结");
    expect(aboutBuild("3.0.0", stamp).channel).toContain("版本不一致");
  });

  it("拒绝非白名单、跨阶段和超长步骤，忽略草稿中的其他属性", () => {
    const draft = { stage: "剪辑", category: "字幕异常", steps: ["播放预览"], log: sensitive, taskId: sensitive };
    expect(previewReport(sensitive, draft)).not.toContain(sensitive);
    expect(previewReport(version, { ...draft, stage: sensitive })).toBe("");
    expect(previewReport(version, { ...draft, category: sensitive })).toBe("");
    for (const steps of [[], [sensitive], ["保存连接"], Array<string>(7).fill("播放预览")]) {
      expect(previewReport(version, { ...draft, steps })).toBe("");
    }
  });
});

describe("本机匿名报告", () => {
  let root: Root;
  let host: HTMLDivElement;
  const button = (id: string) => document.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`)!;
  const click = (id: string) => act(() => button(id).click());
  function select(id: string, value: string) {
    const field = document.querySelector<HTMLSelectElement>(`[data-testid="${id}"]`)!;
    act(() => {
      field.value = value;
      field.dispatchEvent(new Event("change", { bubbles: true }));
    });
  }
  function fill() {
    select("issue-stage", "剪辑");
    select("issue-category", "字幕异常");
    select("issue-step-0", "编辑字幕");
    click("issue-add");
    select("issue-step-1", "播放预览");
  }

  beforeEach(() => {
    vi.stubGlobal("React", React);
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("__AIVORA_RELEASE__", stamp);
    vi.stubGlobal("fetch", vi.fn());
    vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    act(() => root.render(<AboutButton appVersion={version} />));
    click("open-about");
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("只在明确确认后复制与屏上完全相同的五项", async () => {
    expect(button("about-commit").textContent).toBe(stamp.commit);
    expect(button("issue-preview-button").disabled).toBe(true);
    expect(button("issue-copy")).toBeNull();
    fill();
    click("issue-preview-button");
    const text = button("issue-preview").textContent!;
    expect(JSON.parse(text)).toEqual({
      版本: version, 阶段: "剪辑", 匿名任务代号: expect.stringMatching(/^R-[0-9A-F]{8}$/),
      错误类别: "字幕异常", 复现步骤: ["编辑字幕", "播放预览"],
    });
    expect(navigator.clipboard.writeText).not.toHaveBeenCalled();
    await act(async () => button("issue-copy").click());
    expect(navigator.clipboard.writeText).toHaveBeenCalledExactlyOnceWith(text);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("换阶段清空原步骤，关闭清空草稿与预览，未写剪贴板", () => {
    fill();
    click("issue-preview-button");
    click("issue-edit");
    select("issue-stage", "交付");
    expect(button("issue-preview-button").disabled).toBe(true);
    select("issue-step-0", "导出成片");
    click("issue-preview-button");
    expect(button("issue-preview").textContent).not.toContain("编辑字幕");
    click("issue-cancel");
    click("open-about");
    expect(button("issue-preview")).toBeNull();
    expect(button("issue-preview-button").disabled).toBe(true);
    expect(navigator.clipboard.writeText).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("复制失败只提示手动复制，保留预览且不显示系统异常", async () => {
    vi.mocked(navigator.clipboard.writeText).mockRejectedValue(new Error(sensitive));
    fill();
    click("issue-preview-button");
    await act(async () => button("issue-copy").click());
    expect(button("issue-preview")).not.toBeNull();
    expect(document.body.textContent).toContain("手动复制");
    expect(document.body.textContent).not.toContain(sensitive);
    expect(fetch).not.toHaveBeenCalled();
  });
});
