import type { CustomProviderProtocol } from "../../shared/types/provider";
import type { ProviderTestResult } from "../../shared/types/jobs";
import { queryHunyuan3dJob, submitHunyuan3dJob } from "./hunyuan3d-adapter";
import { AmbiguousRemoteError } from "./video-task-runtime";

/**
 * 方案 2：云端单图 → 真深度 / 3D 空间。
 * - fal.ai 队列：POST https://queue.fal.run/<model>（一次计费提交）→ GET status_url / response_url 轮询
 * - Tripo3D v3：POST /files（上传，不计费）→ POST /generation/image-to-model（计费）→ GET /tasks/{id}
 * - 腾讯混元 3D：SubmitHunyuanTo3DProJob（计费）→ QueryHunyuanTo3DProJob
 * 所有计费提交在网络不确定时抛 AmbiguousRemoteError 并保留任务号，绝不自动重发；轮询只用只读请求。
 * 结果文件下载后做魔数校验（glTF / ply / PNG / JPEG / WebP），不合规直接拒绝入库。
 */
export type Spatial3dProtocol = Extract<CustomProviderProtocol, "fal-3d" | "tripo-3d" | "hunyuan-3d">;
export type Spatial3dOutputKind = "depth_image" | "glb" | "ply";

export type Spatial3dResult = {
  bytes: Buffer;
  ext: "png" | "jpg" | "webp" | "glb" | "ply";
  kind: Spatial3dOutputKind;
  remoteTaskId: string;
};

export function isSpatial3dProtocol(p: string): p is Spatial3dProtocol {
  return p === "fal-3d" || p === "tripo-3d" || p === "hunyuan-3d";
}

export function isDepthModel(modelId: string): boolean {
  return /depth/i.test(modelId);
}

const MAX_DEPTH_BYTES = 40 * 1024 * 1024;
const MAX_MESH_BYTES = 200 * 1024 * 1024;

export function sniffSpatialPayload(bytes: Buffer): Spatial3dResult["ext"] | null {
  if (bytes.length < 12) return null;
  if (bytes.subarray(0, 4).toString("latin1") === "glTF") return "glb";
  if (bytes.subarray(0, 4).toString("latin1") === "ply\n" || bytes.subarray(0, 5).toString("latin1") === "ply\r\n") return "ply";
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return "png";
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "jpg";
  if (bytes.subarray(0, 4).toString("latin1") === "RIFF" && bytes.subarray(8, 12).toString("latin1") === "WEBP") return "webp";
  return null;
}

