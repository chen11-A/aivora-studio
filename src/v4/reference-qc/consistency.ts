import type { ProjectAsset } from "../core/types";
import { currentAssetCandidates, type FilmState } from "../film";
import { checkAbort, runMediaBuffer } from "../media/process";
import type { MediaTools, ResolveMedia } from "../media/types";

export interface AngleConsistencyReport {
  readonly entityId: string;
  readonly entityName: string;
  readonly variantId?: string;
  readonly rolesCompared: string[];
  readonly paletteSimilarity: number;
  readonly luminanceDelta: number;
  readonly status: "consistent" | "drift-warning" | "single-angle";
  /** Honest disclosure: local RGB/luminance palette comparison, not facial biometric recognition. */
  readonly evidenceKind: "local-rgb-luminance-histogram";
  readonly message: string;
}

function addSoftBin(bins: number[], offset: number, binCount: number, value01: number): void {
  const pos = Math.max(0, Math.min(binCount - 1, value01 * (binCount - 1)));
  const lo = Math.floor(pos);
  const hi = Math.min(binCount - 1, lo + 1);
  const frac = pos - lo;
  bins[offset + lo]! += 1 - frac;
  bins[offset + hi]! += frac;
}

async function decodeNormalizedHistogram(
  path: string,
  tools: MediaTools,
  signal?: AbortSignal,
): Promise<{ hist: number[]; meanRgb: [number, number, number]; meanLuma: number }> {
  const raw = await runMediaBuffer(tools.ffmpegPath, [
    "-hide_banner", "-nostdin", "-v", "error", "-i", path,
    "-vf", "scale=32:32:flags=area,format=rgba", "-frames:v", "1", "-f", "rawvideo", "pipe:1",
  ], signal);
  const binCount = 8;
  const bins = new Array<number>(binCount * 3).fill(0);
  let visible = 0;
  let rSum = 0;
  let gSum = 0;
  let bSum = 0;
  let lumaSum = 0;
  for (let i = 0; i + 3 < raw.length; i += 4) {
    const a = raw[i + 3]!;
    if (a < 32) continue;
    const r = raw[i]! / 255;
    const g = raw[i + 1]! / 255;
    const b = raw[i + 2]! / 255;
    addSoftBin(bins, 0, binCount, r);
    addSoftBin(bins, binCount, binCount, g);
    addSoftBin(bins, binCount * 2, binCount, b);
    rSum += r;
    gSum += g;
    bSum += b;
    lumaSum += 0.2126 * r + 0.7152 * g + 0.0722 * b;
    visible += 1;
  }
  const norm = Math.hypot(...bins) || 1;
  return {
    hist: bins.map((v) => v / norm),
    meanRgb: visible > 0 ? [rSum / visible, gSum / visible, bSum / visible] : [0, 0, 0],
    meanLuma: visible > 0 ? lumaSum / visible : 0,
  };
}

function paletteSimilarityScore(
  a: { hist: readonly number[]; meanRgb: readonly [number, number, number] },
  b: { hist: readonly number[]; meanRgb: readonly [number, number, number] },
): number {
  let dot = 0;
  for (let i = 0; i < a.hist.length; i++) dot += (a.hist[i] ?? 0) * (b.hist[i] ?? 0);
  const histCos = Math.max(0, Math.min(1, dot));
  const rgbDist = Math.hypot(
    a.meanRgb[0] - b.meanRgb[0],
    a.meanRgb[1] - b.meanRgb[1],
    a.meanRgb[2] - b.meanRgb[2],
  ) / Math.sqrt(3);
  const meanSim = Math.max(0, 1 - rgbDist * 1.5);
  return 0.55 * histCos + 0.45 * meanSim;
}

/**
 * Checks multi-angle adopted references (e.g. primary / face / full-body / side) of the same entity
 * and variant so costume/color drift across angles is caught before batch video generation.
 */
export async function inspectMultiAngleConsistency(
  film: FilmState,
  assets: readonly ProjectAsset[],
  resolve: ResolveMedia,
  tools: MediaTools,
  signal?: AbortSignal,
): Promise<AngleConsistencyReport[]> {
  const candidates = currentAssetCandidates(film);
  const groups = new Map<string, typeof candidates>();
  for (const candidate of candidates) {
    const key = `${candidate.entityId}::${candidate.variantId ?? ""}`;
    const list = groups.get(key) ?? [];
    list.push(candidate);
    groups.set(key, list);
  }

  const reports: AngleConsistencyReport[] = [];
  for (const [, members] of groups) {
    checkAbort(signal);
    const first = members[0]!;
    const entityName = film.outline?.entities.find((e) => e.id === first.entityId)?.name ?? first.entityId;
    if (members.length < 2) {
      reports.push({
        entityId: first.entityId,
        entityName,
        ...(first.variantId ? { variantId: first.variantId } : {}),
        rolesCompared: [first.role],
        paletteSimilarity: 1,
        luminanceDelta: 0,
        status: "single-angle",
        evidenceKind: "local-rgb-luminance-histogram",
        message: "当前仅采用单一角度参考；关键多机位镜头可补充正脸/全身/侧面。",
      });
      continue;
    }

    const signatures: { role: string; hist: number[]; meanRgb: [number, number, number]; meanLuma: number }[] = [];
    for (const member of members) {
      const asset = assets.find((a) => a.id === member.assetId && a.kind === "image");
      if (!asset) continue;
      const path = await resolve(asset.id);
      const sig = await decodeNormalizedHistogram(path, tools, signal);
      signatures.push({ role: member.role, ...sig });
    }

    let minSim = 1;
    let maxLumaDelta = 0;
    for (let i = 0; i < signatures.length; i++) {
      for (let j = i + 1; j < signatures.length; j++) {
        minSim = Math.min(minSim, paletteSimilarityScore(signatures[i]!, signatures[j]!));
        maxLumaDelta = Math.max(maxLumaDelta, Math.abs(signatures[i]!.meanLuma - signatures[j]!.meanLuma));
      }
    }
    const consistent = minSim >= 0.72 && maxLumaDelta <= 0.35;
    reports.push({
      entityId: first.entityId,
      entityName,
      ...(first.variantId ? { variantId: first.variantId } : {}),
      rolesCompared: signatures.map((s) => s.role),
      paletteSimilarity: Number(minSim.toFixed(3)),
      luminanceDelta: Number(maxLumaDelta.toFixed(3)),
      status: consistent ? "consistent" : "drift-warning",
      evidenceKind: "local-rgb-luminance-histogram",
      message: consistent
        ? `多角度色板与明度分布接近（相似度 ${(minSim * 100).toFixed(0)}% · 本地像素统计，面部与服饰细节仍请人工核对）。`
        : `多角度参考存在明显色板或光照偏移（相似度 ${(minSim * 100).toFixed(0)}%），建议人工复核服装一致性后再拍。`,
    });
  }
  return reports;
}
