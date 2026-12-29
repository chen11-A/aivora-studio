// @vitest-environment happy-dom
import * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { getDesktopClient } from "../../lib/desktop-client";
import { useStudioStore } from "../../store/useStudioStore";
import { DirectorAssistantPanel } from "./DirectorAssistantPanel";

it("binds the selected note and resets still consent on account, shot and version changes", async () => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const client = getDesktopClient();
  const original = useStudioStore.getState();
  const ws = await client.openDemoProject();
  const models = await client.getModelCenter();
  const shots = ["one", "two"].map(id => ({ ...ws.shots[0]!, id, selectedImageTakeId: id }));
  const takes = shots.map(s => ({ ...ws.takes[0]!, id: s.id, shotId: s.id, kind: "image" as const,
    mediaPath: "image.png", mediaSha256: "a".repeat(64), rejected: false }));
  const workspace = { ...ws, shots, takes };
  vi.spyOn(client, "directorListShotAssistantAttemptsV33").mockResolvedValue([]);
  vi.spyOn(client, "directorListShotAssistantTurnsV33").mockResolvedValue([]);
  const ask = vi.spyOn(client, "directorAskShotAssistantV33").mockResolvedValue({ ok: true, message: "ok" });
  const account = (accountLabel: string) => useStudioStore.setState({ workspace, modelCenter: { ...models,
    routing: { ...models.routing, script: { source: "oauth", sourceId: "chatgpt-web", modelId: "gpt" } },
    oauthAccounts: [{ providerId: "chatgpt-web", displayName: "GPT", status: "connected", accountLabel, models: ["gpt"],
      note: null, updatedAt: null, catalog: { fetchedAt: new Date().toISOString(), names: { gpt: "GPT" },
        listedCount: 1, imageInputs: { gpt: "declared" } } }] } });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const byId = (id: string) => host.querySelector<HTMLInputElement>('[data-testid="' + id + '"]')!;
  const frame = () => byId("checkbox-assistant-attach-still");
  const choose = async (id: string, value: string) => act(async () => {
    const element = byId(id);
    element.value = value;
    element.dispatchEvent(new Event("change", { bubbles: true }));
  });
  const render = () => root.render(<DirectorAssistantPanel workspace={{ ...workspace }} episodeShots={shots}
    notes={[{ id: "note", note: "调整光线", sourceTimeSec: 0, episodeTimeSec: 2.5,
      annotations: [{ id: "pin", kind: "pin", x: .25, y: .6, label: "门口" }] },
    { id: "other", note: "另一条", annotations: [{ id: "private", kind: "pin", x: .3, y: .1, label: "未选位置" }] }]} />);
  try {
    await act(async () => { account("A"); render(); });
    await act(async () => byId("toggle-director-assistant").click());
    expect(host.querySelector('img[alt="待授权首帧预览"]')).toBeTruthy();
    await act(async () => frame().click());
    expect(frame().checked).toBe(true);
    await act(async () => account("B"));
    expect(frame().checked).toBe(false);
    await act(async () => frame().click());
    await choose("assistant-shot-select", "two");
    expect(frame().checked).toBe(false);
    await act(async () => frame().click());
    await act(async () => { takes[1]!.mediaSha256 = "b".repeat(64); render(); });
    expect(frame().checked).toBe(false);
    expect(host.querySelector("pre")?.textContent).not.toContain("frameAnnotations");
    await act(async () => frame().click());
    await choose("assistant-feedback", "note");
    expect(frame().checked).toBe(false);
    expect(byId("assistant-annotations").textContent).toContain("门口 · 点位(25%, 60%)");
    const preview = host.querySelector("pre")!.textContent!;
    expect(JSON.parse(preview).feedbackTimecode).toEqual({ episodeTimeSec: 2.5, sourceTimeSec: 0 });
    expect(preview).not.toContain("未选位置");
    await choose("assistant-feedback", "");
    expect(host.querySelector("pre")?.textContent).not.toContain("frameAnnotations");
    await choose("assistant-feedback", "note");
    await act(async () => byId("btn-send-assistant-question").click());
    expect(ask).toHaveBeenCalledWith(expect.objectContaining({ shotId: "two", feedbackId: "note", feedback: "调整光线" }));
    expect(ask.mock.calls[0]![0]).not.toHaveProperty("attachStillFrame");
    expect(ask.mock.calls[0]![0].approvedContext).toBe(preview);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    useStudioStore.setState(original);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});
