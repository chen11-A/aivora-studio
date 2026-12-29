import { copyFile, lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { probeMedia, type MediaTools, type ResolveMedia } from "../media";
import { checkAbort, fingerprint, flushFile, LOCAL_INPUT_OPTIONS, runMedia } from "../media/process";
import {
  checkManifest, digestJson, MAX_EVIDENCE_BYTES, MAX_OBSERVATION_FRAMES, normalizeBasis,
  observationBasisDigest, SAMPLE_HEIGHT, SAMPLE_WIDTH,
  type EvidenceBody, type ObservationBasis, type ObservationFrame, type ObservationManifest, type ObservationTarget,
} from "./contracts";
export * from "./contracts";

const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
type Sample = { frameIndex: number; pts: string; firstPts: string; timeBase: string; sourceTick: number; tags: string[] };

async function validateSource(path: string, target: ObservationTarget, signal?: AbortSignal) {
  const stat = await lstat(path);
  if (!stat.isFile() || stat.size !== target.byteLength) throw new Error("观察素材已改变或不可用");
  const actual = await fingerprint(path, signal);
  if (actual.sha256 !== target.sha256 || actual.byteLength !== target.byteLength) throw new Error("观察素材摘要已改变");
}

async function sampleFrames(path: string, target: ObservationTarget, tools: MediaTools, signal?: AbortSignal) {
  const probe = await probeMedia(path, tools, signal);
  if (probe.kind !== "video" || !probe.video || target.sourceOutTick > probe.durationTick) {
    throw new Error("观察仅支持已验证的 CFR 视频及实际有效区间");
  }
  const streamIndex = probe.video.streamIndex;
  const metadata = JSON.parse(await runMedia(tools.ffprobePath, [
    "-v", "error", ...LOCAL_INPUT_OPTIONS, "-select_streams", String(streamIndex),
    "-show_streams", "-show_entries", "stream=time_base", "-of", "json", path,
  ], signal)) as { streams?: { time_base?: string }[] };
  const timeBase = metadata.streams?.[0]?.time_base;
  if (!timeBase || !/^\d+\/\d+$/.test(timeBase)) throw new Error("观察素材缺少实际时间基");
  const [num, den] = timeBase.split("/").map(BigInt);
  if (!num || !den) throw new Error("观察素材时间基无效");
  const baseNum = num * 240000n;
  const inBound = BigInt(target.sourceInTick) * den;
  const outBound = BigInt(target.sourceOutTick) * den;
  const desired = [{ tag: "middle", tick: BigInt(target.sourceInTick) * den + (outBound - inBound) / 2n },
    ...(target.keyTicks ?? []).map(t => ({ tag: "key:" + t, tick: BigInt(t) * den }))];
  const nearest = new Map<string, { distance: bigint; sample: Sample }>();
  let count = 0;
  let firstPts: bigint | undefined;
  let previous: bigint | undefined;
  let first: Sample | undefined;
  let tail: Sample | undefined;
  await runMedia(tools.ffprobePath, [
    "-v", "error", ...LOCAL_INPUT_OPTIONS, "-select_streams", String(streamIndex),
    "-show_frames", "-show_entries", "frame=best_effort_timestamp", "-of", "compact=p=0:nk=0", path,
  ], signal, line => {
    const match = /(?:^|\|)best_effort_timestamp=([^|\r]+)/.exec(line);
    if (!match) return;
    if (!/^-?\d+$/.test(match[1]!)) throw new Error("观察素材缺少实际帧时间戳");
    const pts = BigInt(match[1]!);
    firstPts ??= pts;
    if (previous !== undefined && previous >= pts) throw new Error("观察素材帧时间戳无效");
    previous = pts;
    const index = count++;
    const relative = (pts - firstPts) * baseNum;
    if (relative < inBound || relative >= outBound) return;
    const sample: Sample = { frameIndex: index, pts: pts.toString(), firstPts: firstPts.toString(),
      timeBase, sourceTick: Number(relative / den), tags: [] };
    first ??= sample;
    tail = sample;
    for (const goal of desired) {
      const offset = relative - goal.tick;
      const distance = offset < 0n ? -offset : offset;
      const old = nearest.get(goal.tag);
      if (!old || distance < old.distance) nearest.set(goal.tag, { distance, sample });
    }
  });
  if (!first || !tail || count !== probe.video.frameCount) throw new Error("批准区间内没有可验证的采样帧");
  const picked = new Map<number, Sample>();
  function add(sample: Sample, tag: string) {
    const old = picked.get(sample.frameIndex);
    if (old) { if (!old.tags.includes(tag)) old.tags.push(tag); }
    else picked.set(sample.frameIndex, { ...sample, tags: [tag] });
  }
  add(first, "start");
  for (const goal of desired) add(nearest.get(goal.tag)!.sample, goal.tag);
  add(tail, "tail");
  return { streamIndex, samples: [...picked.values()].sort((a, b) => a.frameIndex - b.frameIndex) };
}

async function verifyStill(path: string, format: "png_pipe" | "jpeg_pipe", width: number, height: number,
  tools: MediaTools, signal?: AbortSignal) {
  // Explicit single-image demuxer: default image2 discovery differs by FFmpeg/platform.
  const result = JSON.parse(await runMedia(tools.ffprobePath, [
    "-v", "error", "-protocol_whitelist", "file", "-f", format, "-show_streams", "-of", "json", path,
  ], signal)) as { streams?: { codec_type?: string; codec_name?: string; width?: number; height?: number }[] };
  const stream = result.streams?.[0];
  if (result.streams?.length !== 1 || stream?.codec_type !== "video" ||
      stream.codec_name !== (format === "png_pipe" ? "png" : "mjpeg") ||
      stream.width !== width || stream.height !== height) throw new Error("观察图像解码格式或尺寸不一致");
}

const scale = `scale=${SAMPLE_WIDTH}:${SAMPLE_HEIGHT}:force_original_aspect_ratio=decrease,pad=${SAMPLE_WIDTH}:${SAMPLE_HEIGHT}:(ow-iw)/2:(oh-ih)/2:black,setsar=1,format=rgb24`;

export async function createObservationEvidence(basisValue: ObservationBasis, resolveAsset: ResolveMedia,
  outputDirectory: string, tools: MediaTools, signal?: AbortSignal): Promise<ObservationManifest> {
  // Snapshot user-approved target list before awaiting any work. No live engine selection is modified.
  const basis = normalizeBasis(basisValue);
  const destination = resolve(outputDirectory);
  try {
    await lstat(destination);
    throw new Error("观察证据目录已存在");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  checkAbort(signal);
  const temporary = await mkdtemp(join(dirname(destination), ".aivora-observe-"));
  let created = false;
  try {
    const frames: ObservationFrame[] = [];
    const sources: { path: string; target: ObservationTarget }[] = [];
    for (const [targetIndex, target] of basis.targets.entries()) {
      checkAbort(signal);
      const path = await realpath(resolve(await resolveAsset(target.assetId)));
      await validateSource(path, target, signal);
      // Verify the private copy before decoding; eventual asset replacement cannot substitute pixels.
      const snapshot = join(temporary, "source-" + targetIndex);
      await copyFile(path, snapshot, constants.COPYFILE_EXCL);
      await validateSource(snapshot, target, signal);
      const { streamIndex, samples } = await sampleFrames(snapshot, target, tools, signal);
      for (const sample of samples) {
        const id = "frame-" + String(frames.length + 1).padStart(2, "0");
        const fileName = id + ".png";
        const framePath = join(temporary, fileName);
        await runMedia(tools.ffmpegPath, [
          "-hide_banner", "-loglevel", "error", "-nostdin", ...LOCAL_INPUT_OPTIONS, "-i", snapshot,
          "-map", "0:" + streamIndex, "-vf", `select=eq(n\\,${sample.frameIndex}),${scale}`,
          "-frames:v", "1", "-an", "-sn", "-dn", "-c:v", "png", "-threads", "1", "-f", "image2", framePath,
        ], signal);
        await verifyStill(framePath, "png_pipe", SAMPLE_WIDTH, SAMPLE_HEIGHT, tools, signal);
        const bytes = await fingerprint(framePath, signal);
        frames.push({ ...sample, id, fileName, targetIndex, ...bytes });
      }
      sources.push({ path, target });
    }
    if (frames.length > MAX_OBSERVATION_FRAMES) throw new Error("观察帧数量超出限制");
    const rows = Math.ceil(frames.length / 3);
    const sheetName = "contact-sheet.jpg";
    const sheetPath = join(temporary, sheetName);
    await runMedia(tools.ffmpegPath, [
      "-hide_banner", "-loglevel", "error", "-nostdin", "-f", "image2", "-framerate", "1",
      "-protocol_whitelist", "file", "-start_number", "1", "-i", join(temporary, "frame-%02d.png"),
      "-vf", `tile=3x${rows}:nb_frames=${frames.length}:padding=0:margin=0:color=black`,
      "-frames:v", "1", "-an", "-sn", "-dn", "-c:v", "mjpeg", "-q:v", "2", "-threads", "1", "-f", "image2", sheetPath,
    ], signal);
    await verifyStill(sheetPath, "jpeg_pipe", SAMPLE_WIDTH * 3, SAMPLE_HEIGHT * rows, tools, signal);
    for (const source of sources) await validateSource(source.path, source.target, signal);
    const body: EvidenceBody = { version: 1, basis, basisDigest: observationBasisDigest(basis), frames,
      sheet: { fileName: sheetName, ...await fingerprint(sheetPath, signal), columns: 3, rows,
        tileWidth: SAMPLE_WIDTH, tileHeight: SAMPLE_HEIGHT } };
    const manifest = checkManifest({ ...body, evidenceDigest: digestJson(body) });
    checkAbort(signal);
    // Exclusive directory ownership, manifest last. Partial/missing manifest is never usable.
    await mkdir(destination);
    created = true;
    for (const evidence of [...frames, manifest.sheet]) {
      checkAbort(signal);
      const targetPath = join(destination, evidence.fileName);
      await copyFile(join(temporary, evidence.fileName), targetPath, constants.COPYFILE_EXCL);
      await flushFile(targetPath);
    }
    checkAbort(signal);
    const manifestPath = join(destination, "manifest.json");
    await writeFile(manifestPath, JSON.stringify(manifest, null, 2), { flag: "wx" });
    await flushFile(manifestPath);
    checkAbort(signal);
    return manifest;
  } catch (error) {
    if (created) await rm(destination, { recursive: true, force: true });
    throw error;
  } finally { await rm(temporary, { recursive: true, force: true }); }
}

export type EvidenceApproval = {
  projectId: string; basisDigest: string; evidenceDigest: string;
  selection: { kind: "sheet" } | { kind: "frames"; frameIds: string[] };
};
export type ApprovedEvidenceImage = {
  id: string; mimeType: "image/png" | "image/jpeg"; sha256: string; bytes: Buffer;
};

async function boundedRead(path: string, maximum: number, signal?: AbortSignal) {
  checkAbort(signal);
  const info = await lstat(path);
  if (!info.isFile() || info.size > maximum) throw new Error("观察证据文件无效或超限");
  const bytes = await readFile(path, { signal });
  if (bytes.length > maximum) throw new Error("观察证据文件超限");
  return bytes;
}
export async function readObservationManifest(bundleDirectory: string, signal?: AbortSignal): Promise<ObservationManifest> {
  const directory = await realpath(resolve(bundleDirectory));
  return checkManifest(JSON.parse((await boundedRead(join(directory, "manifest.json"), 128 * 1024, signal)).toString("utf8")));
}

/** Explicit digest/selection binding, not a provider dispatch or proof of account/budget authorization.
 * The backend caller must verify actual user consent before creating approval; no paths in image payloads.
 */
export async function readApprovedObservationEvidence(bundleDirectory: string, approval: EvidenceApproval,
  currentBasis: ObservationBasis | (() => ObservationBasis), signal?: AbortSignal): Promise<{ basisDigest: string; evidenceDigest: string; images: ApprovedEvidenceImage[] }> {
  const fixed = structuredClone(approval);
  const currentDigest = () => observationBasisDigest(typeof currentBasis === "function" ? currentBasis() : currentBasis);
  const directory = await realpath(resolve(bundleDirectory));
  const manifest = await readObservationManifest(directory, signal);
  if (fixed.projectId !== manifest.basis.projectId || fixed.basisDigest !== manifest.basisDigest ||
      fixed.evidenceDigest !== manifest.evidenceDigest || currentDigest() !== manifest.basisDigest) {
    throw new Error("观察发送依据过期或未批准");
  }
  const selected = fixed.selection.kind === "sheet"
    ? [{ id: "sheet", ...manifest.sheet, mimeType: "image/jpeg" as const }]
    : fixed.selection.kind === "frames" && Array.isArray(fixed.selection.frameIds) &&
      fixed.selection.frameIds.length > 0 && fixed.selection.frameIds.length <= MAX_OBSERVATION_FRAMES &&
      new Set(fixed.selection.frameIds).size === fixed.selection.frameIds.length
      ? fixed.selection.frameIds.map(id => {
        const frame = manifest.frames.find(f => f.id === id);
        if (!frame) throw new Error("帧不属于用户批准的观察依据");
        return { ...frame, mimeType: "image/png" as const };
      }) : (() => { throw new Error("观察发送选择不明确"); })();
  const images: ApprovedEvidenceImage[] = [];
  let size = 0;
  for (const selectedFile of selected) {
    const bytes = await boundedRead(join(directory, selectedFile.fileName), MAX_EVIDENCE_BYTES - size, signal);
    if (bytes.length !== selectedFile.byteLength || sha(bytes) !== selectedFile.sha256) throw new Error("观察文件摘要已改变");
    size += bytes.length;
    images.push({ id: selectedFile.id, mimeType: selectedFile.mimeType, sha256: selectedFile.sha256, bytes });
  }
  checkAbort(signal);
  if (currentDigest() !== manifest.basisDigest) throw new Error("观察发送依据过期");
  return { basisDigest: manifest.basisDigest, evidenceDigest: manifest.evidenceDigest, images };
}
