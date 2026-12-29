import { createHash } from "node:crypto";
import { canonicalJson, detached } from "../core/json";

export function sourceHash(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}
export function storyDigest(value: unknown): string { return sourceHash(canonicalJson(value)); }

export interface SourceChunk {
  id: string;
  start: number;
  end: number;
  sha256: string;
  headingHint?: string;
}
export interface SourceManifest {
  scriptRevision: string;
  sourceHash: string;
  text: string;
  chunks: SourceChunk[];
}
export interface SegmentationScope {
  scriptRevision: string;
  sourceHash: string;
  approvalId: string;
}
export interface ApprovedSegmentation extends SourceManifest {
  scope: SegmentationScope;
}

export function validBoundary(text: string, offset: number): boolean {
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > text.length) return false;
  if (offset === 0 || offset === text.length) return true;
  const a = text.charCodeAt(offset - 1), b = text.charCodeAt(offset);
  return !(a >= 0xd800 && a <= 0xdbff && b >= 0xdc00 && b <= 0xdfff) &&
    !(text[offset - 1] === "\r" && text[offset] === "\n");
}

function hints(text: string): { offset: number; title: string }[] {
  // These are layout hints, never a claim that a narrative scene or episode was inferred.
  return [...text.matchAll(/^(?:[ \t]*#{1,6}[ \t]+[^\r\n]+|[ \t]*第[^\s\r\n]{1,12}[章回幕场集][^\r\n]*|[ \t]*(?:场景|场次|SCENE|CHAPTER)[ \t]+[^\r\n]+)$/gimu)]
    .map((match) => ({ offset: match.index!, title: match[0].trim() }));
}

/** Preserve all text exactly, including CRLF, empty lines, emoji and unpunctuated tail. */
export function segmentSource(input: {
  text: string; scriptRevision: string; maxChunkCodeUnits?: number; boundaries?: readonly number[];
}): SourceManifest {
  const { text, scriptRevision } = input;
  if (typeof text !== "string" || !text.trim() || typeof scriptRevision !== "string" || !scriptRevision.trim()) throw new Error("剧本原文或修订为空。");
  const max = input.maxChunkCodeUnits ?? 10_000;
  if (!Number.isSafeInteger(max) || max < 2) throw new Error("原文分块预算无效。");
  const headings = hints(text);
  const chunks: SourceChunk[] = [];
  const hash = sourceHash(text);
  const explicit = input.boundaries;
  if (explicit && (!explicit.length || explicit.at(-1) !== text.length)) throw new Error("自定义分块必须覆盖原文末尾。");
  let start = 0;
  let headingIndex = 0;
  for (let index = 0; start < text.length; index++) {
    while (headingIndex + 1 < headings.length && headings[headingIndex + 1]!.offset <= start) headingIndex++;
    let end = explicit?.[index] ?? Math.min(start + max, text.length);
    if (!explicit && end < text.length) {
      // Prefer the next visible heading, then nearest line/sentence break. A very long
      // unpunctuated passage gets a code-point-safe cut, not a truncated prompt.
      const nextHeading = headings.find((item) => item.offset > start && item.offset <= end && Boolean(text.slice(start, item.offset).trim()));
      if (nextHeading) end = nextHeading.offset;
      else {
        const minimum = start + Math.floor((end - start) / 2);
        for (let cursor = end; cursor > minimum; cursor--) {
          if (validBoundary(text, cursor) && /[\n。！？.!?；;…]/u.test(text[cursor - 1]!)) { end = cursor; break; }
        }
      }
      while (end > start && !validBoundary(text, end)) end--;
    } else if (!explicit) {
      const nextHeading = headings.find((item) => item.offset > start && item.offset < end && Boolean(text.slice(start, item.offset).trim()));
      if (nextHeading) end = nextHeading.offset;
    }
    if (!validBoundary(text, end) || end <= start || (explicit && explicit[index] === undefined)) throw new Error("原文分块边界重复、越界或切断字符。");
    const chunk: SourceChunk = { id: `segment-${start}-${end}-${hash.slice(0, 12)}`, start, end, sha256: sourceHash(text.slice(start, end)) };
    const heading = headings[headingIndex];
    if (heading && heading.offset <= start) chunk.headingHint = heading.title;
    chunks.push(chunk);
    start = end;
  }
  if (explicit && chunks.length !== explicit.length) throw new Error("自定义分块包含原文末尾之后的边界。");
  return { scriptRevision, sourceHash: hash, text, chunks };
}

function validateManifest(manifest: SourceManifest): void {
  if (sourceHash(manifest.text) !== manifest.sourceHash) throw new Error("原文摘要已变化。");
  let cursor = 0;
  const ids = new Set<string>();
  for (const chunk of manifest.chunks) {
    if (chunk.start !== cursor || chunk.end <= chunk.start || !validBoundary(manifest.text, chunk.end) ||
        ids.has(chunk.id) || chunk.sha256 !== sourceHash(manifest.text.slice(chunk.start, chunk.end))) {
      throw new Error("原文分块顺序、边界或摘要无效。");
    }
    ids.add(chunk.id);
    cursor = chunk.end;
  }
  if (cursor !== manifest.text.length) throw new Error("原文分块未覆盖完整原文。");
}

/** User confirms only these segmentation boundaries; not a remote upload or generation approval. */
export function approveSegmentation(manifest: SourceManifest, confirmation: {
  sourceHash: string; chunkIds: readonly string[];
}): ApprovedSegmentation {
  validateManifest(manifest);
  if (confirmation.sourceHash !== manifest.sourceHash ||
      canonicalJson(confirmation.chunkIds) !== canonicalJson(manifest.chunks.map((chunk) => chunk.id))) {
    throw new Error("用户确认的原文分块已变化。");
  }
  const copy = detached(manifest);
  const scope = { scriptRevision: copy.scriptRevision, sourceHash: copy.sourceHash,
    approvalId: storyDigest([copy.scriptRevision, copy.sourceHash, copy.chunks]) };
  return { ...copy, scope };
}
export function assertApproved(source: ApprovedSegmentation): void {
  validateManifest(source);
  if (source.scope.scriptRevision !== source.scriptRevision || source.scope.sourceHash !== source.sourceHash ||
      source.scope.approvalId !== storyDigest([source.scriptRevision, source.sourceHash, source.chunks])) {
    throw new Error("原文分块确认已失效。");
  }
}
