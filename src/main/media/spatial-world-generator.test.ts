import { defaultProviderRateLimiter } from "../jobs/provider-rate-limiter";
import { SceneSpatialWorldSchema } from "../../shared/types/spatial-stage";
import { createHash, createHmac } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { deflateSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { equivFocalMmToFovDeg, fovDegToEquivFocalMm, syncStaticEndKeyframes } from "../../shared/spatial-lens";
import { autoInferShotBlocking } from "../../shared/spatial-auto-blocking";
import {
  resolveHunyuanEndpoint,
  signTc3Request,
  splitHunyuanCredentials,
} from "../providers/hunyuan3d-adapter";
import { runSpatial3dGeneration, sniffSpatialPayload, testSpatial3dConnectivity } from "../providers/spatial3d-adapter";
import { AmbiguousRemoteError } from "../providers/video-task-runtime";
import { GlobalConfigStore } from "../storage/global-store";
import { bakeShotSpatialStageToAssets, SPATIAL_PREVIEW_TAKE_LABEL } from "./spatial-stage-baker";
import { ProjectStore } from "../storage/project-store";
import { generateSceneSpatialWorld, resolveSpatialWorldRoute } from "./spatial-world-generator";

import { consumeSpatialWorldApproval, prepareSpatialWorldApproval } from "./spatial-world-approval";

const PNG_1x1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);
function makeSolidPngDataUrl(width: number, height: number): string {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (buf: Buffer) => {
    let c = 0xffffffff;
    for (const b of buf) c = crcTable[(c ^ b) & 0xff]! ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const c = Buffer.alloc(4);
    c.writeUInt32BE(crc(body));
    return Buffer.concat([len, body, c]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const raw = Buffer.alloc((1 + width * 3) * height, 90);
  for (let y = 0; y < height; y += 1) raw[y * (1 + width * 3)] = 0;
  const png = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
  return `data:image/png;base64,${png.toString("base64")}`;
}
const GLB = Buffer.concat([Buffer.from("glTF", "latin1"), Buffer.alloc(28, 2)]);

const roots: string[] = [];
const closers: Array<() => void> = [];
afterEach(() => {
  while (closers.length) {
    try {
      closers.pop()!();
    } catch {
      // ignore
    }
  }
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});

type Call = { url: string; method: string; body?: unknown; headers?: Record<string, string> };

function mockFetch(routes: Array<(c: Call) => Response | null | Promise<Response | null>>) {
  const calls: Call[] = [];
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    const call: Call = {
      url: String(input),
      method: (init?.method ?? "GET").toUpperCase(),
      body: init?.body,
      headers: init?.headers as Record<string, string> | undefined,
    };
    calls.push(call);
    for (const r of routes) {
      const res = await r(call);
      if (res) return res;
    }
    throw new Error(`unexpected fetch ${call.method} ${call.url}`);
  }) as typeof fetch;
  return { fetcher, calls };
}

