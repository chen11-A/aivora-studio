// @vitest-environment happy-dom
import * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { getDesktopClient } from "../../lib/desktop-client";
import { useStudioStore } from "../../store/useStudioStore";
import { DirectorAssistantPanel } from "./DirectorAssistantPanel";

it("requires a visible repair grid, explicit consent and an unchanged account; never falls back to text", async () => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const client = getDesktopClient();
  const original = useStudioStore.getState();
  const ws = await client.openDemoProject();
  const models = await client.getModelCenter();
  const shot = ws.shots[0]!;
  const take = { ...ws.takes[0]!, id: "video5", shotId: shot.id, kind: "video" as const, versionNumber: 5,
    mediaPath: "assets/clip.mp4", mediaSha256: "a".repeat(64), rejected: false };
  const workspace = { ...ws, shots: [shot], takes: [take] };
  vi.spyOn(client, "directorListShotAssistantAttemptsV33").mockResolvedValue([]);
  vi.spyOn(client, "directorListShotAssistantTurnsV33").mockResolvedValue([]);
  const ask = vi.spyOn(client, "directorAskShotAssistantV33").mockResolvedValue({ ok: false, message: "需要重新确认" });
  const prepare = vi.spyOn(client, "directorPrepareRepairSheetV33").mockResolvedValue({
    ok: true, previewId: "preview", imageUrl: "data:image/jpeg;base64,/9j/2Q==",
    evidence: { versionNumber: 5, takeId: take.id, mediaSha256: take.mediaSha256, sheetSha256: "b".repeat(64),
      timesSec: [0, 1, 2, 3.958], columns: 4 },
  });
  const account = (accountLabel: string) => useStudioStore.setState({ workspace, modelCenter: { ...models,
    routing: { ...models.routing, script: { source: "oauth", sourceId: "chatgpt-web", modelId: "gpt" } },
    oauthAccounts: [{ providerId: "chatgpt-web", displayName: "GPT", status: "connected", accountLabel, models: ["gpt"],
      note: null, updatedAt: null, catalog: { fetchedAt: new Date().toISOString(), names: { gpt: "GPT" },
        listedCount: 1, imageInputs: { gpt: "declared" } } }] } });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const id = (name: string) => host.querySelector<HTMLInputElement>('[data-testid="' + name + '"]')!;
  const check = () => id("checkbox-assistant-attach-sheet");
  const send = () => id("btn-send-assistant-question");
  const preview = () => act(async () => id("btn-prepare-repair-sheet").click());
  const confirm = async () => {
    await preview();
    // happy-dom may dispatch load for a data URI immediately. Exercise both
    // outcomes explicitly instead of depending on the initial event order.
    const image = id("repair-sheet-preview");
    await act(async () => { image.dispatchEvent(new Event("error")); });
    expect(check().disabled).toBe(true);
    expect(send().disabled).toBe(true);
    Object.defineProperties(image, { naturalWidth: { value: 1100 }, naturalHeight: { value: 1552 } });
    await act(async () => { image.dispatchEvent(new Event("load")); });
    expect(check().disabled).toBe(false);
    expect(check().checked).toBe(false);
    await act(async () => check().click());
    expect(send().disabled).toBe(false);
  };
  try {
    await act(async () => { account("A"); root.render(<DirectorAssistantPanel workspace={workspace}
      episodeShots={[shot]} candidateTakeId={take.id} initialQuestion="请看动作" notes={[]} />); });
    expect(prepare).not.toHaveBeenCalled();
    expect(id("checkbox-assistant-attach-still")).toBeNull();
    await confirm();
    await act(async () => account("B"));
    expect(id("repair-sheet-preview")).toBeNull();
    expect(send().disabled).toBe(true);
    expect(ask).not.toHaveBeenCalled();
    await confirm();
    await act(async () => send().click());
    expect(ask).toHaveBeenCalledTimes(1);
    expect(ask.mock.calls[0]![0]).toMatchObject({ candidateTakeId: take.id,
      attachRepairSheet: { previewId: "preview", approved: true, takeId: take.id, versionNumber: 5,
        mediaSha256: take.mediaSha256, sheetSha256: "b".repeat(64) } });
    expect(JSON.stringify(ask.mock.calls[0])).not.toMatch(/data:image|attachStillFrame/);
    expect(send().disabled).toBe(true);
    expect(check()).toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    useStudioStore.setState(original);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});
