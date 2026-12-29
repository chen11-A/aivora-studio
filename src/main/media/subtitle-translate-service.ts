import type { TimedTranslatedCue } from "../../shared/translated-srt";
import type { ProjectWorkspace } from "../../shared/types/domain";
import { consumeAuxiliaryApproval } from "../jobs/auxiliary-approval";
import { budgetedTextFetch } from "../jobs/budgeted-fetch";
import type { GlobalConfigStore } from "../storage/global-store";
import type { ProjectStore } from "../storage/project-store";
import { buildSubtitleTranslationInput } from "./subtitle-translation-input";

export type TranslatedCue = TimedTranslatedCue;

/**
 * Translates an episode's finalized timeline cues into a target language for overseas short-drama
 * dubbing, enforcing explicit auxiliary approval, budget reservation, exact cueId identity
 * (never deduplicating repeated lines), and missing-only retry.
 */
export async function translateEpisodeSubtitlesForDubbing(deps: {
  workspace: ProjectWorkspace;
  episodeId: string;
  targetLang: string;
  glossary?: Record<string, string>;
  shotIds?: string[];
  cueIds?: string[];
  approvalId?: string;
  globalConfig: GlobalConfigStore;
  projects?: ProjectStore;
  fetcher?: typeof fetch;
}): Promise<{
  ok: boolean;
  cues?: TimedTranslatedCue[];
  missingShotIds?: string[];
  missingCueIds?: string[];
  timingSnapshotKey?: string;
  message: string;
}> {
  const { workspace, episodeId, targetLang, glossary } = deps;
  const snap = deps.globalConfig.getSnapshot();
  const binding = snap.routing.script;
  if (!binding || binding.source !== "provider") {
    return { ok: false, message: "请先在「模型中心 → 剧本/对话」绑定翻译可用的文本模型" };
  }
  if (!deps.projects) {
    return { ok: false, message: "预算账本不可用，已阻止翻译请求。" };
  }

  let assertApproval: ReturnType<typeof consumeAuxiliaryApproval>;
  try {
    assertApproval = consumeAuxiliaryApproval(
      deps.projects,
      deps.globalConfig,
      {
        kind: "translation",
        projectId: workspace.project.id,
        episodeId,
        targetLang,
        ...(glossary && Object.keys(glossary).length > 0 ? { glossary } : {}),
        ...(deps.shotIds ? { shotIds: deps.shotIds } : {}),
        ...(deps.cueIds ? { cueIds: deps.cueIds } : {}),
      },
      deps.approvalId,
    );
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }

  const subtitleSnapshot = assertApproval.subtitleSnapshot;
  if (!subtitleSnapshot) {
    return { ok: false, message: "缺少已确认的最终字幕时间快照，请重新预览。" };
  }

  let lines: ReturnType<typeof buildSubtitleTranslationInput>["lines"];
  let prompt: string;
  try {
    ({ lines, prompt } = buildSubtitleTranslationInput(
      subtitleSnapshot,
      targetLang,
      glossary ?? {},
      deps.shotIds,
      deps.cueIds,
    ));
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }

  const creds = deps.globalConfig.getProviderCredentials(binding.sourceId);
  if (!creds || !creds.view.enabled || !creds.apiKey.trim() || !["gemini-official", "openai-chat"].includes(creds.view.protocol)) {
    return { ok: false, message: "剧本/对话模型未启用或缺少 API Key" };
  }

  const fetcher = budgetedTextFetch({
    projects: deps.projects,
    globalConfig: deps.globalConfig,
    outbound: assertApproval.outbound,
    scope: assertApproval.scope,
    projectId: workspace.project.id,
    modelId: binding.modelId,
    providerLabel: creds.view.name,
    purpose: "字幕翻译",
    prompt,
    rateLimit: {
      protocol: creds.view.protocol,
      sourceId: binding.sourceId,
      baseUrl: creds.view.baseUrl,
      capability: "text",
    },
    assertCurrent: () => {
      const currentBinding = deps.globalConfig.getSnapshot().routing.script;
      const currentCreds = deps.globalConfig.getProviderCredentials(binding.sourceId);
      assertApproval();
      if (
        currentBinding?.source !== "provider" ||
        currentBinding.sourceId !== binding.sourceId ||
        currentBinding.modelId !== binding.modelId ||
        !currentCreds?.view.enabled ||
        currentCreds.view.baseUrl !== creds.view.baseUrl ||
        currentCreds.view.protocol !== creds.view.protocol ||
        currentCreds.apiKey !== creds.apiKey ||
        !currentCreds.view.models.includes(binding.modelId)
      ) {
        throw new Error("翻译文本、模型或授权已变化，请重新确认。");
      }
    },
    fetcher: deps.fetcher ?? fetch,
    approvalId: deps.approvalId,
  });

  try {
    let rawText = "";
    const base = creds.view.baseUrl.replace(/\/+$/, "");
    if (creds.view.protocol === "gemini-official") {
      const m = binding.modelId.replace(/^models\//, "");
      const res = await fetcher(`${base}/v1beta/models/${encodeURIComponent(m)}:generateContent`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": creds.apiKey },
        body: JSON.stringify({
          contents: [{ role: "user", parts: [{ text: prompt }] }],
          generationConfig: { temperature: 0.25 },
        }),
        signal: AbortSignal.timeout(45_000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = (await res.json()) as {
        candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
      };
      rawText = data.candidates?.[0]?.content?.parts?.map((p) => p.text ?? "").join("") ?? "";
    } else {
      const res = await fetcher(`${base}/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${creds.apiKey}` },
        body: JSON.stringify({
          model: binding.modelId,
          temperature: 0.25,
          messages: [{ role: "user", content: prompt }],
        }),
        signal: AbortSignal.timeout(45_000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
      rawText = data.choices?.[0]?.message?.content ?? "";
    }

    const match = /\[[\s\S]*\]/.exec(rawText);
    if (!match) throw new Error("翻译模型未返回合法 JSON 数组");
    const parsed = JSON.parse(match[0]) as unknown;
    if (!Array.isArray(parsed)) throw new Error("翻译结果不是数组");

    const expected = new Set(lines.map(line => line.cueId));
    const counts = new Map<string, number>();
    const map = new Map<string, string>();
    for (const item of parsed) {
      if (
        item &&
        typeof item === "object" &&
        typeof (item as { cueId?: unknown }).cueId === "string"
      ) {
        const id = (item as { cueId: string }).cueId;
        if (!expected.has(id)) continue;
        const value = (item as { translated?: unknown }).translated;
        const translated = typeof value === "string" ? value.trim().replace(/\r\n?/g, "\n") : "";
        counts.set(id, (counts.get(id) ?? 0) + 1);
        map.set(id, translated.includes("\u0000") || /\n\s*\n|-->/.test(translated) ? "" : translated);
      }
    }

    assertApproval();
    const cues: TimedTranslatedCue[] = lines.map((line) => ({
      cueId: line.cueId,
      shotId: line.shotId,
      orderIndex: line.orderIndex,
      speaker: line.speaker,
      original: line.text,
      translated: counts.get(line.cueId) === 1 ? (map.get(line.cueId) ?? "") : "",
      startSec: line.startSec,
      endSec: line.endSec,
    }));
    const missingShotIds = [...new Set(cues.filter((cue) => !cue.translated).map((cue) => cue.shotId))];
    const missingCueIds = cues.filter((cue) => !cue.translated).map((cue) => cue.cueId);

    return {
      ok: true,
      cues,
      missingShotIds,
      missingCueIds,
      timingSnapshotKey: subtitleSnapshot.timingSnapshotKey,
      message: missingCueIds.length
        ? `已译 ${cues.length - missingCueIds.length} 条，${missingCueIds.length} 条缺失；请补译后导出。`
        : cues.some(c => c.startSec === null || c.endSec === null)
          ? `已返回 ${cues.length} 条译文，缺少成片时码，只可校对文本。`
          : `本次译文已返回 ${cues.length} 条（${targetLang}），请核对时码、译文和实际费用。`,
    };
  } catch (err) {
    return {
      ok: false,
      message: `出海翻译失败：${err instanceof Error ? err.message : String(err)}`,
    };
  }
}
