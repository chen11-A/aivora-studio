import type { AspectRatio, Shot, ShotOverlayCard } from "../../shared/types/domain";
import { OVERLAY_PRESETS } from "../../shared/soundscape";
import { escapeAssText, videoDimensions } from "./subtitles";

function fmtAssTime(seconds: number): string {
  const ticks = Math.max(0, Math.round(seconds * 100));
  const hours = Math.floor(ticks / 360_000);
  const minutes = Math.floor(ticks / 6_000) % 60;
  const secs = Math.floor(ticks / 100) % 60;
  const cs = ticks % 100;
  return `${hours}:${String(minutes).padStart(2, "0")}:${String(secs).padStart(2, "0")}.${String(cs).padStart(2, "0")}`;
}

/** Converts `#RRGGBB` into ASS BGR color string `&H00BBGGRR&`. */
export function hexToAssBgr(hex: string): string {
  const clean = /^#[0-9a-fA-F]{6}$/.test(hex) ? hex.slice(1) : "38bdf8";
  const r = clean.slice(0, 2);
  const g = clean.slice(2, 4);
  const b = clean.slice(4, 6);
  return `&H00${b}${g}${r}&`.toUpperCase();
}

function rectPath(w: number, h: number): string {
  return `m 0 0 l ${Math.round(w)} 0 l ${Math.round(w)} ${Math.round(h)} l 0 ${Math.round(h)}`;
}

/**
 * Compiles one shot's 2D comic packaging card (`system_panel`, `character_card`,
 * `chapter_title`, `cliffhanger_outro`) into crisp multi-layer ASS vector + animated typography
 * Dialogue events (`Layer: 10..12`), rendered deterministically via bundled `libass` + Noto Sans CJK.
 */
