import type { ProjectWorkspace } from "./types/domain";

export const LEGACY_SCRIPT_MISMATCH_DIGEST = "__legacy_script_mismatch__";
export const SCRIPT_STALE_ISSUE_SHOT_ID = "__script_stale__";
export const STALE_SCRIPT_GENERATION_MESSAGE = "剧本已改稿，分镜还没同步。请回「剧本」页重新拆镜并采纳，再生成素材。";

export type EpisodeScriptSyncStatus = {
  isStale: boolean;
  reason: string | null;
  appliedScriptDigest: string | null;
  currentScriptDigest: string;
  unverifiedAnchoredShotCount: number;
};

/**
 * Pure synchronous deterministic digest (128-bit dual FNV-1a hex) that runs identically
 * in Node main process and Electron renderer without requiring `node:crypto`.
 */
export function deterministicDigestHex(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  let h3 = 0x85ebca6b;
  let h4 = 0xc2b2ae35;
  for (let i = 0; i < input.length; i += 1) {
    const c = input.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ ((c + i) & 0xffff), 0x01000193) >>> 0;
    h3 = Math.imul((h3 + c + (i & 0xff)) ^ (h1 >>> 16), 0x85ebca6b) >>> 0;
    h4 = Math.imul((h4 ^ (c * 31 + i)) + (h2 >>> 13), 0xc2b2ae35) >>> 0;
  }
  return [h1, h2, h3, h4].map((n) => n.toString(16).padStart(8, "0")).join("");
}

/**
 * Normalizes line endings and outer whitespace so cross-platform CRLF/LF differences
 * never trigger false drift, while any actual text revision changes the digest immediately.
 */
export function normalizeScriptForSync(scriptText: string): string {
  return scriptText.replace(/\r\n?/g, "\n").trim();
}

export function computeEpisodeScriptDigest(scriptText: string): string {
  return deterministicDigestHex(normalizeScriptForSync(scriptText));
}

function normalizeAnchorSnippet(raw: string): string {
  return raw.replace(/[\s，。！？、；：“”"'‘’（）()【】[\]—…·.,!?;:-]+/g, "").trim();
}

function paragraphMatchesAnchor(paragraph: string, anchor: string): boolean {
  const normP = normalizeAnchorSnippet(paragraph);
  const normA = normalizeAnchorSnippet(anchor);
  if (!normP || !normA) return false;
  const probe = normA.slice(0, Math.min(normA.length, 18));
  if (probe.length < 3) return normP.includes(normA);
  return normP.includes(probe) || normA.includes(normP.slice(0, Math.min(normP.length, 18)));
}

/**
 * Single shared pure check for whether an episode's existing shots are stale relative
 * to its current `scriptText`:
 * 1. If `appliedScriptDigest` is recorded (from Director Split, Demo seed, or legacy
 *    `applied_director_proposals` hydration) and differs from the current script digest,
 *    the old shots are stale immediately — even during live editing in the renderer.
 * 2. Fallback for episodes without `appliedScriptDigest`: if shots carry explicit script
 *    anchors (`sourceAnchor` / `episode.sourceAnchors`) that no longer match any paragraph
 *    in the rewritten script, treat those shots as stale as well.
 */
export function evaluateEpisodeScriptSyncStatus(
  workspace: ProjectWorkspace,
  episodeId: string | null,
): EpisodeScriptSyncStatus {
  const targetEpId = episodeId ?? workspace.episodes[0]?.id ?? null;
  const ep = targetEpId ? workspace.episodes.find((e) => e.id === targetEpId) : undefined;
  const currentScriptDigest = computeEpisodeScriptDigest(ep?.scriptText ?? "");
  const appliedScriptDigest = ep?.appliedScriptDigest ?? null;

  if (!ep) {
    return {
      isStale: false,
      reason: null,
      appliedScriptDigest: null,
      currentScriptDigest,
      unverifiedAnchoredShotCount: 0,
    };
  }

  const epShots = workspace.shots.filter((s) => s.episodeId === ep.id);
  if (epShots.length === 0) {
    return {
      isStale: false,
      reason: null,
      appliedScriptDigest,
      currentScriptDigest,
      unverifiedAnchoredShotCount: 0,
    };
  }

  if (appliedScriptDigest && appliedScriptDigest !== currentScriptDigest) {
    return {
      isStale: true,
      reason: "本集剧本正文已改稿，当前分镜仍对应旧稿（旧审片签核已失效），请回「剧本」页重新拆镜后再正式交付。",
      appliedScriptDigest,
      currentScriptDigest,
      unverifiedAnchoredShotCount: 0,
    };
  }

  // Fallback for anchored shots without an explicit appliedScriptDigest
  if (!appliedScriptDigest && ep.scriptText.trim().length > 0) {
    const paragraphs = ep.scriptText
      .split(/\r?\n+/)
      .map((p) => p.trim())
      .filter(Boolean);
    let unverifiedCount = 0;
    for (const shot of epShots) {
      if (!shot.sourceSpan) continue;
      const anchor =
        shot.sourceAnchor?.trim() ||
        ep.sourceAnchors.find((a) => a.paragraphIndex === shot.sourceSpan!.paragraphStart)?.excerpt?.trim() ||
        "";
      if (!anchor) continue;
      const matched = paragraphs.some((p) => paragraphMatchesAnchor(p, anchor));
      if (!matched) unverifiedCount += 1;
    }
    if (unverifiedCount > 0) {
      return {
        isStale: true,
        reason: `本集剧本正文已改稿，已有 ${unverifiedCount} 个旧分镜找不到对应原文段落（旧审片签核已失效），请回「剧本」页重新拆镜后再正式交付。`,
        appliedScriptDigest: null,
        currentScriptDigest,
        unverifiedAnchoredShotCount: unverifiedCount,
      };
    }
  }

  return {
    isStale: false,
    reason: null,
    appliedScriptDigest,
    currentScriptDigest,
    unverifiedAnchoredShotCount: 0,
  };
}
