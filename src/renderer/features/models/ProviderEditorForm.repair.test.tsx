// @vitest-environment happy-dom
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  GEMINI_OFFICIAL_BASE_URL,
  GEMINI_OMNI_VIDEO_MODEL,
  type ProviderConfigView,
  type SaveProviderConfigInput,
} from "@shared/types/provider";
import { ProviderEditorForm } from "./ProviderEditorForm";

const blocked: ProviderConfigView = {
  id: "hidden", protocol: "openai-chat", name: "旧连接", baseUrl: "about:blank",
  models: ["fixture"], enabled: false, hasSecret: false, keyHint: null, lastTestOk: null,
  lastTestMessage: "旧接口地址已隐藏，请重新填写安全地址和密钥。", updatedAt: "2026-01-01",
};
const fixed = "https://first.invalid";
const save = vi.fn<(input: SaveProviderConfigInput) => Promise<void>>();
const cancel = vi.fn();
let host: HTMLDivElement;
let root: Root;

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
function edit(provider: ProviderConfigView | null = blocked) {
  act(() => root.render(<ProviderEditorForm editingProvider={provider} onSave={save} onCancelEdit={cancel} />));
}
function field(id: string) {
  return host.querySelector<HTMLInputElement>('[data-testid="provider-' + id + '"]')!;
}
function type(id: string, value: string) {
  act(() => {
    const input = field(id);
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
function clickEnable() {
  act(() => field("enable-on-save").click());
}
async function submit() {
  await act(async () => field("save-btn").click());
}

it("keeps a repaired provider off until explicitly enabled, including a subsequent edit with its own saved key", async () => {
  edit();
  type("url-input", fixed);
  type("key-input", "synthetic-A");
  expect(field("enable-on-save").checked).toBe(false);
  await submit();
  expect(save).toHaveBeenCalledWith(expect.objectContaining({ enabled: false, baseUrl: fixed, apiKey: "synthetic-A" }));
  edit({ ...blocked, baseUrl: fixed, hasSecret: true });
  expect(field("enable-on-save").checked).toBe(false);
  clickEnable();
  expect(save).toHaveBeenCalledOnce();
  await submit();
  expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ enabled: true, baseUrl: fixed, apiKey: undefined }));
});

it("requires a safe replacement URL, new secrets and explicit consent for a blocked two-key service", async () => {
  edit({ ...blocked, protocol: "kling-video" });
  expect(field("enable-on-save").disabled).toBe(true);
  type("url-input", "https://first.invalid?a=1");
  type("key-input", "discarded");
  type("secondary-key-input", "discarded-other");
  expect(field("enable-on-save").disabled).toBe(true);
  await submit();
  expect(save).not.toHaveBeenCalled();
  type("url-input", fixed);
  type("key-input", "synthetic-A");
  expect(field("enable-on-save").disabled).toBe(true);
  type("secondary-key-input", "synthetic-B");
  clickEnable();
  await submit();
  expect(save).toHaveBeenCalledWith(expect.objectContaining({
    enabled: true, baseUrl: fixed, apiKey: "synthetic-A", secondaryKey: "synthetic-B",
  }));
});

it("never carries the opt-in or draft key across address, protocol, worker code or selected provider", async () => {
  edit();
  type("url-input", fixed);
  type("key-input", "synthetic-A");
  clickEnable();
  expect(field("enable-on-save").checked).toBe(true);
  type("url-input", "https://second.invalid");
  expect(field("key-input").value).toBe("");
  type("key-input", "synthetic-B");
  expect(field("enable-on-save").checked).toBe(false);
  clickEnable();
  act(() => {
    const protocol = field("protocol-select");
    protocol.value = "comfy-worker";
    protocol.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(field("key-input").value).toBe("");
  expect(field("enable-on-save").checked).toBe(false);
  type("key-input", "synthetic-C");
  clickEnable();
  act(() => {
    const code = host.querySelector<HTMLInputElement>('[data-testid="comfy-connect-code-input"]')!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(code, "https://third.invalid Token: synthetic-D");
    code.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(field("enable-on-save").checked).toBe(false);
  expect(field("key-input").value).toBe("synthetic-D");
  clickEnable();
  edit({ ...blocked, id: "next", baseUrl: "https://fourth.invalid", hasSecret: true });
  expect(field("enable-on-save").checked).toBe(false);
  expect(field("key-input").value).toBe("");
  await submit();
  expect(save).toHaveBeenCalledOnce();
  expect(save).toHaveBeenCalledWith(expect.objectContaining({ id: "next", enabled: false, apiKey: undefined }));
});

it("repairs an unsafe scoped Omni preset only to the official endpoint and never widens its purpose", async () => {
  edit({ ...blocked, protocol: "gemini-official", purpose: "video-only", models: [GEMINI_OMNI_VIDEO_MODEL] });
  expect(field("url-input").readOnly).toBe(true);
  type("key-input", "unsafe-draft");
  act(() => field("restore-omni").click());
  expect(field("url-input").value).toBe(GEMINI_OFFICIAL_BASE_URL);
  expect(field("protocol-select").disabled).toBe(true);
  expect(field("models-input").readOnly).toBe(true);
  expect(field("key-input").value).toBe("");
  expect(field("enable-on-save").checked).toBe(false);
  type("key-input", "synthetic-A");
  clickEnable();
  await submit();
  expect(save).toHaveBeenCalledWith(expect.objectContaining({
    enabled: true, baseUrl: GEMINI_OFFICIAL_BASE_URL, purpose: "video-only",
    models: [GEMINI_OMNI_VIDEO_MODEL], apiKey: "synthetic-A",
  }));
});

it("does not require a key for an existing local worker and keeps ordinary new connections unchanged", async () => {
  edit({ ...blocked, protocol: "cosyvoice-worker", baseUrl: "http://127.0.0.1:9880" });
  clickEnable();
  await submit();
  expect(save).toHaveBeenCalledWith(expect.objectContaining({ enabled: true, apiKey: undefined }));
  edit(null);
  expect(field("enable-on-save")).toBeNull();
  type("key-input", "synthetic-A");
  await submit();
  expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ enabled: true, apiKey: "synthetic-A" }));
});

it.each(["success", "failure"])("ignores late %s when a draft changes destination", async (outcome) => {
  let finish!: () => void;
  save.mockImplementationOnce(() => new Promise<void>((resolve, reject) => {
    finish = () => outcome === "success" ? resolve() : reject(new Error("obsolete destination"));
  }));
  edit();
  type("url-input", fixed);
  type("key-input", "synthetic-A");
  await submit();
  expect(save).toHaveBeenCalledOnce();
  type("url-input", "https://second.invalid");
  expect(field("key-input").value).toBe("");
  type("key-input", "synthetic-B");
  await act(async () => finish());
  expect(cancel).not.toHaveBeenCalled();
  expect(host.textContent).not.toContain("obsolete destination");
  expect(field("key-input").value).toBe("synthetic-B");
  await submit();
  expect(save).toHaveBeenLastCalledWith(expect.objectContaining({
    baseUrl: "https://second.invalid", apiKey: "synthetic-B", enabled: false,
  }));
});