async function downloadAndValidate(
  url: string,
  expect: "depth" | "mesh",
  remoteTaskId: string,
  fetcher: typeof fetch,
): Promise<Spatial3dResult> {
  if (!/^https:\/\//i.test(url)) throw new Error("远端返回的结果地址不是 https 链接，已拒绝下载");
  const res = await fetcher(url, { method: "GET", signal: AbortSignal.timeout(180_000) });
  if (!res.ok) throw new Error(`下载 3D 结果失败 (HTTP ${res.status})`);
  const bytes = Buffer.from(await res.arrayBuffer());
  const limit = expect === "depth" ? MAX_DEPTH_BYTES : MAX_MESH_BYTES;
  if (bytes.length > limit) throw new Error("3D 结果文件体积超出上限，已拒绝入库");
  const ext = sniffSpatialPayload(bytes);
  if (expect === "depth" && (ext === "png" || ext === "jpg" || ext === "webp")) {
    return { bytes, ext, kind: "depth_image", remoteTaskId };
  }
  if (expect === "mesh" && (ext === "glb" || ext === "ply")) {
    return { bytes, ext, kind: ext, remoteTaskId };
  }
  throw new Error(
    `3D 结果文件格式校验未通过（期望${expect === "depth" ? "深度图 PNG/JPEG/WebP" : " .glb / .ply"}，实际魔数不匹配）`,
  );
}

type PollStep =
  | { state: "pending" }
  | { state: "failed"; errorMessage: string }
  | { state: "succeeded"; url: string };

async function pollUntilDone(input: {
  taskId: string;
  label: string;
  pollIntervalMs: number;
  maxPollRounds: number;
  onProgress?: (pct: number) => void;
  query: () => Promise<PollStep>;
}): Promise<string> {
  for (let round = 0; round < Math.max(1, input.maxPollRounds); round += 1) {
    let step: PollStep;
    try {
      step = await input.query();
    } catch (err) {
      throw new AmbiguousRemoteError(
        `查询${input.label}任务 ${input.taskId} 异常（${err instanceof Error ? err.message : String(err)}），已保留任务号，请勿重复提交。`,
        input.taskId,
      );
    }
    if (step.state === "failed") throw new Error(step.errorMessage);
    if (step.state === "succeeded") return step.url;
    input.onProgress?.(Math.min(90, 20 + Math.round(((round + 1) / input.maxPollRounds) * 70)));
    if (round + 1 < input.maxPollRounds) await new Promise((r) => setTimeout(r, input.pollIntervalMs));
  }
  throw new AmbiguousRemoteError(
    `等待${input.label}任务 ${input.taskId} 超时，远端可能仍在生成；已禁止自动重发。`,
    input.taskId,
  );
}

function pickFalResultUrl(json: unknown, expect: "depth" | "mesh"): string | null {
  const obj = (json ?? {}) as Record<string, { url?: string } | undefined>;
  const keys = expect === "depth" ? ["image", "depth_map", "depth"] : ["model_glb", "model_mesh", "model_file", "pbr_model", "base_model", "gaussian_splat", "splat"];
  for (const k of keys) {
    const url = obj[k]?.url;
    if (typeof url === "string" && url) return url;
  }
  return null;
}

function sameOrigin(a: string, b: string): boolean {
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}

async function runFal(
  input: Spatial3dRunInput,
  expect: "depth" | "mesh",
  fetcher: typeof fetch,
): Promise<Spatial3dResult> {
  const base = input.baseUrl.trim().replace(/\/+$/, "");
  const auth = { Authorization: `Key ${input.apiKey.trim()}` };
  const dataUri = `data:${input.imageMime};base64,${input.imageBytes.toString("base64")}`;
  let submitRes: Response;
  try {
    submitRes = await fetcher(`${base}/${input.modelId.replace(/^\/+/, "")}`, {
      method: "POST",
      headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify({ image_url: dataUri }),
      signal: AbortSignal.timeout(60_000),
    });
  } catch (err) {
    throw new AmbiguousRemoteError(
      `提交 fal.ai 任务时网络中断或超时（${err instanceof Error ? err.message : String(err)}），为防重复扣费已停止自动重试。`,
    );
  }
  const text = await submitRes.text().catch(() => "");
  if (submitRes.status >= 500) {
    throw new AmbiguousRemoteError(`fal.ai 提交返回 HTTP ${submitRes.status}，无法确认是否已扣费，已停止自动重试。`);
  }
  if (!submitRes.ok) {
    throw new Error(`fal.ai 拒绝了请求 (HTTP ${submitRes.status})：${text.slice(0, 160)}`);
  }
  const sub = JSON.parse(text || "{}") as { request_id?: string; status_url?: string; response_url?: string };
  if (!sub.request_id || !sub.status_url || !sub.response_url) {
    throw new AmbiguousRemoteError("fal.ai 提交成功但未返回 request_id / status_url，已标记为状态未知。");
  }
  // 只把密钥发给与配置一致的 fal 队列域名，防止被伪造的回调地址窃取密钥
  if (!sameOrigin(sub.status_url, base) || !sameOrigin(sub.response_url, base)) {
    throw new AmbiguousRemoteError("fal.ai 返回的轮询地址与配置域名不一致，已拒绝携带密钥轮询。", sub.request_id);
  }
  const taskId = sub.request_id;
  const url = await pollUntilDone({
    taskId,
    label: "fal.ai 3D",
    pollIntervalMs: input.pollIntervalMs,
    maxPollRounds: input.maxPollRounds,
    onProgress: input.onProgress,
    query: async () => {
      const s = await fetcher(sub.status_url!, { method: "GET", headers: auth, signal: AbortSignal.timeout(20_000) });
      const sj = (await s.json().catch(() => ({}))) as { status?: string; error?: string };
      if (sj.status === "COMPLETED") {
        const r = await fetcher(sub.response_url!, { method: "GET", headers: auth, signal: AbortSignal.timeout(30_000) });
        const rj = (await r.json().catch(() => ({}))) as { detail?: unknown };
        if (!r.ok) return { state: "failed", errorMessage: `fal.ai 任务失败：${JSON.stringify(rj.detail ?? rj).slice(0, 200)}` };
        const found = pickFalResultUrl(rj, expect);
        return found
          ? { state: "succeeded", url: found }
          : { state: "failed", errorMessage: "fal.ai 任务完成但结果中没有可用的深度图 / 3D 文件" };
      }
      if (sj.error) return { state: "failed", errorMessage: `fal.ai 任务失败：${sj.error}` };
      return { state: "pending" };
    },
  });
  return downloadOrAmbiguous(url, expect, taskId, "fal.ai", fetcher);
}

async function downloadOrAmbiguous(
  url: string,
  expect: "depth" | "mesh",
  taskId: string,
  label: string,
  fetcher: typeof fetch,
): Promise<Spatial3dResult> {
  try {
    return await downloadAndValidate(url, expect, taskId, fetcher);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes("校验未通过") || msg.includes("超出上限") || msg.includes("不是 https")) throw err;
    throw new AmbiguousRemoteError(`${label} 已生成成功但拉回本地失败（${msg}），任务号 ${taskId} 已保留，切勿重新付费生成。`, taskId);
  }
}