export function compileOverlayCardToAssEvents(input: {
  card: ShotOverlayCard;
  startSec: number;
  endSec: number;
  aspectRatio: AspectRatio;
  fontFamily: string;
}): string[] {
  const { card, aspectRatio, fontFamily } = input;
  const start = fmtAssTime(input.startSec);
  const end = fmtAssTime(Math.max(input.startSec + 0.3, input.endSec));
  const [vw, vh] = videoDimensions(aspectRatio);
  const portrait = aspectRatio === "9:16";
  const accent = hexToAssBgr(card.accentColor);
  const badgeText = escapeAssText(
    OVERLAY_PRESETS.find((p) => p.id === card.preset)?.badge ?? "AIVORA",
  );
  const titleText = escapeAssText(card.title);
  const subText = escapeAssText(card.subtitle);
  const fad = "\\fad(220,220)";

  if (card.preset === "system_panel") {
    const boxW = portrait ? 860 : 760;
    const boxH = portrait ? 210 : 186;
    const x = portrait ? Math.round((vw - boxW) / 2) : vw - boxW - 72;
    const y = portrait ? 180 : 68;
    const xStart = portrait ? x : x + 48;
    const move = `\\move(${xStart},${y},${x},${y},0,260)`;
    const moveBar = `\\move(${xStart},${y},${x},${y},0,260)`;
    const moveBadge = `\\move(${xStart + 28},${y + 20},${x + 28},${y + 20},0,260)`;
    const moveTitle = `\\move(${xStart + 28},${y + 62},${x + 28},${y + 62},0,260)`;
    const moveSub = `\\move(${xStart + 28},${y + 124},${x + 28},${y + 124},0,260)`;
    return [
      `Dialogue: 10,${start},${end},Default,,0,0,0,,{\\an7${move}${fad}\\bord3\\shad0\\3c${accent}\\1c&H0018120B&\\1a&H28&\\p1}${rectPath(boxW, boxH)}{\\p0}`,
      `Dialogue: 11,${start},${end},Default,,0,0,0,,{\\an7${moveBar}${fad}\\bord0\\shad0\\1c${accent}\\p1}${rectPath(boxW, 8)}{\\p0}`,
      `Dialogue: 12,${start},${end},Default,,0,0,0,,{\\an7${moveBadge}${fad}\\fn${fontFamily}\\fs24\\b1\\bord0\\shad0\\1c${accent}}[ ${badgeText} ]`,
      `Dialogue: 12,${start},${end},Default,,0,0,0,,{\\an7${moveTitle}${fad}\\fn${fontFamily}\\fs42\\b1\\bord1\\shad0\\3c&H00000000&\\1c&H00FFFFFF&}${titleText}`,
      ...(subText
        ? [`Dialogue: 12,${start},${end},Default,,0,0,0,,{\\an7${moveSub}${fad}\\fn${fontFamily}\\fs28\\b0\\bord0\\shad0\\1c&H00E2E8F0&}${subText}`]
        : []),
    ];
  }

  if (card.preset === "character_card") {
    const boxW = portrait ? 680 : 620;
    const boxH = 148;
    const x = portrait ? 68 : 72;
    const y = portrait ? vh - 620 : vh - 290;
    const xStart = x - 56;
    return [
      `Dialogue: 10,${start},${end},Default,,0,0,0,,{\\an7\\move(${xStart},${y},${x},${y},0,260)${fad}\\bord0\\shad0\\1c&H0014100C&\\1a&H24&\\p1}${rectPath(boxW, boxH)}{\\p0}`,
      `Dialogue: 11,${start},${end},Default,,0,0,0,,{\\an7\\move(${xStart},${y},${x},${y},0,260)${fad}\\bord0\\shad0\\1c${accent}\\p1}${rectPath(12, boxH)}{\\p0}`,
      `Dialogue: 12,${start},${end},Default,,0,0,0,,{\\an7\\move(${xStart + 34},${y + 18},${x + 34},${y + 18},0,260)${fad}\\fn${fontFamily}\\fs22\\b1\\bord0\\shad0\\1c${accent}}${badgeText}`,
      `Dialogue: 12,${start},${end},Default,,0,0,0,,{\\an7\\move(${xStart + 34},${y + 50},${x + 34},${y + 50},0,260)${fad}\\fn${fontFamily}\\fs44\\b1\\bord0\\shad0\\1c&H00FFFFFF&}${titleText}`,
      ...(subText
        ? [`Dialogue: 12,${start},${end},Default,,0,0,0,,{\\an7\\move(${xStart + 34},${y + 102},${x + 34},${y + 102},0,260)${fad}\\fn${fontFamily}\\fs26\\b0\\bord0\\shad0\\1c&H00CBD5E1&}${subText}`]
        : []),
    ];
  }

  if (card.preset === "chapter_title") {
    const boxW = portrait ? 920 : 1080;
    const boxH = portrait ? 220 : 210;
    const x = Math.round((vw - boxW) / 2);
    const y = Math.round((vh - boxH) / 2) - (portrait ? 140 : 40);
    const cx = Math.round(vw / 2);
    return [
      `Dialogue: 10,${start},${end},Default,,0,0,0,,{\\an7\\pos(${x},${y})${fad}\\bord2\\shad0\\3c${accent}\\1c&H00100D0A&\\1a&H26&\\p1}${rectPath(boxW, boxH)}{\\p0}`,
      `Dialogue: 11,${start},${end},Default,,0,0,0,,{\\an7\\pos(${x},${y + boxH - 6})${fad}\\bord0\\shad0\\1c${accent}\\p1}${rectPath(boxW, 6)}{\\p0}`,
      `Dialogue: 12,${start},${end},Default,,0,0,0,,{\\an8\\pos(${cx},${y + 24})${fad}\\fn${fontFamily}\\fs24\\b1\\bord0\\shad0\\1c${accent}}${badgeText}`,
      `Dialogue: 12,${start},${end},Default,,0,0,0,,{\\an8\\pos(${cx},${y + 68})${fad}\\fn${fontFamily}\\fs54\\b1\\bord2\\shad0\\3c&H00000000&\\1c&H00FFFFFF&}${titleText}`,
      ...(subText
        ? [`Dialogue: 12,${start},${end},Default,,0,0,0,,{\\an8\\pos(${cx},${y + 144})${fad}\\fn${fontFamily}\\fs30\\b0\\bord0\\shad0\\1c&H00E2E8F0&}${subText}`]
        : []),
    ];
  }

  // cliffhanger_outro
  const boxW = portrait ? 880 : 940;
  const boxH = 196;
  const x = Math.round((vw - boxW) / 2);
  const y = portrait ? Math.round(vh * 0.34) : Math.round(vh * 0.32);
  const cx = Math.round(vw / 2);
  return [
    `Dialogue: 10,${start},${end},Default,,0,0,0,,{\\an7\\pos(${x},${y})${fad}\\bord4\\shad0\\3c${accent}\\1c&H000C0A18&\\1a&H20&\\p1}${rectPath(boxW, boxH)}{\\p0}`,
    `Dialogue: 11,${start},${end},Default,,0,0,0,,{\\an7\\pos(${x},${y})${fad}\\bord0\\shad0\\1c${accent}\\p1}${rectPath(boxW, 10)}{\\p0}`,
    `Dialogue: 12,${start},${end},Default,,0,0,0,,{\\an8\\pos(${cx},${y + 24})${fad}\\fn${fontFamily}\\fs24\\b1\\bord0\\shad0\\1c${accent}}★ ${badgeText} ★`,
    `Dialogue: 12,${start},${end},Default,,0,0,0,,{\\an8\\pos(${cx},${y + 66})${fad}\\fn${fontFamily}\\fs50\\b1\\bord2\\shad0\\3c&H00000000&\\1c&H0012D4FF&}${titleText}`,
    ...(subText
      ? [`Dialogue: 12,${start},${end},Default,,0,0,0,,{\\an8\\pos(${cx},${y + 134})${fad}\\fn${fontFamily}\\fs28\\b0\\bord0\\shad0\\1c&H00F8FAFC&}${subText}`]
      : []),
  ];
}

export function buildEpisodeOverlayAssEvents(input: {
  epShots: ReadonlyArray<Shot>;
  shotWindows: ReadonlyArray<{ startSec: number; endSec: number }>;
  aspectRatio: AspectRatio;
  fontFamily: string;
}): string[] {
  const events: string[] = [];
  for (let i = 0; i < input.epShots.length; i += 1) {
    const shot = input.epShots[i]!;
    const card = shot.overlayCard;
    const win = input.shotWindows[i];
    if (!card || !win) continue;
    const winDur = Math.max(0.4, win.endSec - win.startSec);
    if (card.startSec >= winDur - 0.1) continue;
    const relStart = Math.max(0, card.startSec);
    const relEnd = Math.min(winDur - 0.04, relStart + Math.max(0.4, card.durationSec));
    if (relEnd <= relStart + 0.15) continue;
    events.push(
      ...compileOverlayCardToAssEvents({
        card,
        startSec: Number((win.startSec + relStart).toFixed(3)),
        endSec: Number((win.startSec + relEnd).toFixed(3)),
        aspectRatio: input.aspectRatio,
        fontFamily: input.fontFamily,
      }),
    );
  }
  return events;
}
