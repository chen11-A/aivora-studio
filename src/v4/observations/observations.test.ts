import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, afterAll, describe, expect, it } from "vitest";
import type { MediaTools } from "../media";
import { fingerprint } from "../media/process";
import {
  createObservationEvidence, readApprovedObservationEvidence, readObservationManifest, recordObservation,
  type ObservationBasis, type ObservationManifest, type ObservationResponse, type ObservationTarget,
} from ".";

const tools: MediaTools = { ffmpegPath: process.env.AIVORA_V4_FFMPEG ?? "ffmpeg", ffprobePath: process.env.AIVORA_V4_FFPROBE ?? "ffprobe" };
const T = 240000;
let directory: string, aPath: string, bPath: string;
let a: ObservationTarget, b: ObservationTarget;
function ff(args: string[]) {
  return execFileSync(tools.ffmpegPath, ["-hide_banner", "-loglevel", "error", ...args], { maxBuffer: 8 * 1024 * 1024 });
}
function makeClip(path: string, colors: string[]) {
  const input = colors.flatMap(color => ["-f", "lavfi", "-i", `color=c=${color}:s=160x90:r=10:d=0.3`]);
  const length = colors.length * .3;
  ff([...input, "-f", "lavfi", "-i", `sine=frequency=700:sample_rate=48000:duration=${length}`,
    "-filter_complex", colors.map((_, i) => `[${i}:v]`).join("") + `concat=n=${colors.length}:v=1:a=0,setsar=1,setpts=PTS+0.2/TB[v]`,
    "-map", "[v]", "-map", `${colors.length}:a`, "-fps_mode", "passthrough", "-c:v", "libx264", "-threads", "1", "-pix_fmt", "yuv420p", "-c:a", "aac", path]);
}
function pixel(path: string, x = 160, y = 90) {
  const data = ff(["-i", path, "-vf", `crop=2:2:${x}:${y},scale=1:1,format=rgb24`, "-frames:v", "1", "-f", "rawvideo", "-"]);
  expect(data).toHaveLength(3);
  return [...data];
}
function dominant(path: string, channel: number, x?: number, y?: number) {
  const rgb = pixel(path, x, y);
  expect(rgb[channel]!).toBeGreaterThan(100);
  expect(rgb[channel]!).toBeGreaterThan(rgb[(channel + 1) % 3]! + 50);
  expect(rgb[channel]!).toBeGreaterThan(rgb[(channel + 2) % 3]! + 50);
}
const resolver = (id: string) => id === "asset-a" ? aPath : bPath;
function basis(): ObservationBasis {
  return { projectId: "p", revision: 17, purpose: "comparison", targets: [a, b] };
}
function observation(manifest: ObservationManifest): ObservationResponse {
  return { evidenceDigest: manifest.evidenceDigest, basisDigest: manifest.basisDigest,
    observer: { kind: "vlm", modelId: "synthetic-model", modelVersion: "fixture-v1", responseId: "fixture-response" },
    findings: [{ kind: "fact", text: "检验报告：颜色不同。", frameIds: [manifest.frames[0]!.id], confidence: 0.7 },
      { kind: "suggestion", text: "需要人工核对后再改动作。", frameIds: [manifest.frames.at(-1)!.id], confidence: 0.5 }] };
}
beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "v4-observation-"));
  aPath = join(directory, "a.mp4");
  bPath = join(directory, "b.mp4");
  makeClip(aPath, ["red", "green", "blue"]); makeClip(bPath, ["blue", "red", "green"]);
  a = { takeId: "take-a", shotId: "shot", assetId: "asset-a", role: "adopted",
    ...await fingerprint(aPath), sourceInTick: T / 5, sourceOutTick: T * .8, keyTicks: [T * .35] };
  b = { takeId: "take-b", shotId: "shot", assetId: "asset-b", role: "alternate",
    ...await fingerprint(bPath), sourceInTick: T / 5, sourceOutTick: T * .8 };
}, 30000);
afterAll(async () => { if (directory) await rm(directory, { recursive: true, force: true }); });

