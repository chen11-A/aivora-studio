// @vitest-environment happy-dom
import { SceneSpatialWorldSchema } from "@shared/types/spatial-stage";
import * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { getDesktopClient } from "../../lib/desktop-client";
import { useStudioStore } from "../../store/useStudioStore";
import { SpatialWorldCloudPanel } from "./SpatialWorldCloudPanel";

it("shows the actual model and quote before submitting a spatial job", async () => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const client = getDesktopClient();
  const ws = await client.openDemoProject();
  const baseAsset = ws.assets.find((item) => item.kind === "scene") ?? ws.assets[0]!;
  const onGenerated = vi.fn();
  const candidate = { mediaPath: "assets/depth.png", sourcePath: "assets/old.png", sourceSha256: "123", modelId: "model", backdropMode: "depth_mesh", createdAt: "now" };
  const spatialWorld = SceneSpatialWorldSchema.parse({ worldAssetPath: "assets/live.glb", candidates: [candidate] });
  const asset = { ...baseAsset, spatialWorld, kind: "scene" as const, mediaPath: "assets/test.png" };
  const snapshot = await client.getModelCenter();
  const provider = { id: "fal-test", name: "fal", protocol: "fal-3d" as const, baseUrl: "https://queue.fal.run", models: ["mesh", "depth"], hasSecret: true, keyHint: null, enabled: true, lastTestOk: null, lastTestMessage: null, updatedAt: "now" };
  useStudioStore.setState({ workspace: ws, modelCenter: { ...snapshot, providers: [provider], routing: { ...snapshot.routing, spatial3d: { source: "provider", sourceId: provider.id, modelId: "mesh" } } } });
  const prepare = vi.spyOn(client, "prepareSceneSpatialWorld").mockResolvedValue({ ok: true, approvalId: "approval", providerLabel: "fal", modelId: "actual-depth", quotedCents: 3, sourceSha256: "0123456789abcdef", message: "确认" });
  const generate = vi.spyOn(client, "generateSceneSpatialWorld").mockResolvedValue({ ok: false, message: "mock" });
  const host = document.createElement("div"); document.body.append(host); const root = createRoot(host);
  try {
    await act(async () => root.render(<SpatialWorldCloudPanel projectId={ws.project.id} asset={asset} disabled={false} onBusyChange={() => {}} onGenerated={onGenerated} />));
    expect(onGenerated).not.toHaveBeenCalled();
    const load = [...host.querySelectorAll("button")].find((button) => button.textContent === "载入候选到草稿")!;
    await act(async () => load.click());
    expect(onGenerated).toHaveBeenCalledWith({ ...spatialWorld, worldAssetPath: candidate.mediaPath, backdropMode: candidate.backdropMode });
    expect(asset.spatialWorld.worldAssetPath).toBe("assets/live.glb");
    expect(prepare).not.toHaveBeenCalled();
    await act(async () => (host.querySelector('[data-testid="scene-world-cloud-depth-btn"]') as HTMLButtonElement).click());
    expect(prepare).toHaveBeenCalledOnce();
    expect(generate).not.toHaveBeenCalled();
    expect(host.querySelector('[data-testid="spatial-world-confirm"]')?.textContent).toContain("actual-depth");
    expect(host.textContent).toContain("$0.03");
    const confirm = [...host.querySelectorAll("button")].find((button) => button.textContent === "确认提交")!;
    await act(async () => confirm.click());
    expect(generate).toHaveBeenCalledWith({ projectId: ws.project.id, assetId: asset.id, mode: "depth", approvalId: "approval" });
  } finally { await act(async () => root.unmount()); host.remove(); vi.restoreAllMocks(); vi.unstubAllGlobals(); }
});
