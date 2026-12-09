const AUTO_SHOT_ORDINAL_RE = /^镜\s*\d+(?:\s*·\s*(.*))?$/;

/**
 * Keeps auto-generated `镜 XX · ...` shot titles synchronized with their 1-based episode order
 * after inserting, moving, reordering, deleting, splitting, or duplicating shots.
 *
 * Custom user titles that do not start with `镜 XX` (e.g. `"书店门铃"`) are preserved verbatim.
 */
export function renumberShotTitleOrdinal(title: string, oneBasedIndex: number): string {
  const trimmed = title.trim();
  const match = trimmed.match(AUTO_SHOT_ORDINAL_RE);
  if (!match) return title;
  const suffix = (match[1] ?? "").trim();
  const ordinal = String(Math.max(1, Math.floor(oneBasedIndex))).padStart(2, "0");
  return suffix ? `镜 ${ordinal} · ${suffix}` : `镜 ${ordinal}`;
}

export function stripShotOrdinalPrefix(title: string): string {
  const trimmed = title.trim();
  const match = trimmed.match(AUTO_SHOT_ORDINAL_RE);
  if (!match) return trimmed;
  return (match[1] ?? "").trim();
}
