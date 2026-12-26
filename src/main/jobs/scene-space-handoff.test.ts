import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { formatFlowPromptForShot } from "../../shared/performance-sheet";
import { OAuthManager } from "../auth/auth-manager";
import { GlobalConfigStore } from "../storage/global-store";
import { ProjectStore } from "../storage/project-store";
import { GenerationJobQueue } from "./job-queue";

const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0, 0xff, 0xd9]);
const hash = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

it("同场两机位共用同一固定地标与首帧参考图，换场后不发送前一场的空间或图", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "aivora-space-"));
  const projects = new ProjectStore(path.join(root, "作品"));
  const config = new GlobalConfigStore(path.join(root, "配置"), {
    isAvailable: () => true,
    encryptToBase64: (s) => Buffer.from(s).toString("base64"),
    decryptFromBase64: (s) => Buffer.from(s, "base64").toString(),
  });
  try {
    const ws = projects.createProject({ name: "洞口两机位", aspectRatio: "16:9" });
    const projectId = ws.project.id;
    const a = ws.shots[0]!;
    const b = projects.createShot({ projectId, episodeId: a.episodeId, sceneId: a.sceneId });
    const insideSceneId = "cave-interior";
    const outer = projects.createAsset({ projectId, kind: "scene", name: "悬崖洞口" });
    const inner = projects.createAsset({ projectId, kind: "scene", name: "地下石室" });
    const outerDesc = "南侧入口，木栈桥通向山下，北墙挂铜铃；可从栈桥正拍、从铜铃旁反拍";
    const outerLight = "北墙木窗进冷光";
    const innerDesc = "湿石台正对圆形井口";
    const innerLight = "井口正上方照下暖光";
    for (const [asset, desc, light, bytes, ext] of [
      [outer, outerDesc, outerLight, png, "png"],
      [inner, innerDesc, innerLight, jpeg, "jpg"],
    ] as const) {
      const sourceFilePath = path.join(root, asset.name + "." + ext);
      writeFileSync(sourceFilePath, bytes);
      projects.importAssetImageFromPath({ projectId, assetId: asset.id, sourceFilePath });
      projects.updateAsset({ projectId, assetId: asset.id, description: desc, lightingNotes: light, lockedRef: true });
    }
    // A different image in the same card's candidate strip is not another camera reference.
    const withCandidate = projects.importAssetImageFromPath({
      projectId, assetId: outer.id, sourceFilePath: path.join(root, inner.name + ".jpg"),
    });
    expect(withCandidate.candidatePaths[0]).toBe(projects.openProject(projectId).assets.find((a) => a.id === inner.id)?.mediaPath);
    expect(withCandidate.candidatePaths[0]).not.toBe(withCandidate.mediaPath);
    expect(withCandidate.mediaSha256).toBe(hash(png));
    projects.withProjectDb(projectId, (db) => {
      db.run("UPDATE scenes SET location_asset_id = ? WHERE id = ?", outer.id, a.sceneId);
      db.run("INSERT INTO scenes (id, episode_id, order_index, title, location_asset_id) VALUES (?, ?, ?, ?, ?)",
        insideSceneId, a.episodeId, 1, inner.name, inner.id);
    });
    const c = projects.createShot({ projectId, episodeId: a.episodeId, sceneId: insideSceneId });
    const angles = ["从栈桥向北看，人物在门边停步", "从铜铃旁向南反拍，人物朝栈桥回头", "从圆井边俯拍，人物踩上湿石台"];
    [a, b, c].forEach((shot, i) => projects.updateShot({ projectId, shotId: shot.id, visualPrompt: angles[i]! }));
    const provider = config.saveProvider({
      name: "离线测试生图", protocol: "openai-image", baseUrl: "https://image.test/v1",
      models: ["gpt-image-1"], apiKey: "fake-key", enabled: true,
    });
    const catalog = config.getProviderCredentials(provider.id, "catalog");
    expect(catalog).toBeTruthy();
    expect(config.saveProviderModelsIfUnchanged(catalog!, provider.models)).toBe(true);
    config.updateRouting({ script: null, image: { source: "provider", sourceId: provider.id, modelId: "gpt-image-1" }, video: null, tts: null });
    const requests: Array<{ url: string; prompt: string; refs: string[] }> = [];
    const fakeFetch: typeof fetch = async (url, init) => {
      const form = init?.body;
      if (!(form instanceof FormData)) throw new Error("该场景必须走带参考图的图生图");
      const images = [...form.values()].filter((x) => typeof x !== "string");
      requests.push({ url: String(url), prompt: String(form.get("prompt")), refs: await Promise.all(images.map(async (img) => hash(new Uint8Array(await img.arrayBuffer())))) });
      return new Response(JSON.stringify({ data: [{ b64_json: png.toString("base64") }] }), { status: 200 });
    };
    const queue = new GenerationJobQueue(projects, config, new OAuthManager(config, async () => undefined), fakeFetch, 1, 1);
    const reopened = projects.openProject(projectId);
    for (const [i, s] of [a, b, c].entries()) {
      const shot = reopened.shots.find((x) => x.id === s.id)!;
      const inside = s.id === c.id;
      const plan = queue.preparePlan({ projectId, shotId: shot.id, kind: "image" });
      expect(plan.lockedInput.referenceItems?.map((r) => [r.role, r.assetId])).toEqual([["scene", inside ? inner.id : outer.id]]);
      expect((await queue.confirmAndRun(plan)).ok).toBe(true);
      expect(requests[i]?.url).toContain("/images/edits");
      expect(requests[i]?.refs).toEqual([hash(inside ? jpeg : png)]);
      const flow = formatFlowPromptForShot({ workspace: reopened, shot, mode: "auto" });
      for (const prompt of [requests[i]!.prompt, flow.prompt]) {
        expect(prompt).toContain(inside ? innerDesc : outerDesc);
        expect(prompt).toContain(inside ? innerLight : outerLight);
        expect(prompt).toContain(angles[i]);
        expect(prompt).not.toContain(inside ? outerDesc : innerDesc);
        expect(prompt).not.toContain(inside ? outerLight : innerLight);
      }
    }
  } finally {
    projects.closeAll();
    config.close();
    rmSync(root, { recursive: true, force: true });
  }
});
