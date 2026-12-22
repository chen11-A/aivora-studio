import type { ProjectWorkspace } from "../../shared/types/domain";
import type { GlobalConfigStore } from "../storage/global-store";

export type TranslatedCue = {
  shotId: string;
  orderIndex: number;
  speaker: string;
  original: string;
  translated: string;
};

/**
 * Translates an episode's dialogue & subtitles into a target language for overseas short-drama
 * dubbing, locking proper-noun terminology via the project's glossary/cast names.
 */
export async function translateEpisodeSubtitlesForDubbing(deps: {
  workspace: ProjectWorkspace;
  episodeId: string;
  targetLang: string;
  glossary?: Record<string, string>;
  globalConfig: GlobalConfigStore;
  fetcher?: typeof fetch;
}): Promise<{ ok: boolean; cues?: TranslatedCue[]; message: string }> {
  const { workspace, episodeId, targetLang, glossary = {} } = deps;
  const shots = workspace.shots
    .filter((s) => s.episodeId === episodeId && (s.dialogue.trim() || s.subtitle.trim()))
    .sort((a, b) => a.orderIndex - b.orderIndex);
  if (shots.length === 0) return { ok: false, message: "本集没有可翻译的台词或字幕" };

  const snap = deps.globalConfig.getSnapshot();
  const binding = snap.routing.script;
  if (!binding || binding.source !== "provider") {
    return { ok: false, message: "请先在「模型中心 → 剧本/对话」绑定翻译可用的文本模型" };
  }
  const creds = deps.globalConfig.getProviderCredentials(binding.sourceId);
  if (!creds || !creds.view.enabled || !creds.apiKey.trim()) {
    return { ok: false, message: "剧本/对话模型未启用或缺少 API Key" };
  }

  const glossaryEntries = Object.entries(glossary)
    .map(([k, v]) => `${k} => ${v}`)
    .join("\n");
  const lines = shots.map((s) => ({
    shotId: s.id,
    speaker: s.speaker,
    text: (s.dialogue || s.subtitle).trim(),
  }));

  const prompt = [
    `你是专业的短剧出海译制总监。请把以下台词自然地道地翻译为「${targetLang}」，适合口语配音与字幕时长匹配（保留句首方括号情绪标签如 [sighs]）。`,
    glossaryEntries ? `术语与专名锁定表（严禁改译）：\n${glossaryEntries}` : "",
    `仅返回严格 JSON 数组：[{"shotId":"...","translated":"..."}]`,
    JSON.stringify(lines),
  ]
    .filter(Boolean)
    .join("\n");

  const fetcher = deps.fetcher ?? fetch;
  try {
    let rawText = "";
    const base = creds.view.baseUrl.replace(/\/+$/, "");
    if (creds.view.protocol === "gemini-official") {
      const m = binding.modelId.replace(/^models\//, "");
      const res = await fetcher(`${base}/v1beta/models/${encodeURIComponent(m)}:generateContent`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": creds.apiKey },
        body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: prompt }] }], generationConfig: { temperature: 0.25 } }),
        signal: AbortSignal.timeout(45_000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = (await res.json()) as { candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }> };
      rawText = data.candidates?.[0]?.content?.parts?.map((p) => p.text ?? "").join("") ?? "";
    } else {
      const res = await fetcher(`${base}/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${creds.apiKey}` },
        body: JSON.stringify({ model: binding.modelId, temperature: 0.25, messages: [{ role: "user", content: prompt }] }),
        signal: AbortSignal.timeout(45_000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
      rawText = data.choices?.[0]?.message?.content ?? "";
    }
    const match = /\[[\s\S]*\]/.exec(rawText);
    if (!match) throw new Error("翻译模型未返回合法 JSON 数组");
    const parsed = JSON.parse(match[0]) as Array<{ shotId: string; translated: string }>;
    const map = new Map(parsed.map((x) => [x.shotId, String(x.translated ?? "")]));
    const cues: TranslatedCue[] = shots.map((s) => ({
      shotId: s.id,
      orderIndex: s.orderIndex,
      speaker: s.speaker,
      original: (s.dialogue || s.subtitle).trim(),
      translated: map.get(s.id) ?? (s.dialogue || s.subtitle).trim(),
    }));
    return { ok: true, cues, message: `已完成 ${cues.length} 条台词出海译制（${targetLang}）` };
  } catch (err) {
    return { ok: false, message: `出海翻译失败：${err instanceof Error ? err.message : String(err)}` };
  }
}
