// @vitest-environment happy-dom
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ProviderConfigView, SaveProviderConfigInput } from "@shared/types/provider";
import { ProviderEditorForm } from "./ProviderEditorForm";

const old: ProviderConfigView = {
  id: "first", name: "A", protocol: "kling-video", baseUrl: "https://a.invalid",
  models: ["kling-1"], enabled: true, hasSecret: true, keyHint: null,
  lastTestOk: true, lastTestMessage: "旧地址测试通过", updatedAt: "2026-01-01",
};
const next: ProviderConfigView = {
  ...old, id: "second", name: "B", protocol: "hunyuan-3d", baseUrl: "https://b.invalid",
  models: ["hunyuan-3d-pro"], lastTestOk: null, lastTestMessage: null,
};
const save = vi.fn<(input: SaveProviderConfigInput) => Promise<void>>();
const cancel = vi.fn();
let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  save.mockReset().mockResolvedValue(undefined);
  cancel.mockReset();
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

function edit(provider: ProviderConfigView | null) {
  act(() => root.render(<ProviderEditorForm editingProvider={provider} onSave={save} onCancelEdit={cancel} />));
}
function field(id: string) {
  return host.querySelector<HTMLInputElement>(`[data-testid="${id}"]`)!;
}
function type(id: string, value: string) {
  act(() => {
    const input = field(id);
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
function protocol(name: string) {
  act(() => {
    const select = field("provider-protocol-select");
    select.value = name;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
}
function submit() {
  act(() => field("provider-save-btn").click());
}
function keys(primary: string, secondary: string) {
  type("provider-key-input", primary);
  type("provider-secondary-key-input", secondary);
}
function deferSave() {
  let resolve!: () => void;
  let reject!: (err: Error) => void;
  save.mockImplementationOnce(() => new Promise<void>((ok, fail) => { resolve = ok; reject = fail; }));
  return {
    finish: () => act(async () => { resolve(); }),
    fail: () => act(async () => { reject(new Error("来自旧地址的失败")); }),
  };
}

it("keeps each draft secret bound to its own URL across three rapid protocol changes", async () => {
  edit(old);
  const first = deferSave();
  keys("A-main", "A-secondary");
  submit();
  protocol("hunyuan-3d");
  expect(field("provider-url-input").value).toBe("https://ai3d.tencentcloudapi.com");
  expect(field("provider-key-input").value).toBe("");
  expect(field("provider-secondary-key-input").value).toBe("");
  expect(field("provider-secondary-key-input").placeholder).not.toContain("留空保留");
  const second = deferSave();
  keys("B-main", "B-secondary");
  submit();
  protocol("comfy-worker");
  expect(field("provider-key-input").value).toBe("");
  expect(field("provider-secondary-key-input")).toBeNull();
  type("comfy-connect-code-input", "https://c.invalid Token: synthetic-c");
  expect(field("provider-url-input").value).toBe("https://c.invalid");
  await second.fail();
  await first.finish();
  expect(field("provider-save-error")).toBeNull();
  expect(cancel).not.toHaveBeenCalled();
  expect(field("provider-key-input").value).toBe("synthetic-c");
  await act(async () => { field("provider-save-btn").click(); });
  expect(save.mock.calls.map(([request]) => [request.protocol, request.baseUrl, request.apiKey, request.secondaryKey])).toEqual([
    ["kling-video", old.baseUrl, "A-main", "A-secondary"],
    ["hunyuan-3d", "https://ai3d.tencentcloudapi.com", "B-main", "B-secondary"],
    ["comfy-worker", "https://c.invalid", "synthetic-c", undefined],
  ]);
  expect(cancel).toHaveBeenCalledOnce();
});

it("discards stale save completions when editing another connection or a newer draft at the same URL", async () => {
  edit(old);
  const first = deferSave();
  keys("temporary", "secondary");
  submit();
  edit(next);
  keys("current", "current-other");
  await first.finish();
  expect(cancel).not.toHaveBeenCalled();
  expect(field("provider-key-input").value).toBe("current");
  const second = deferSave();
  submit();
  type("provider-key-input", "edited-again");
  await second.fail();
  expect(field("provider-save-error")).toBeNull();
  expect(field("provider-key-input").value).toBe("edited-again");
});

it("ignores a test-status refresh while editing but clears both secrets on a real address change", () => {
  edit(old);
  keys("first", "second");
  type("provider-url-input", "https://edited.invalid");
  expect(field("provider-key-input").value).toBe("");
  expect(field("provider-secondary-key-input").value).toBe("");
  expect(field("provider-secondary-key-input").placeholder).not.toContain("留空保留");
  keys("draft", "draft-other");
  edit({ ...old, updatedAt: "2026-02-02", lastTestOk: false, lastTestMessage: "旧地址失败" });
  expect(field("provider-url-input").value).toBe("https://edited.invalid");
  expect(field("provider-key-input").value).toBe("draft");
  edit({ ...old, baseUrl: "https://replacement.invalid" });
  expect(field("provider-url-input").value).toBe("https://replacement.invalid");
  expect(field("provider-key-input").value).toBe("");
  expect(field("provider-secondary-key-input").value).toBe("");
});

it("masks the worker connection code and never reuses an older token after an invalid paste", () => {
  edit(null);
  protocol("comfy-worker");
  expect(field("comfy-connect-code-input").type).toBe("password");
  type("comfy-connect-code-input", "https://worker.invalid Token: synthetic-worker");
  expect(field("provider-key-input").value).toBe("synthetic-worker");
  type("comfy-connect-code-input", "invalid-code");
  expect(field("provider-key-input").value).toBe("");
  expect(field("provider-save-btn").disabled).toBe(true);
  type("provider-url-input", "https://other.invalid");
  expect(field("comfy-connect-code-input").value).toBe("");
});

it("submits a draft once and hides a previous failure when the recipient changes", async () => {
  edit(null);
  const pending = deferSave();
  type("provider-key-input", "synthetic");
  submit();
  submit();
  expect(save).toHaveBeenCalledOnce();
  await pending.fail();
  expect(field("provider-save-error")).toBeTruthy();
  protocol("kling-video");
  expect(field("provider-save-error")).toBeNull();
  expect(field("provider-key-input").value).toBe("");
});