const json = (obj: unknown, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json" } });

function baseInput(over: Partial<Parameters<typeof runSpatial3dGeneration>[0]> = {}) {
  return {
    protocol: "fal-3d" as const,
    baseUrl: "https://queue.fal.run",
    apiKey: "fal-key",
    secondaryKey: null,
    modelId: "fal-ai/trellis-2",
    imageBytes: PNG_1x1,
    imageMime: "image/png",
    pollIntervalMs: 1,
    maxPollRounds: 5,
    ...over,
  };
}

function falRoutes(result: Record<string, unknown>, download: Buffer) {
  let polls = 0;
  return [
    (c: Call) =>
      c.method === "POST" && c.url.startsWith("https://queue.fal.run/fal-ai/")
        ? json({
            request_id: "req-1",
            status_url: "https://queue.fal.run/fal-ai/x/requests/req-1/status",
            response_url: "https://queue.fal.run/fal-ai/x/requests/req-1",
          })
        : null,
    (c: Call) =>
      c.url.endsWith("/status") ? json({ status: ++polls >= 2 ? "COMPLETED" : "IN_PROGRESS" }) : null,
    (c: Call) => (c.url.endsWith("/requests/req-1") ? json(result) : null),
    (c: Call) => (c.url.startsWith("https://cdn.fal.media/") ? new Response(new Uint8Array(download)) : null),
  ];
}

describe("方案 2：云端单图 → 3D 空间适配器", () => {
  it("fal.ai：一次提交 → 只读轮询 → 下载并魔数校验 GLB", async () => {
    const { fetcher, calls } = mockFetch(falRoutes({ model_glb: { url: "https://cdn.fal.media/a.glb" } }, GLB));
    const res = await runSpatial3dGeneration(baseInput(), fetcher);
    expect(res.kind).toBe("glb");
    expect(res.remoteTaskId).toBe("req-1");
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(1);
    const submitBody = JSON.parse(String(calls[0]!.body)) as { image_url: string };
    expect(submitBody.image_url.startsWith("data:image/png;base64,")).toBe(true);
    expect(calls[0]!.headers?.Authorization).toBe("Key fal-key");
  });

  it("fal.ai 深度模型返回深度 PNG；下载内容魔数不符时拒绝入库", async () => {
    const ok = mockFetch(falRoutes({ image: { url: "https://cdn.fal.media/d.png" } }, PNG_1x1));
    const depth = await runSpatial3dGeneration(
      baseInput({ modelId: "fal-ai/image-preprocessors/depth-anything/v2" }),
      ok.fetcher,
    );
    expect(depth.kind).toBe("depth_image");
    expect(depth.ext).toBe("png");

    const bad = mockFetch(falRoutes({ model_glb: { url: "https://cdn.fal.media/a.glb" } }, Buffer.from("<html>not a model</html>")));
    await expect(runSpatial3dGeneration(baseInput(), bad.fetcher)).rejects.toThrow(/校验未通过/);
    expect(sniffSpatialPayload(Buffer.from("ply\nformat binary_little_endian 1.0\n"))).toBe("ply");
  });

  it("fal.ai 返回外域轮询地址时拒绝携带密钥轮询；提交网络异常/5xx 视为状态未知且不重发", async () => {
    const foreign = mockFetch([
      (c) =>
        c.method === "POST"
          ? json({ request_id: "r", status_url: "https://evil.example/s", response_url: "https://evil.example/r" })
          : null,
    ]);
    await expect(runSpatial3dGeneration(baseInput(), foreign.fetcher)).rejects.toBeInstanceOf(AmbiguousRemoteError);
    expect(foreign.calls.some((c) => c.url.includes("evil.example"))).toBe(false);

    let posts = 0;
    const netErr = (async () => {
      posts += 1;
      throw new TypeError("fetch failed");
    }) as unknown as typeof fetch;
    await expect(runSpatial3dGeneration(baseInput(), netErr)).rejects.toBeInstanceOf(AmbiguousRemoteError);
    expect(posts).toBe(1);

    const s5xx = mockFetch([(c) => (c.method === "POST" ? new Response("bad gateway", { status: 502 }) : null)]);
    await expect(runSpatial3dGeneration(baseInput(), s5xx.fetcher)).rejects.toBeInstanceOf(AmbiguousRemoteError);
    expect(s5xx.calls).toHaveLength(1);
  });

  it("Tripo3D v3：上传 → 计费提交一次 → 轮询 success → 下载 GLB", async () => {
    let polls = 0;
    const { fetcher, calls } = mockFetch([
      (c) => (c.url.endsWith("/v3/files") ? json({ code: 0, data: { file_token: "tok-1" } }) : null),
      (c) => (c.url.endsWith("/generation/image-to-model") ? json({ code: 0, data: { task_id: "t-9" } }) : null),
      (c) =>
        c.url.endsWith("/tasks/t-9")
          ? json({ code: 0, data: { status: ++polls >= 2 ? "success" : "running", output: { model_url: "https://tripo-data.example/m.glb" } } })
          : null,
      (c) => (c.url === "https://tripo-data.example/m.glb" ? new Response(new Uint8Array(GLB)) : null),
    ]);
    const res = await runSpatial3dGeneration(
      baseInput({ protocol: "tripo-3d", baseUrl: "https://openapi.tripo3d.ai/v3", apiKey: "tsk", modelId: "v3.1-20260211" }),
      fetcher,
    );
    expect(res.kind).toBe("glb");
    expect(res.remoteTaskId).toBe("t-9");
    const submits = calls.filter((c) => c.url.endsWith("/generation/image-to-model"));
    expect(submits).toHaveLength(1);
    expect(JSON.parse(String(submits[0]!.body))).toMatchObject({ input: "tok-1", model: "v3.1-20260211" });
  });

  it("混元 3D：TC3-HMAC-SHA256 签名可复算、国际站端点、凭据拆分", () => {
    const ep = resolveHunyuanEndpoint("https://ai3d.tencentcloudapi.com");
    expect(ep).toMatchObject({ service: "ai3d", version: "2025-05-13", region: "ap-guangzhou" });
    expect(resolveHunyuanEndpoint("https://hunyuan.intl.tencentcloudapi.com")).toMatchObject({
      service: "hunyuan",
      version: "2023-09-01",
      region: "ap-singapore",
    });
    expect(splitHunyuanCredentials("AKID1:SK1", null)).toEqual({ secretId: "AKID1", secretKey: "SK1" });
    expect(() => splitHunyuanCredentials("AKID1", null)).toThrow(/SecretKey/);

    const payload = JSON.stringify({ JobId: "1" });
    const ts = 1_800_000_000;
    const h = signTc3Request({ endpoint: ep, action: "QueryHunyuanTo3DProJob", payload, secretId: "AKID", secretKey: "SK", timestampSec: ts });
    // 独立复算签名
    const date = new Date(ts * 1000).toISOString().slice(0, 10);
    const sha = (s: string) => createHash("sha256").update(s).digest("hex");
    const canon = ["POST", "/", "", `content-type:application/json; charset=utf-8\nhost:${ep.host}\nx-tc-action:queryhunyuanto3dprojob\n`, "content-type;host;x-tc-action", sha(payload)].join("\n");
    const sts = ["TC3-HMAC-SHA256", String(ts), `${date}/ai3d/tc3_request`, sha(canon)].join("\n");
    const k = (key: Buffer | string, d: string) => createHmac("sha256", key).update(d).digest();
    const sig = createHmac("sha256", k(k(k("TC3SK", date), "ai3d"), "tc3_request")).update(sts).digest("hex");
    expect(h.Authorization).toBe(`TC3-HMAC-SHA256 Credential=AKID/${date}/ai3d/tc3_request, SignedHeaders=content-type;host;x-tc-action, Signature=${sig}`);
    expect(h["X-TC-Version"]).toBe("2025-05-13");
  });

  it("混元 3D 提交返回 5xx 视为状态未知；连通性测试只做只读探测", async () => {
    const s5xx = mockFetch([() => new Response("oops", { status: 503 })]);
    await expect(
      runSpatial3dGeneration(
        baseInput({ protocol: "hunyuan-3d", baseUrl: "https://ai3d.tencentcloudapi.com", apiKey: "AKID", secondaryKey: "SK" }),
        s5xx.fetcher,
      ),
    ).rejects.toBeInstanceOf(AmbiguousRemoteError);

    const probe = mockFetch([(c) => (c.url.endsWith("/user/balance") ? json({ code: 0, data: { balance: 10 } }) : null)]);
    const r = await testSpatial3dConnectivity(
      { providerId: "p", protocol: "tripo-3d", baseUrl: "https://openapi.tripo3d.ai/v3", apiKey: "tsk", secondaryKey: null },
      probe.fetcher,
    );
    expect(r.ok).toBe(true);
    expect(probe.calls.every((c) => c.method === "GET")).toBe(true);
  });
});

describe("方案 2：场景资产一键生成 3D 空间", () => {
  function setup() {
    const root = mkdtempSync(path.join(tmpdir(), "aivora-spatial-gen-"));
    roots.push(root);
    const projects = new ProjectStore(path.join(root, "作品"));
    const config = new GlobalConfigStore(path.join(root, "配置"), {
      isAvailable: () => true,
      encryptToBase64: (s) => Buffer.from(s).toString("base64"),
      decryptFromBase64: (s) => Buffer.from(s, "base64").toString(),
    });
    closers.push(() => projects.closeAll(), () => config.close());
    const ws = projects.createProject({ name: "断桥 3D", aspectRatio: "16:9" });
    const projectId = ws.project.id;
    const scene = projects.createAsset({ projectId, kind: "scene", name: "断桥" });
    const src = path.join(root, "bridge.png");
    writeFileSync(src, PNG_1x1);
    projects.importAssetImageFromPath({ projectId, assetId: scene.id, sourceFilePath: src });
    return { root, projects, config, projectId, sceneId: scene.id };
  }

  it.each(["expiry","scene","source","credential"])("queued spatial %s invalidation releases the hold without sending", async change => {
    const { projects, config, projectId, sceneId } = setup();
    const options = { name: "fal", protocol: "fal-3d" as const, baseUrl: "https://queue.fal.run", apiKey: "fake-only", models: ["fal-ai/trellis-2", "fal-ai/image-preprocessors/depth-anything/v2"], enabled: true };
    const p = config.saveProvider(options);
    expect(config.saveProviderModelsIfUnchanged(config.getProviderCredentials(p.id, "catalog")!, p.models)).toBe(true);
    config.updateRouting({ ...config.getSnapshot().routing, spatial3d: { source: "provider", sourceId: p.id, modelId: "fal-ai/trellis-2" } });
    const input = { projectId, assetId: sceneId, mode: "depth" as const };
    const plan = prepareSpatialWorldApproval(projects, config, input);
    const approval = consumeSpatialWorldApproval(projects, config, { ...input, approvalId: plan.approvalId });
    const key = "fal-3d:" + p.id;
    const slots = await Promise.all(Array.from({ length: 4 }, () => defaultProviderRateLimiter.acquire(key, 4)));
    const ledger = () => projects.withProjectDb(projectId, db => db.get("SELECT status, dispatched_to_network, reserved_cents FROM budget_ledger WHERE kind = 'spatial3d'"));
    let sent = 0;
    const pending = generateSceneSpatialWorld({ projects, globalConfig: config, input, approval, fetcher: async () => { sent++; throw Error("offline"); } });
    try {
      expect(ledger()).toMatchObject({status: "reserved", dispatched_to_network: 0});
      if (change === "scene") projects.updateAsset({ projectId, assetId: sceneId, spatialWorld: SceneSpatialWorldSchema.parse({ terrainPreset: "flat" }) });
      if (change === "source") {
        const ws = projects.openProject(projectId);
        writeFileSync(path.join(ws.dirPath, ws.assets.find(a => a.id === sceneId)!.mediaPath!), PNG_1x1.subarray(0, 17));
      }
      if (change === "credential") config.saveProvider({ ...options, id: p.id, apiKey: "replaced-only" });
      if (change === "expiry") vi.spyOn(Date, "now").mockReturnValue(approval.expiresAt + 1);
    } finally {
      slots.forEach(release => release());
    }
    try {
      const result = await pending;
      expect(result.ok).toBe(false);
      expect(result.message).toContain("重新确认");
      expect(sent).toBe(0);
      expect(ledger()).toMatchObject({ status: "released", reserved_cents: 0, dispatched_to_network: 0 });
      expect(defaultProviderRateLimiter.activeCount(key)).toBe(0);
    } finally { vi.restoreAllMocks(); }
  });


  it("protects both candidate files during cleanup, stale draft saves and explicit adoption", () => {
    const { projects, projectId, sceneId } = setup();
    const dir = projects.openProject(projectId).dirPath;
    const candidate = { mediaPath: "assets/depth map.png", sourcePath: "assets/old photo.png", sourceSha256: "abc", modelId: "depth", backdropMode: "depth_mesh" as const, createdAt: "now" };
    const draft = SceneSpatialWorldSchema.parse({ worldAssetPath: "assets/old.glb" });
    const input = { projectId, assetId: sceneId };
    for (const rel of [candidate.mediaPath, candidate.sourcePath, "assets/unreferenced.png"]) writeFileSync(path.join(dir, rel), PNG_1x1);
    expect(() => projects.updateAsset({ ...input, spatialWorld: { ...draft, candidates: [{ ...candidate, sourcePath: "../bad" }] } })).toThrow(/assets/);
    projects.updateAsset({ ...input, spatialWorld: { ...draft, candidates: [candidate] } });
    projects.updateAsset({ ...input, spatialWorld: draft });
    const world = () => projects.openProject(projectId).assets.find((a) => a.id === sceneId)?.spatialWorld;
    expect(world()?.candidates).toEqual([candidate]);
    expect(world()?.worldAssetPath).toBe("assets/old.glb");
    const paths = projects.cleanUnreferencedAssets(projectId, undefined, true).candidates.map((item) => item.relPath);
    expect(paths).toContain("assets/unreferenced.png");
    expect(paths).not.toContain(candidate.mediaPath);
    expect(paths).not.toContain(candidate.sourcePath);
    projects.updateAsset({ ...input, spatialWorld: { ...draft, worldAssetPath: candidate.mediaPath, backdropMode: candidate.backdropMode } });
    expect(world()?.worldAssetPath).toBe(candidate.mediaPath);
    expect(world()?.candidates).toEqual([candidate]);
  });

  it("rejects expired and cross-mode spatial approvals before submission", () => {
    const { projects, config, projectId, sceneId } = setup();
    const p = config.saveProvider({ name: "fal", protocol: "fal-3d", baseUrl: "https://queue.fal.run", apiKey: "key", models: ["fal-ai/trellis-2", "fal-ai/image-preprocessors/depth-anything/v2"], enabled: true });
    expect(config.saveProviderModelsIfUnchanged(config.getProviderCredentials(p.id, "catalog")!, p.models)).toBe(true);
    config.updateRouting({ ...config.getSnapshot().routing, spatial3d: { source: "provider", sourceId: p.id, modelId: "fal-ai/trellis-2" } });
    const input = { projectId, assetId: sceneId, mode: "depth" as const };
    const first = prepareSpatialWorldApproval(projects, config, input);
    expect(first.ok).toBe(true);
    expect(() => consumeSpatialWorldApproval(projects, config, { ...input, mode: "mesh", approvalId: first.approvalId })).toThrow(/变化/);
    expect(() => consumeSpatialWorldApproval(projects, config, { ...input, approvalId: first.approvalId })).toThrow(/过期/);
    const second = prepareSpatialWorldApproval(projects, config, input);
    expect(second.ok).toBe(true);
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now + 300_001);
    try {
      expect(() => consumeSpatialWorldApproval(projects, config, { ...input, approvalId: second.approvalId })).toThrow(/过期/);
    } finally { clock.mockRestore(); }
  });

  it("confirms the actual depth model and keeps results from a changed source as a visible candidate", async () => {
    const { root, projects, config, projectId, sceneId } = setup();
    const p = config.saveProvider({ name: "fal", protocol: "fal-3d", baseUrl: "https://queue.fal.run", apiKey: "key", models: ["fal-ai/trellis-2", "fal-ai/image-preprocessors/depth-anything/v2"], enabled: true });
    expect(config.saveProviderModelsIfUnchanged(config.getProviderCredentials(p.id, "catalog")!, p.models)).toBe(true);
    config.updateRouting({ ...config.getSnapshot().routing, spatial3d: { source: "provider", sourceId: p.id, modelId: "fal-ai/trellis-2" } });
    const input = { projectId, assetId: sceneId, mode: "depth" as const };
    const plan = prepareSpatialWorldApproval(projects, config, input);
    expect(plan.ok).toBe(true);
    expect(plan.modelId).toContain("depth-anything");
    expect(plan.quotedCents).toBeGreaterThan(0);
    const changed = path.join(root, "changed.png");
    writeFileSync(changed, Buffer.from(makeSolidPngDataUrl(2, 2).split(",")[1]!, "base64"));
    const selectedPath = projects.openProject(projectId).assets.find((asset) => asset.id === sceneId)!.mediaPath!;
    writeFileSync(path.join(projects.openProject(projectId).dirPath, selectedPath), readFileSync(changed));
    expect(() => consumeSpatialWorldApproval(projects, config, { ...input, approvalId: plan.approvalId })).toThrow(/变化/);
    const changedPlan = prepareSpatialWorldApproval(projects, config, input);
    projects.importAssetImageFromPath({ projectId, assetId: sceneId, sourceFilePath: changed });
    expect(() => consumeSpatialWorldApproval(projects, config, { ...input, approvalId: changedPlan.approvalId })).toThrow(/变化/);

    const next = prepareSpatialWorldApproval(projects, config, input);
    const approval = consumeSpatialWorldApproval(projects, config, { ...input, approvalId: next.approvalId });
    expect(() => consumeSpatialWorldApproval(projects, config, { ...input, approvalId: next.approvalId })).toThrow();
    const routes = mockFetch(falRoutes({ image: { url: "https://cdn.fal.media/d.png" } }, PNG_1x1));
    let start!: () => void, release!: () => void;
    const started = new Promise<void>((resolve) => { start = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const fetcher: typeof fetch = async (url, init) => { if (init?.method === "POST") { start(); await gate; } return routes.fetcher(url, init); };
    const pending = generateSceneSpatialWorld({ projects, globalConfig: config, input, approval, fetcher, pollIntervalMs: 1 });
    await started;
    const replacement = path.join(root, "replacement.png");
    writeFileSync(replacement, PNG_1x1);
    projects.importAssetImageFromPath({ projectId, assetId: sceneId, sourceFilePath: replacement });
    release();
    const result = await pending;
    expect(result.ok).toBe(true);
    expect(result.candidateOnly).toBe(true);
    const world = projects.openProject(projectId).assets.find((asset) => asset.id === sceneId)?.spatialWorld;
    expect(world?.worldAssetPath).toBeNull();
    expect(world?.candidates).toHaveLength(1);
    expect(world?.candidates?.[0]?.sourceSha256).toBe(next.sourceSha256);
  });

  it("未绑定路由时给出指引；绑定 fal 后 depth 模式自动挑选深度模型并写回 depth_mesh", async () => {
    const { projects, config, projectId, sceneId } = setup();
    const none = await generateSceneSpatialWorld({ projects, globalConfig: config, input: { projectId, assetId: sceneId, mode: "depth" } });
    expect(none.ok).toBe(false);
    expect(none.message).toMatch(/3D 空间/);

    const p = config.saveProvider({
      name: "fal 3D",
      protocol: "fal-3d",
      baseUrl: "https://queue.fal.run",
      apiKey: "fal-key",
      models: ["fal-ai/trellis-2", "fal-ai/image-preprocessors/depth-anything/v2"],
      enabled: true,
    });
    const routing = config.getSnapshot().routing;
    expect(config.saveProviderModelsIfUnchanged(config.getProviderCredentials(p.id, "catalog")!, p.models)).toBe(true);
    config.updateRouting({ ...routing, spatial3d: { source: "provider", sourceId: p.id, modelId: "fal-ai/trellis-2" } });
    // 未提供 spatial3d 字段的旧版路由更新不得清空 3D 路由
    const legacy = { ...config.getSnapshot().routing };
    delete legacy.spatial3d;
    config.updateRouting(legacy);
    expect(config.getSnapshot().routing.spatial3d?.sourceId).toBe(p.id);

    const route = resolveSpatialWorldRoute(config, "depth");
    expect(route.ok && route.route.modelId).toBe("fal-ai/image-preprocessors/depth-anything/v2");

    const { fetcher, calls } = mockFetch(falRoutes({ image: { url: "https://cdn.fal.media/d.png" } }, PNG_1x1));
    const res = await generateSceneSpatialWorld({
      projects,
      globalConfig: config,
      fetcher,
      pollIntervalMs: 1,
      input: { projectId, assetId: sceneId, mode: "depth" },
    });
    expect(res.ok).toBe(true);
    expect(res.backdropMode).toBe("depth_mesh");
    expect(calls[0]!.url).toBe("https://queue.fal.run/fal-ai/image-preprocessors/depth-anything/v2");
    const asset = projects.openProject(projectId).assets.find((a) => a.id === sceneId)!;
    expect(asset.spatialWorld?.backdropMode).toBe("depth_mesh");
    expect(asset.spatialWorld?.worldAssetPath).toMatch(/^assets\/spatialworld_/);
    const ws = projects.openProject(projectId);
    expect(readFileSync(path.join(ws.dirPath, asset.spatialWorld!.worldAssetPath!)).subarray(0, 4)).toEqual(PNG_1x1.subarray(0, 4));
  });

  it("同一场景并发点击只提交一次；状态未知时返回 ambiguous 并不重试", async () => {
    const { projects, config, projectId, sceneId } = setup();
    const p = config.saveProvider({ name: "Tripo", protocol: "tripo-3d", baseUrl: "https://openapi.tripo3d.ai/v3", apiKey: "tsk", models: ["v3.1-20260211"], enabled: true });
    expect(config.saveProviderModelsIfUnchanged(config.getProviderCredentials(p.id, "catalog")!, p.models)).toBe(true);
    config.updateRouting({ ...config.getSnapshot().routing, spatial3d: { source: "provider", sourceId: p.id, modelId: "v3.1-20260211" } });
    let submits = 0;
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    const { fetcher } = mockFetch([
      (c) => (c.url.endsWith("/files") ? json({ code: 0, data: { file_token: "tok" } }) : null),
      async (c) => {
        if (!c.url.endsWith("/image-to-model")) return null;
        submits += 1;
        await gate;
        throw new TypeError("socket hang up");
      },
    ]);
    const first = generateSceneSpatialWorld({ projects, globalConfig: config, fetcher, input: { projectId, assetId: sceneId, mode: "mesh" } });
    await new Promise((r) => setTimeout(r, 20));
    const second = await generateSceneSpatialWorld({ projects, globalConfig: config, fetcher, input: { projectId, assetId: sceneId, mode: "mesh" } });
    expect(second.ok).toBe(false);
    expect(second.message).toMatch(/进行中/);
    release();
    const r1 = await first;
    expect(r1.ok).toBe(false);
    expect(r1.ambiguous).toBe(true);
    expect(submits).toBe(1);
    expect(projects.openProject(projectId).assets.find((a) => a.id === sceneId)?.spatialWorld?.worldAssetPath ?? null).toBeNull();
  });

  it("Tripo 只能生成 3D 主体，真深度模式给出明确提示", () => {
    const { config } = setup();
    const p = config.saveProvider({ name: "Tripo", protocol: "tripo-3d", baseUrl: "https://openapi.tripo3d.ai/v3", apiKey: "tsk", models: ["v3.1-20260211"], enabled: true });
    expect(config.saveProviderModelsIfUnchanged(config.getProviderCredentials(p.id, "catalog")!, p.models)).toBe(true);
    config.updateRouting({ ...config.getSnapshot().routing, spatial3d: { source: "provider", sourceId: p.id, modelId: "v3.1-20260211" } });
    const r = resolveSpatialWorldRoute(config, "depth");
    expect(r.ok).toBe(false);
    expect(!r.ok && r.message).toMatch(/fal\.ai/);
  });
});

describe("审计 P1：镜头焦距换算与静态收镜同步", () => {
  it("FOV ↔ 等效焦距互逆，50mm 约等于 16:9 竖直 FOV 22.9°", () => {
    for (const mm of [24, 35, 50, 85]) {
      expect(fovDegToEquivFocalMm(equivFocalMmToFovDeg(mm, "16:9"), "16:9")).toBeCloseTo(mm, 0);
    }
    expect(equivFocalMmToFovDeg(50, "16:9")).toBeGreaterThan(21);
    expect(equivFocalMmToFovDeg(50, "16:9")).toBeLessThan(25);
    expect(equivFocalMmToFovDeg(50, "9:16")).toBeGreaterThan(equivFocalMmToFovDeg(50, "16:9"));
  });

  it("起镜与收镜原本相同时，编辑起镜会带动收镜；已设计运镜则不动", () => {
    const ws = new ProjectStore(mkdtempSync(path.join(tmpdir(), "aivora-lens-")));
    closers.push(() => ws.closeAll());
    const w = ws.createProject({ name: "lens", aspectRatio: "16:9" });
    roots.push(w.dirPath);
    const base = autoInferShotBlocking({ workspace: w, shot: w.shots[0]!, prevShot: null });
    const prev = { ...base, cameraEnd: base.cameraStart };
    const moved = { ...prev, cameraStart: { ...prev.cameraStart, position: [1, 1.6, 6] as [number, number, number] } };
    expect(syncStaticEndKeyframes(prev, moved).cameraEnd.position).toEqual([1, 1.6, 6]);
    const dolly = { ...base, cameraEnd: { ...base.cameraStart, position: [0, 1.6, 2] as [number, number, number] } };
    const moved2 = { ...dolly, cameraStart: { ...dolly.cameraStart, position: [1, 1.6, 6] as [number, number, number] } };
    expect(syncStaticEndKeyframes(dolly, moved2).cameraEnd.position).toEqual([0, 1.6, 2]);
  });
});

describe("审计 P0-1 / P0-2：烘焙绑定规则", () => {
  const frame = makeSolidPngDataUrl(64, 36);
  it("灰盒通道忽略首/尾帧绑定且不改生成模式；合成通道首帧以 3D 预演标签入库", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "aivora-bake-rule-"));
    roots.push(root);
    const store = new ProjectStore(root);
    closers.push(() => store.closeAll());
    const ws = store.createProject({ name: "绑定规则", aspectRatio: "16:9" });
    const projectId = ws.project.id;
    const shot = ws.shots[0]!;
    const blocking = autoInferShotBlocking({ workspace: ws, shot, prevShot: null });
    const payload = {
      projectId,
      shotId: shot.id,
      fps: 8,
      framesDataUrls: Array.from({ length: 8 }, () => frame),
      firstFrameDataUrl: frame,
      lastFrameDataUrl: frame,
      bindReferenceVideo: false,
      bindFirstFrameTake: true,
      bindEndFrame: true,
    };
    const clay = await bakeShotSpatialStageToAssets({ projects: store, payload: { ...payload, blocking: { ...blocking, renderPass: "clay_color" } } });
    if (!clay.ok && /未检测到 FFmpeg/.test(clay.message)) return; // 无 FFmpeg 的环境跳过
    expect(clay.message).toMatch(/已烘焙/);
    const afterClay = clay.workspace!.shots.find((s) => s.id === shot.id)!;
    expect(afterClay.endFrameMediaPath ?? null).toBeNull();
    expect(afterClay.videoGenMode).toBe(shot.videoGenMode);
    expect(afterClay.referenceVideoPath ?? null).toBeNull();
    expect(afterClay.spatialBlocking?.bakedRefVideoPath).toMatch(/\.mp4$/);
    const baseTakes = ws.takes.filter((t) => t.shotId === shot.id).length;
    expect(clay.workspace!.takes.filter((t) => t.shotId === shot.id)).toHaveLength(baseTakes);

    const comp = await bakeShotSpatialStageToAssets({
      projects: store,
      payload: { ...payload, bindEndFrame: false, blocking: { ...blocking, renderPass: "backdrop_composite" } },
    });
    expect(comp.ok).toBe(true);
    const takes = comp.workspace!.takes.filter((t) => t.shotId === shot.id);
    expect(takes).toHaveLength(baseTakes + 1);
    expect(afterClay.spatialBlocking?.compositionTrialSha256).toBeNull();
    const trial = takes.find(t => t.providerInfo === SPATIAL_PREVIEW_TAKE_LABEL);
    expect(trial?.mediaSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(comp.workspace!.shots.find(s => s.id === shot.id)?.spatialBlocking?.compositionTrialSha256)
      .toBe(trial!.mediaSha256);
  });
});
