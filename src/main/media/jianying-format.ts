import { createHash } from "node:crypto";
import type { JianyingClock } from "./jianying-clock";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { resolveShotTrimWindow } from "../../shared/media-selection";

import type { Shot } from "../../shared/types/domain";

export const US_PER_MS = 1_000;
export const US_PER_SEC = 1_000_000;
export const TIMING_TOLERANCE_MS = 1;

export type RawTimerange = { start?: unknown; duration?: unknown };
export type RawSegment = Record<string, unknown> & {
  id?: unknown;
  material_id?: unknown;
  target_timerange?: RawTimerange;
  source_timerange?: RawTimerange;
  aivora_shot_id?: unknown;
  aivora_cue_id?: unknown;
  text?: unknown;
};
export type RawTrack = { id?: unknown; type?: unknown; segments?: unknown };
export type RawMaterial = Record<string, unknown> & {
  id?: unknown;
  type?: unknown;
  path?: unknown;
  material_name?: unknown;
  name?: unknown;
  content?: unknown;
  aivora_shot_id?: unknown;
};
export type RawDraftContent = Record<string, unknown> & {
  id?: unknown;
  name?: unknown;
  tracks?: unknown;
  materials?: {
    videos?: unknown;
    audios?: unknown;
    texts?: unknown;
  };
  aivora_meta?: { projectId?: unknown; episodeId?: unknown };
};

export type ParsedDraftDetection =
  | { kind: "plaintext_v5_or_earlier"; draft: RawDraftContent }
  | { kind: "encrypted_v6_or_later"; reason: string }
  | { kind: "unknown"; reason: string };

export function parseMajorVersion(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isFinite(raw)) return Math.floor(raw);
  if (typeof raw !== "string") return null;
  const m = /(\d+)\.\d+/.exec(raw.trim());
  if (!m) return null;
  const major = Number(m[1]);
  return Number.isFinite(major) ? major : null;
}

export function hasBinaryOrCipherBytes(buf: Buffer): boolean {
  if (buf.length === 0) return false;
  if (buf.includes(0)) return true;
  let controlCount = 0;
  const sampleLen = Math.min(buf.length, 4096);
  for (let i = 0; i < sampleLen; i += 1) {
    const b = buf[i]!;
    if (b < 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0d) {
      controlCount += 1;
    }
  }
  return controlCount > Math.max(2, Math.floor(sampleLen * 0.02));
}

/**
 * Strictly detects whether a Jianying draft is plaintext JSON (v5.9 or earlier)
 * or encrypted / binary / v6+ format. Never attempts decryption or cipher parsing.
 */
