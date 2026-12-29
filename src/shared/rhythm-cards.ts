import { resolveShotTrimWindow } from "./media-selection";
import type { AspectRatio, ProjectWorkspace, Shot, Take } from "./types/domain";

export type RhythmCardsInput = { projectId: string; episodeId: string } & (
  | { action: "fill"; targets: { id: string; updatedAt: string }[] }
  | { action: "undo"; batchId: string }
);

export type RhythmCardsReply =
  | { ok: true; workspace: ProjectWorkspace; message: string }
  | { ok: false; message: string };

export const RHYTHM_SOURCE = "本地节奏占位 · 仅供试片";
const receipt = /^assets\/rhythm-([a-f0-9]{20})-([1-9]\d*)-([a-f0-9]{20})-([a-f0-9]{24})\.svg$/;

export function rhythmReceipt(take: Take) {
  if (take.kind !== "image" || take.providerInfo !== RHYTHM_SOURCE) return;
  const match = receipt.exec(take.mediaPath);
  if (match) return { batchId: match[1]!, count: Number(match[2]), owner: match[3]!, digest: match[4]! };
}

// Never use the preview fallback as evidence of an empty shot. Rejected, missing
// and unselected visual versions also belong to the author.
export function rhythmPlan(ws: ProjectWorkspace, episodeId: string) {
  const shots = ws.shots.filter(s => s.episodeId === episodeId);
  const inEpisode = new Set(shots.map(s => s.id));
  const existing = new Set<string>();
  const groups = new Map<string, { id: string; count: number; created: string; takes: Take[] }>();
  for (const take of ws.takes) {
    if (!inEpisode.has(take.shotId) || !["image", "video"].includes(take.kind)) continue;
    existing.add(take.shotId);
    const info = rhythmReceipt(take);
    if (!info) continue;
    const group = groups.get(info.batchId) ?? {
      id: info.batchId, count: info.count, created: take.createdAt, takes: [] as Take[],
    };
    group.takes.push(take);
    groups.set(group.id, group);
  }
  const empty = shots.filter(s => !s.selectedImageTakeId && !s.selectedVideoTakeId && !existing.has(s.id));
  return {
    vacant: empty.filter(s => !s.locked),
    protectedCount: empty.filter(s => s.locked).length,
    existingCount: shots.length - empty.length,
    batches: [...groups.values()].sort((a, b) => b.created.localeCompare(a.created)),
  };
}

export function rhythmCaption(shot: Shot, duration = resolveShotTrimWindow(shot).effectiveDurationSec) {
  const lines = shot.dialogueTurns?.map(t => [t.speaker, t.text].filter(Boolean).join(" · ")).join("  /  ");
  const text = lines?.trim() || (shot.dialogue.trim() && [shot.speaker, shot.dialogue].filter(Boolean).join(" · "))
    || shot.subtitle.trim() || shot.visualPrompt.trim() || "无对白";
  return { tag: `节奏占位 · ${Number(duration.toFixed(2))} 秒`, title: shot.title, text };
}

function wrap(value: string, width: number, limit: number) {
  const chars = Array.from(value.replace(/\s+/gu, " ").trim());
  const rows: string[] = [];
  for (let i = 0; i < chars.length && rows.length < limit; i += width) {
    const last = rows.length === limit - 1 && i + width < chars.length;
    rows.push(chars.slice(i, i + width - Number(last)).join("") + (last ? "…" : ""));
  }
  return rows;
}

function escapeSvg(text: string) {
  return text.replace(/[^\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu, "")
    .replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

// Persist a self-contained snapshot. In the editor, render from the current
// dialogue and timing so a text edit never rewrites a shared file.
export function rhythmSvg(shot: Shot, aspect: AspectRatio, duration?: number) {
  const portrait = aspect === "9:16";
  const [w, h] = portrait ? [720, 1280] as const : [1280, 720] as const;
  const caption = rhythmCaption(shot, duration);
  const titleY = portrait ? 300 : 203;
  const title = wrap(caption.title, portrait ? 13 : 24, 1)[0] ?? "";
  const body = wrap(caption.text, portrait ? 16 : 30, portrait ? 9 : 5);
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}">
  <defs><linearGradient id="card" x2="1" y2="1"><stop stop-color="#192536"/><stop offset="1" stop-color="#121d2e"/></linearGradient></defs>
  <rect width="${w}" height="${h}" fill="url(#card)"/>
  <g font-family="Microsoft YaHei, Noto Sans CJK SC, sans-serif">
    <rect x="64" y="68" width="6" height="34" rx="3" fill="#5eead4"/>
    <text x="88" y="96" fill="#99f6e4" font-size="30">${caption.tag}</text>
    <text x="64" y="${titleY}" fill="#f8fafc" font-size="44" font-weight="bold">${escapeSvg(title)}</text>
    ${body.map((s, i) => `<text x="64" y="${titleY + 82 + i * 54}" font-size="36" fill="#dbeafe">${escapeSvg(s)}</text>`).join("")}
    <text x="64" y="${h - 75}" font-size="24" fill="#94a3b8">${escapeSvg(shot.scale)} · ${escapeSvg(shot.cameraMove)}\u3000仅供本地试片</text>
  </g>
</svg>`;
}

export function rhythmThumbnails(ws: ProjectWorkspace | null, episodeId: string | null) {
  const thumbs = new Map<string, string>();
  if (!ws || !episodeId) return thumbs;
  const shots = new Map(ws.shots.filter(s => s.episodeId === episodeId).map(s => [s.id, s]));
  for (const take of ws.takes) {
    const url = liveRhythmSrc(shots.get(take.shotId), take, ws.project.aspectRatio);
    if (url) thumbs.set(take.mediaPath, url);
  }
  return thumbs;
}

export function liveRhythmSrc(shot: Shot | null | undefined, take: Take | null | undefined, aspect: AspectRatio, duration?: number) {
  if (!shot || !take || !rhythmReceipt(take)) return null;
  return "data:image/svg+xml;charset=utf-8," + encodeURIComponent(rhythmSvg(shot, aspect, duration));
}
