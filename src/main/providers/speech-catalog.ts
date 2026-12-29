import type { FetchModelsResult } from "../../shared/types/media-export";

type Row = Record<string, unknown>;
const rows = (v: unknown): Row[] => Array.isArray(v)
  ? v.filter((r): r is Row => !!r && typeof r === "object") : [];

// Voice IDs and synthesis model IDs are different namespaces. Never promote voice search results to engines.
export async function fetchSpeechCatalog(input: {
  protocol: string; baseUrl: string; apiKey: string;
}, fetcher: typeof fetch): Promise<FetchModelsResult> {
  const key = input.apiKey.trim();
  const base = input.baseUrl.replace(/\/+$/, "");
  const eleven = input.protocol === "elevenlabs-tts";
  const fail = (message: string) => ({ ok: false, models: [], message });
  if (!key || input.protocol === "cosyvoice-worker") return fail("配音凭据缺失或服务尚未接通。");
  const id = (value: unknown): value is string => typeof value === "string" &&
    /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(value) && !value.includes(key);
  const get = async (path: string) => {
    const headers: Record<string, string> = eleven ? { "xi-api-key": key } : { Authorization: "Bearer " + key };
    const response = await fetcher(base + path, { method: "GET", headers, redirect: "error", signal: AbortSignal.timeout(15000) });
    if (!response.ok) throw new Error("目录不可用");
    return await response.json() as Row;
  };
  try {
    const catalog = await get(eleven ? "/v1/models" : "/models");
    const engines = eleven ? rows(catalog).filter(m => m.can_do_text_to_speech === true) : rows(catalog.data ?? catalog.models);
    const models = [...new Set(engines.map(m => eleven ? m.model_id : m.id).filter(id))];
    if (!models.length) return fail("未取得合成模型目录，预设名称与音色搜索结果不能作为发单依据。");
    const directory = await get(eleven ? "/v1/voices" : "/model");
    const voices = rows(eleven ? directory.voices : directory.items);
    const voiceIds = [...new Set(voices.map(v => eleven ? v.voice_id : v._id ?? v.id).filter(id))];
    if (!voiceIds.length) return fail("未取得当前服务可核对的音色 ID，暂不允许派发。");
    return { ok: true, models, voiceIds, message: `已读取 ${models.length} 个合成模型和 ${voiceIds.length} 个音色 ID。仅限本次返回的目录，语种和使用许可须另行核对。` };
  } catch {
    return fail("未取得完整的配音模型与音色目录，暂不允许派发。");
  }
}