export function detectJianyingDraftFormat(draftDir: string): ParsedDraftDetection {
  if (!draftDir || !existsSync(draftDir)) {
    return { kind: "unknown", reason: "指定的剪映草稿目录不存在" };
  }

  const encCandidate = [
    path.join(draftDir, "draft_content.json.enc"),
    path.join(draftDir, "draft_content.enc"),
  ].find((p) => existsSync(p));
  const primary = path.join(draftDir, "draft_content.json");
  const alternate = path.join(draftDir, "draft_info.json");
  const contentPath = existsSync(primary) ? primary : alternate;
  if (encCandidate) return { kind: "encrypted_v6_or_later", reason: "检测到加密草稿，不能用旧明文副本代替。" };

  if (!existsSync(contentPath)) {
    if (encCandidate) {
      return {
        kind: "encrypted_v6_or_later",
        reason: "检测到加密草稿文件（draft_content.json.enc）",
      };
    }
    return { kind: "unknown", reason: "草稿目录中缺少 draft_content.json" };
  }

  let meta: Record<string, unknown> | null = null;
  const metaPath = path.join(draftDir, "draft_meta_info.json");
  if (existsSync(metaPath)) {
    try {
      const metaBuf = readFileSync(metaPath);
      if (hasBinaryOrCipherBytes(metaBuf)) {
        return { kind: "encrypted_v6_or_later", reason: "draft_meta_info.json 为二进制或密文载荷" };
      }
      const parsedMeta = JSON.parse(metaBuf.toString("utf8").replace(/^\uFEFF/, "")) as unknown;
      if (parsedMeta && typeof parsedMeta === "object" && !Array.isArray(parsedMeta)) {
        meta = parsedMeta as Record<string, unknown>;
      }
    } catch {
      return { kind: "encrypted_v6_or_later", reason: "draft_meta_info.json 非明文 JSON，疑似加密格式" };
    }
  }

  if (
    meta &&
    (meta.is_encrypted === true ||
      meta.encrypted === true ||
      (typeof meta.draft_encrypt_version === "number" && meta.draft_encrypt_version > 0))
  ) {
    return { kind: "encrypted_v6_or_later", reason: "draft_meta_info.json 标记草稿已加密" };
  }

  let buf = readFileSync(contentPath);
  if (contentPath === primary && existsSync(alternate)) {
    const other = readFileSync(alternate);
    if (!buf.equals(other)) {
      const before = meta?.aivoraOriginalSha256;
      if (createHash("sha256").update(buf).digest("hex") === before) buf = other;
      else if (createHash("sha256").update(other).digest("hex") !== before)
        return { kind: "unknown", reason: "两份剪映草稿均已变化，无法判断当前版本，请在独立目录提供唯一草稿。" };
    }
  }
  if (buf.length === 0) {
    return { kind: "unknown", reason: "draft_content.json 文件为空" };
  }
  if (hasBinaryOrCipherBytes(buf)) {
    return { kind: "encrypted_v6_or_later", reason: "draft_content.json 包含二进制或加密头部载荷" };
  }

  const text = buf.toString("utf8").replace(/^\uFEFF/, "").trim();
  if (!text.startsWith("{")) {
    return {
      kind: "encrypted_v6_or_later",
      reason: "draft_content.json 非明文 JSON 对象（疑似新版剪映 Base64/密文载荷）",
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return {
      kind: "encrypted_v6_or_later",
      reason: "draft_content.json 无法作为明文 JSON 解析，疑似加密草稿",
    };
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { kind: "unknown", reason: "draft_content.json 结构无效" };
  }

  const obj = parsed as RawDraftContent;
  const metaVer =
    parseMajorVersion(meta?.draft_app_version) ??
    parseMajorVersion(meta?.app_version) ??
    parseMajorVersion(obj.app_version) ??
    parseMajorVersion(obj.version);

  const hasCipherWrapper =
    obj.is_encrypted === true ||
    obj.encrypted === true ||
    typeof obj.cipher_text === "string" ||
    typeof obj.ciphertext === "string" ||
    typeof obj.encrypt_type === "string" ||
    typeof obj.draft_encrypt_version === "number" ||
    (!Array.isArray(obj.tracks) && typeof obj.payload === "string");

  if (hasCipherWrapper || (metaVer !== null && metaVer >= 6 && !Array.isArray(obj.tracks))) {
    return {
      kind: "encrypted_v6_or_later",
      reason:
        metaVer !== null && metaVer >= 6
          ? `检测到剪映 ${metaVer}.x 加密草稿结构`
          : "检测到草稿加密标记或密文包装字段",
    };
  }

  if (!Array.isArray(obj.tracks)) {
    return { kind: "unknown", reason: "draft_content.json 缺少有效的 tracks 轨道数组" };
  }

  return { kind: "plaintext_v5_or_earlier", draft: obj };
}

export function toMs(usOrRaw: unknown): number | undefined {
  const num = Number(usOrRaw);
  if (!Number.isFinite(num) || num < 0) return undefined;
  return Math.round(num / US_PER_MS);
}

export function extractJianyingTextContent(
  segment: RawSegment,
  textMaterials: Map<string, RawMaterial>,
): string {
  if (typeof segment.text === "string" && segment.text.trim()) {
    return segment.text.trim();
  }
  const matId = typeof segment.material_id === "string" ? segment.material_id : "";
  const mat = textMaterials.get(matId);
  if (!mat) return "";
  if (typeof mat.content === "string") {
    const trimmed = mat.content.trim();
    if (trimmed.startsWith("{")) {
      try {
        const inner = JSON.parse(trimmed) as { text?: unknown };
        if (typeof inner.text === "string") return inner.text.trim();
      } catch {
        // Fallback to raw content if not valid JSON
      }
    }
    return trimmed;
  }
  if (typeof mat.name === "string") return mat.name.trim();
  return "";
}

export type ShotBaselineWindow = {
  shot: Shot;
  orderIndex: number;
  startMs: number;
  durationMs: number;
  srcStartMs: number;
  srcDurationMs: number;
  subtitleText: string;
};

export function computeBaselineShotWindows(
  orderedShots: Shot[], clock?: JianyingClock,
): ShotBaselineWindow[] {
  const out: ShotBaselineWindow[] = [];
  let cursorUs = 0;
  for (let idx = 0; idx < orderedShots.length; idx += 1) {
    const shot = orderedShots[idx]!;
    const win = resolveShotTrimWindow(shot);
    const record = clock?.plan.shots[idx];
    if (clock && record?.shot.id !== shot.id) throw new Error("分集顺序已变化，请重新对比。");
    const targetDurSec = record ? record.recordEndSec - record.recordStartSec : Math.max(0.5, win.effectiveDurationSec);
    const targetDurUs = Math.round(targetDurSec * US_PER_SEC);
    const srcStartUs = Math.round(win.trimInSec * US_PER_SEC);
    const srcDurUs = Math.round(win.sourceDurationSec * US_PER_SEC);
    const shotStartUs = record ? Math.round(record.recordStartSec * US_PER_SEC) : cursorUs;
    const shotEndUs = shotStartUs + targetDurUs;

    out.push({
      shot,
      orderIndex: idx,
      startMs: Math.round(shotStartUs / US_PER_MS),
      durationMs: Math.round(targetDurUs / US_PER_MS),
      srcStartMs: Math.round(srcStartUs / US_PER_MS),
      srcDurationMs: Math.round(srcDurUs / US_PER_MS),
      subtitleText: (shot.subtitle || shot.dialogue || "").trim(),
    });

    const isDissolveToNext = idx < orderedShots.length - 1 && shot.seamTransitionType === "dissolve";
    const overlapUs = isDissolveToNext
      ? Math.min(
          Math.round(targetDurUs * 0.45),
          Math.round(Math.max(0.3, Math.min(0.8, shot.seamTransitionSec ?? 0.5)) * US_PER_SEC),
        )
      : 0;
    cursorUs = Math.max(shotStartUs + 100_000, shotEndUs - overlapUs);
  }
  return out;
}

export type InternalVideoMatch = {
  segmentId: string;
  shot: Shot | null;
  afterStartMs: number;
  afterDurationMs: number;
  originalDurationMs?: number;
  afterSrcStartMs?: number;
  afterSrcDurationMs?: number;
};

export type InternalTextMatch = {
  segmentId: string;
  shotId: string | null;
  cueId: string | null;
  afterStartMs: number;
  afterDurationMs: number;
  afterText: string;
};