async function runTripo(input: Spatial3dRunInput, fetcher: typeof fetch): Promise<Spatial3dResult> {
  const base = input.baseUrl.trim().replace(/\/+$/, "");
  const auth = { Authorization: `Bearer ${input.apiKey.trim()}` };
  // 1) 上传（不计费，可安全失败）
  const form = new FormData();
  const ext = input.imageMime.includes("png") ? "png" : input.imageMime.includes("webp") ? "webp" : "jpg";
  form.append("file", new Blob([new Uint8Array(input.imageBytes)], { type: input.imageMime }), `scene.${ext}`);
  const up = await fetcher(`${base}/files`, { method: "POST", headers: auth, body: form, signal: AbortSignal.timeout(60_000) });
  const upJson = (await up.json().catch(() => ({}))) as { code?: number; data?: { file_token?: string }; message?: string };
  const fileToken = upJson.data?.file_token;
  if (!up.ok || !fileToken) throw new Error(`Tripo 上传参考图失败 (HTTP ${up.status}) ${upJson.message ?? ""}`.trim());
  // 2) 计费提交
  let sub: Response;
  try {
    sub = await fetcher(`${base}/generation/image-to-model`, {
      method: "POST",
      headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify({ input: fileToken, model: input.modelId || "v3.1-20260211", texture: true, pbr: true }),
      signal: AbortSignal.timeout(45_000),
    });
  } catch (err) {
    throw new AmbiguousRemoteError(
      `提交 Tripo 任务时网络中断或超时（${err instanceof Error ? err.message : String(err)}），为防重复扣费已停止自动重试。`,
    );
  }
  const subJson = (await sub.json().catch(() => ({}))) as { code?: number; data?: { task_id?: string }; message?: string };
  if (sub.status >= 500) {
    throw new AmbiguousRemoteError(`Tripo 提交返回 HTTP ${sub.status}，无法确认是否已扣费，已停止自动重试。`);
  }
  if (!sub.ok || (subJson.code ?? 0) !== 0) {
    throw new Error(`Tripo 拒绝了请求 (HTTP ${sub.status}, code ${subJson.code ?? "?"}) ${subJson.message ?? ""}`.trim());
  }
  const taskId = subJson.data?.task_id;
  if (!taskId) throw new AmbiguousRemoteError("Tripo 提交成功但未返回 task_id，已标记为状态未知。");
  const url = await pollUntilDone({
    taskId,
    label: "Tripo3D",
    pollIntervalMs: input.pollIntervalMs,
    maxPollRounds: input.maxPollRounds,
    onProgress: input.onProgress,
    query: async () => {
      const r = await fetcher(`${base}/tasks/${encodeURIComponent(taskId)}`, { method: "GET", headers: auth, signal: AbortSignal.timeout(20_000) });
      const j = (await r.json().catch(() => ({}))) as { data?: { status?: string; output?: { model_url?: string; pbr_model?: string; model?: string } } };
      const st = j.data?.status ?? "";
      if (st === "success") {
        const out = j.data?.output;
        const u = out?.model_url || out?.pbr_model || out?.model;
        return u ? { state: "succeeded", url: u } : { state: "failed", errorMessage: "Tripo 任务完成但未返回模型地址" };
      }
      if (["failed", "cancelled", "banned", "expired"].includes(st)) {
        return { state: "failed", errorMessage: `Tripo 任务结束：${st}` };
      }
      return { state: "pending" };
    },
  });
  return downloadOrAmbiguous(url, "mesh", taskId, "Tripo3D", fetcher);
}

