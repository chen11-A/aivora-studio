import type { FetchModelsResult } from "../../shared/types/media-export";
import type { OAuthProviderId } from "../../shared/types/provider";
import { checkModelPolicy } from "../providers/model-registry";
import { CHATGPT_RESOURCE } from "./chatgpt-oauth";
import { GROK_API } from "./grok-oauth";

const SAFE_MODEL_ID_RE = /^[a-zA-Z0-9._:-]{1,120}$/;
const DATED_SNAPSHOT_SUFFIX_RE = /-(?:20\d{2}-\d{2}-\d{2}|20\d{6}|\d{4})$/;

const CHATGPT_NOISE_RE =
  /embed|moderation|whisper|tts|transcribe|realtime|audio|babbage|davinci|curie|ada|search-|similarity|^ft:|sora|^dall-e|^gpt-image|^computer-use/i;

const CHATGPT_RETIRED_SIGNIN_RE =
  /^gpt-3\.5|^gpt-4-(?:0314|0613|32k|vision|turbo)|^chatgpt-4o-latest$|^o[13](?:-|$)|^gpt-5(?:\.|-|$)/i;

const CHATGPT_PRIORITY_ORDER = [
  "gpt-6.2-sol",
  "gpt-6.3-astra",
  "gpt-6.2-astra",
  "gpt-6.1-sol",
  "gpt-6.1-terra",
  "gpt-6-astra",
  "gpt-6-sol",
  "gpt-6-luna",
];

const GROK_NOISE_RE = /embed|moderation|whisper|tts|transcribe|realtime|^ft:/i;

function isPastShutdownDate(val: unknown, nowMs = Date.now()): boolean {
  if (val === null || val === undefined || val === "") return false;
  if (typeof val === "number" && Number.isFinite(val)) {
    const ms = val < 1e11 ? val * 1000 : val;
    return ms <= nowMs;
  }
  if (typeof val === "string") {
    const parsed = Date.parse(val);
    if (!Number.isNaN(parsed)) return parsed <= nowMs;
  }
  return false;
}

function collapseDatedSnapshots(ids: string[]): string[] {
  const idSet = new Set(ids);
  return ids.filter((id) => {
    const base = id.replace(DATED_SNAPSHOT_SUFFIX_RE, "");
    if (base !== id && idSet.has(base)) return false;
    return true;
  });
}

function chatGptSortScore(id: string): [number, string] {
  const lower = id.toLowerCase();
  const exactIdx = CHATGPT_PRIORITY_ORDER.indexOf(lower);
  if (exactIdx !== -1) return [exactIdx, lower];
  if (/^gpt-[789]/.test(lower)) return [20, lower];
  if (/^gpt-6/.test(lower)) return [30, lower];
  if (/^o4/.test(lower)) return [40, lower];
  if (/^gpt-4\.1/.test(lower)) return [50, lower];
  if (/^gpt-4o/.test(lower)) return [60, lower];
  return [80, lower];
}

export function filterAndRankChatGptModels(rawIds: string[]): string[] {
  const unique = [...new Set(rawIds.map((s) => s.trim()).filter(Boolean))];
  const eligible = unique.filter(
    (id) =>
      SAFE_MODEL_ID_RE.test(id) &&
      !CHATGPT_NOISE_RE.test(id) &&
      !CHATGPT_RETIRED_SIGNIN_RE.test(id) &&
      checkModelPolicy(id).allowed,
  );
  const collapsed = collapseDatedSnapshots(eligible);
  collapsed.sort((a, b) => {
    const [sa, la] = chatGptSortScore(a);
    const [sb, lb] = chatGptSortScore(b);
    return sa !== sb ? sa - sb : la.localeCompare(lb);
  });
  return collapsed.slice(0, 30);
}

function grokSortScore(id: string): [number, string] {
  const lower = id.toLowerCase();
  if (/video/.test(lower)) return [30, lower];
  if (/image/.test(lower)) return [20, lower];
  if (/^grok-[456]/.test(lower)) return [0, lower];
  if (/^grok-3/.test(lower)) return [5, lower];
  return [10, lower];
}

export function filterAndRankGrokModels(rawIds: string[]): string[] {
  const unique = [...new Set(rawIds.map((s) => s.trim()).filter(Boolean))];
  const eligible = unique.filter(
    (id) =>
      SAFE_MODEL_ID_RE.test(id) &&
      !GROK_NOISE_RE.test(id) &&
      checkModelPolicy(id).allowed,
  );
  const collapsed = collapseDatedSnapshots(eligible);
  collapsed.sort((a, b) => {
    const [sa, la] = grokSortScore(a);
    const [sb, lb] = grokSortScore(b);
    return sa !== sb ? sa - sb : la.localeCompare(lb);
  });
  if (collapsed.length > 0 && !collapsed.some((m) => /video/i.test(m))) {
    collapsed.push("grok-imagine-video");
  }
  return collapsed.slice(0, 30);
}

type RawModelEntry =
  | string
  | {
      id?: unknown;
      shutdown_date?: unknown;
      deprecated?: unknown;
    };

export async function fetchOAuthAccountModels(
  input: {
    providerId: OAuthProviderId;
    accessToken: string;
    nowMs?: number;
  },
  fetcher: typeof fetch = fetch,
): Promise<FetchModelsResult> {
  const label = input.providerId === "chatgpt-web" ? "ChatGPT" : "Grok";
  const url =
    input.providerId === "chatgpt-web"
      ? `${CHATGPT_RESOURCE}/models`
      : `${GROK_API}/models`;

  try {
    const res = await fetcher(url, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${input.accessToken}`,
        Accept: "application/json",
      },
      signal: AbortSignal.timeout(12_000),
    });
    if (!res.ok) {
      return {
        ok: false,
        models: [],
        message:
          res.status === 401 || res.status === 403
            ? `${label} 授权已过期或无权读取模型目录 (HTTP ${res.status})，请重新登录`
            : `读取 ${label} 官方模型目录失败 (HTTP ${res.status})`,
      };
    }

    const payload = (await res.json().catch(() => ({}))) as {
      data?: RawModelEntry[];
      models?: RawModelEntry[];
    };
    const entries = [...(payload.data ?? []), ...(payload.models ?? [])];
    const nowMs = input.nowMs ?? Date.now();
    const rawIds: string[] = [];

    for (const entry of entries) {
      if (typeof entry === "string") {
        rawIds.push(entry);
      } else if (entry && typeof entry === "object" && typeof entry.id === "string") {
        if (isPastShutdownDate(entry.shutdown_date, nowMs)) continue;
        rawIds.push(entry.id);
      }
    }

    const models =
      input.providerId === "chatgpt-web"
        ? filterAndRankChatGptModels(rawIds)
        : filterAndRankGrokModels(rawIds);

    if (models.length === 0) {
      return {
        ok: false,
        models: [],
        message: `${label} 接口未返回可用的对话或生成模型`,
      };
    }
    return {
      ok: true,
      models,
      message: `已从 ${label} 官方账号自动同步 ${models.length} 个可用模型`,
    };
  } catch (err) {
    const detail = err instanceof Error ? err.message : "网络请求异常";
    return {
      ok: false,
      models: [],
      message: `读取 ${label} 模型目录超时或网络异常：${detail}`,
    };
  }
}