describe("Phase3 actual visual observation evidence", () => {
  it("decodes approved source-relative frames and an A/B contact sheet with actual PTS and no audio", async () => {
    const output = join(directory, "comparison");
    const manifest = await createObservationEvidence(basis(), resolver, output, tools);
    expect(await readObservationManifest(output)).toEqual(manifest);
    expect(manifest.frames.filter(f => f.targetIndex === 0).map(f => [f.frameIndex, f.sourceTick])).toEqual([[2, .2*T], [3, .3*T], [5, .5*T], [7, .7*T]]);
    expect(manifest.frames.filter(f => f.targetIndex === 1).map(f => f.frameIndex)).toEqual([2, 5, 7]);
    expect(manifest.frames.every(f => BigInt(f.pts) > BigInt(f.firstPts))).toBe(true);
    const aa = manifest.frames.filter(f => f.targetIndex === 0);
    dominant(join(output, aa[0]!.fileName), 0);
    dominant(join(output, aa[1]!.fileName), 1);
    dominant(join(output, aa[2]!.fileName), 1);
    dominant(join(output, aa[3]!.fileName), 2);
    const bb = manifest.frames.filter(f => f.targetIndex === 1);
    dominant(join(output, bb[0]!.fileName), 2);
    dominant(join(output, bb[1]!.fileName), 0);
    dominant(join(output, bb[2]!.fileName), 1);
    const sheet = join(output, manifest.sheet.fileName);
    dominant(sheet, 0, 160, 90); // first tile
    dominant(sheet, 2, 160, 270); // tail of take A, first tile second row
    for (const filename of [...manifest.frames.map(f => f.fileName), manifest.sheet.fileName]) {
      const probe = JSON.parse(execFileSync(tools.ffprobePath, ["-v", "error", "-f",
        filename.endsWith(".png") ? "png_pipe" : "jpeg_pipe", "-show_streams", "-of", "json", join(output, filename)],
        { encoding: "utf8" })) as { streams: { codec_type: string }[] };
      expect(probe.streams).toHaveLength(1);
      expect(probe.streams[0]!.codec_type).toBe("video");
    }
    expect((await fingerprint(aPath)).sha256).toBe(a.sha256);
    expect((await fingerprint(bPath)).sha256).toBe(b.sha256);
    await expect(createObservationEvidence(basis(), resolver, output, tools)).rejects.toThrow();
    expect(await readObservationManifest(output)).toEqual(manifest);
  }, 60000);

  it("captures both sides of a seam and rejects stale, unapproved, tampered and cancelled evidence use", async () => {
    const adjacent: ObservationBasis = { projectId: "p", revision: 18, purpose: "seam",
      targets: [{ ...a, role: "previous" }, { ...b, role: "next", shotId: "next-shot" }] };
    const output = join(directory, "seam");
    const manifest = await createObservationEvidence(adjacent, resolver, output, tools);
    const tail = manifest.frames.filter(f => f.targetIndex === 0).at(-1)!;
    const head = manifest.frames.find(f => f.targetIndex === 1)!;
    expect(tail.tags).toContain("tail"); expect(head.tags).toContain("start");
    const approve = { projectId: "p", basisDigest: manifest.basisDigest, evidenceDigest: manifest.evidenceDigest,
      selection: { kind: "frames" as const, frameIds: [tail.id, head.id] } };
    const result = await readApprovedObservationEvidence(output, approve, adjacent);
    expect(result.images.map(i => i.id)).toEqual([tail.id, head.id]);
    expect(result.images[0]!.bytes).toEqual(await readFile(join(output, tail.fileName)));
    expect(JSON.stringify(result.images.map(({ bytes: _bytes, ...rest }) => rest))).not.toContain(directory);
    const sentSheet = await readApprovedObservationEvidence(output, { ...approve, selection: { kind: "sheet" } }, adjacent);
    expect(sentSheet.images).toHaveLength(1);
    expect(sentSheet.images[0]!.mimeType).toBe("image/jpeg");
    const legacy = observation(manifest);
    expect(recordObservation(manifest, legacy, adjacent).status).toBe("current");
    const approvedObserver = { ...legacy.observer, approvedFrameIds: [tail.id, head.id] } as ObservationResponse["observer"];
    const empty = { ...legacy, observer: approvedObserver, findings: [] };
    expect(recordObservation(manifest, { ...empty, outcome: "no-reportable-findings" }, adjacent)).toMatchObject({
      outcome: "no-reportable-findings", findings: [], evidenceOnly: true, status: "current",
    });
    const partial = { ...empty, observer: { ...approvedObserver, approvedFrameIds: [tail.id] } as ObservationResponse["observer"] };
    expect(recordObservation(manifest, { ...partial, outcome: "insufficient-evidence" }, adjacent).outcome).toBe("insufficient-evidence");
    expect(() => recordObservation(manifest, { ...partial, outcome: "no-reportable-findings" }, adjacent)).toThrow("批准范围");
    expect(() => recordObservation(manifest, empty, adjacent)).toThrow("发现数量");
    expect(() => recordObservation(manifest, { ...empty, outcome: "findings" }, adjacent)).toThrow("发现数量");
    expect(() => recordObservation(manifest, { ...legacy, observer: approvedObserver, outcome: "insufficient-evidence" }, adjacent)).toThrow("发现数量");
    expect(() => recordObservation(manifest, { ...empty, observer: { kind: "human", observerId: "local" } }, adjacent)).toThrow("发现数量");
    const refChanged = { ...adjacent, targets: [{ ...adjacent.targets[0]!, referenceDigest: "f".repeat(64) }, adjacent.targets[1]!] };
    expect(recordObservation(manifest, observation(manifest), refChanged).status).toBe("stale");
    await expect(readApprovedObservationEvidence(output, approve, refChanged)).rejects.toThrow("过期");
    const changed = { ...adjacent, revision: 19, targets: [{ ...adjacent.targets[0]!, takeId: "changed-take" }, adjacent.targets[1]!] };
    const late = recordObservation(manifest, observation(manifest), changed);
    expect(late.status).toBe("stale"); expect(late.evidenceOnly).toBe(true);
    expect(late.findings).toHaveLength(2);
    await expect(readApprovedObservationEvidence(output, approve, changed)).rejects.toThrow("过期");
    let reads = 0;
    await expect(readApprovedObservationEvidence(output, approve, () => reads++ === 0 ? adjacent : changed)).rejects.toThrow("过期");
    await expect(readApprovedObservationEvidence(output, { ...approve, selection: { kind: "frames", frameIds: ["frame-99"] } }, adjacent)).rejects.toThrow();
    expect(() => recordObservation(manifest, { ...observation(manifest), evidenceDigest: "0".repeat(64) }, adjacent)).toThrow();
    const controller = new AbortController(); controller.abort();
    expect(() => recordObservation(manifest, observation(manifest), adjacent, controller.signal)).toThrow("取消");
    await expect(readApprovedObservationEvidence(output, approve, adjacent, controller.signal)).rejects.toThrow();
    const path = join(output, tail.fileName);
    const original = await readFile(path); original[20] = original[20]! ^ 1;
    await writeFile(path, original);
    await expect(readApprovedObservationEvidence(output, approve, adjacent)).rejects.toThrow("摘要");
  }, 60000);

  it("never publishes an altered source or cancelled operation", async () => {
    const output = join(directory, "cancelled");
    const controller = new AbortController();
    await expect(createObservationEvidence(basis(), () => { controller.abort(); return aPath; }, output, tools, controller.signal)).rejects.toThrow();
    await expect(stat(output)).rejects.toMatchObject({ code: "ENOENT" });
    const tampered = join(directory, "tampered.mp4");
    const alteredBytes = await readFile(aPath); alteredBytes[alteredBytes.length - 1] = alteredBytes.at(-1)! ^ 1;
    await writeFile(tampered, alteredBytes);
    expect((await stat(tampered)).size).toBe(a.byteLength);
    const output2 = join(directory, "changed-source");
    await expect(createObservationEvidence(basis(), () => tampered, output2, tools)).rejects.toThrow("摘要已改变");
    await expect(stat(output2)).rejects.toMatchObject({ code: "ENOENT" });
  });
});
