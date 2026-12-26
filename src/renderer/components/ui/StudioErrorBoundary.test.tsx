// @vitest-environment happy-dom
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StudioErrorBoundary } from "./StudioErrorBoundary";

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => {
    root.unmount();
  });
  host.remove();
  vi.restoreAllMocks();
});

describe("StudioErrorBoundary", () => {
  it("renders Chinese recovery UI on child exception and recovers on retry", () => {
    let shouldThrow = true;
    function FlakyStage() {
      if (shouldThrow) throw new Error("模拟渲染异常：时间轴状态损坏");
      return <div data-testid="recovered-stage">正常内容</div>;
    }

    act(() => {
      root.render(
        <StudioErrorBoundary>
          <FlakyStage />
        </StudioErrorBoundary>,
      );
    });

    const fallback = host.querySelector('[data-testid="studio-error-boundary"]');
    expect(fallback).not.toBeNull();
    expect(fallback?.textContent).toContain("界面遇到意外异常");
    expect(fallback?.textContent).not.toContain("模拟渲染异常：时间轴状态损坏");
    const copy = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
    act(() => host.querySelector<HTMLButtonElement>('[data-testid="error-boundary-copy"]')!.click());
    expect(document.querySelector<HTMLSelectElement>('[data-testid="issue-category"]')?.value).toBe("界面异常或闪退");
    expect(document.body.textContent).not.toContain("模拟渲染异常");
    expect(copy).not.toHaveBeenCalled();
    act(() => document.querySelector<HTMLButtonElement>('[data-testid="issue-cancel"]')!.click());

    shouldThrow = false;
    const retryBtn = host.querySelector<HTMLButtonElement>('[data-testid="error-boundary-retry"]');
    expect(retryBtn).not.toBeNull();
    act(() => {
      retryBtn!.click();
    });

    expect(host.querySelector('[data-testid="studio-error-boundary"]')).toBeNull();
    expect(host.querySelector('[data-testid="recovered-stage"]')?.textContent).toBe("正常内容");
  });
});