async function runHunyuan(input: Spatial3dRunInput, fetcher: typeof fetch): Promise<Spatial3dResult> {
  const jobId = await submitHunyuan3dJob(
    { baseUrl: input.baseUrl, apiKey: input.apiKey, secondaryKey: input.secondaryKey, imageBase64: input.imageBytes.toString("base64") },
    fetcher,
  );
  const url = await pollUntilDone({
    taskId: jobId,
    label: "混元 3D",
    pollIntervalMs: input.pollIntervalMs,
    maxPollRounds: input.maxPollRounds,
    onProgress: input.onProgress,
    query: async () => {
      const r = await queryHunyuan3dJob(
        { baseUrl: input.baseUrl, apiKey: input.apiKey, secondaryKey: input.secondaryKey, jobId },
        fetcher,
      );
      return r.state === "succeeded" ? { state: "succeeded", url: r.url } : r;
    },
  });
  return downloadOrAmbiguous(url, "mesh", jobId, "混元 3D", fetcher);
}

export type Spatial3dRunInput = {
  protocol: Spatial3dProtocol;
  baseUrl: string;
  apiKey: string;
  secondaryKey: string | null;
  modelId: string;
  imageBytes: Buffer;
  imageMime: string;
  pollIntervalMs: number;
  maxPollRounds: number;
  onProgress?: (pct: number) => void;
};

export async function runSpatial3dGeneration(
  input: Spatial3dRunInput,
  fetcher: typeof fetch = fetch,
): Promise<Spatial3dResult> {
  if (input.protocol === "fal-3d") {
    return runFal(input, isDepthModel(input.modelId) ? "depth" : "mesh", fetcher);
  }
  if (input.protocol === "tripo-3d") return runTripo(input, fetcher);
  return runHunyuan(input, fetcher);
}

/** 只读连通性测试：不会创建任何计费任务。 */
export async function testSpatial3dConnectivity(
  input: { providerId: string; protocol: Spatial3dProtocol; baseUrl: string; apiKey: string; secondaryKey: string | null },
  fetcher: typeof fetch = fetch,
): Promise<ProviderTestResult> {
  const started = Date.now();
  const done = (ok: boolean, message: string): ProviderTestResult => ({
    ok,
    providerId: input.providerId,
    latencyMs: Date.now() - started,
    message,
  });
  if (!input.apiKey.trim()) return done(false, "尚未填写 API Key，请先保存密钥。");
  try {
    if (input.protocol === "tripo-3d") {
      const base = input.baseUrl.trim().replace(/\/+$/, "");
      const r = await fetcher(`${base}/user/balance`, {
        method: "GET",
        headers: { Authorization: `Bearer ${input.apiKey.trim()}` },
        signal: AbortSignal.timeout(15_000),
      });
      if (r.status === 401 || r.status === 403) return done(false, `Tripo API Key 无效 (HTTP ${r.status})`);
      return done(r.ok, r.ok ? "Tripo3D 接口鉴权通过（只读余额查询）" : `Tripo3D 返回 HTTP ${r.status}`);
    }
    if (input.protocol === "hunyuan-3d") {
      // 用一个不存在的 JobId 做只读查询：鉴权失败会返回 AuthFailure，鉴权通过则返回业务错误
      try {
        await queryHunyuan3dJob(
          { baseUrl: input.baseUrl, apiKey: input.apiKey, secondaryKey: input.secondaryKey, jobId: "0" },
          fetcher,
        );
        return done(true, "混元 3D 接口鉴权通过");
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/AuthFailure|SecretId|签名|需要同时配置/.test(msg)) return done(false, msg);
        return done(true, `混元 3D 鉴权通过（只读探测返回：${msg.slice(0, 80)}）`);
      }
    }
    // fal.ai：对一个不存在的请求号做只读状态查询，401 表示密钥无效
    const base = input.baseUrl.trim().replace(/\/+$/, "");
    const r = await fetcher(`${base}/fal-ai/trellis/requests/00000000-0000-0000-0000-000000000000/status`, {
      method: "GET",
      headers: { Authorization: `Key ${input.apiKey.trim()}` },
      signal: AbortSignal.timeout(15_000),
    });
    if (r.status === 401 || r.status === 403) return done(false, `fal.ai API Key 无效 (HTTP ${r.status})`);
    return done(true, `fal.ai 队列网关可达（只读探测 HTTP ${r.status}）`);
  } catch (err) {
    return done(false, `网络连接失败：${err instanceof Error ? err.message : String(err)}`);
  }
}
