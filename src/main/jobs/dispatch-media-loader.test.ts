import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { probeFfmpegStatus, runMediaBinary } from "../media/ffmpeg-locator";
import { detectRasterImageMime } from "../providers/model-registry";
import { loadSingleReferenceImage } from "./dispatch-media-loader";

it("pins approved bytes across conversion and blocks a same-path replacement before any request", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "aivora-locked-image-")); mkdirSync(path.join(dir, "assets"));
  try {
    const ff = await probeFfmpegStatus(); expect(ff.ffmpegPath).toBeTruthy();
    const file = path.join(dir, "assets", "ref.png");
    await runMediaBinary(ff.ffmpegPath!, ["-hide_banner", "-nostdin", "-y", "-f", "lavfi", "-i", "testsrc2=size=128x128:rate=1", "-frames:v", "1", file]);
    const original = readFileSync(file), approved = createHash("sha256").update(original).digest("hex"), send = vi.fn();
    const dispatch = async () => { const image = await loadSingleReferenceImage(dir, "assets/ref.png", approved, { prepareBytes: async (bytes) => { expect(bytes.equals(original)).toBe(true); writeFileSync(file, Buffer.from("replaced")); return { base64: bytes.toString("base64"), mime: "image/png", compressed: false }; } }); send(image); };
    await expect(dispatch()).rejects.toThrow(/变化/); expect(send).not.toHaveBeenCalled();
    await expect(loadSingleReferenceImage(dir, "assets/ref.png", approved)).rejects.toThrow(/变化/);
    writeFileSync(file, original);
    await expect(loadSingleReferenceImage(dir, "assets/ref.png", null)).rejects.toThrow(/摘要/);
    const small = await loadSingleReferenceImage(dir, "assets/ref.png", approved); expect(Buffer.from(small.base64, "base64")).toEqual(original);
    const large = Buffer.concat([original, Buffer.alloc(4 * 1024 * 1024)]), largeSha = createHash("sha256").update(large).digest("hex"); writeFileSync(file, large);
    const converted = await loadSingleReferenceImage(dir, "assets/ref.png", largeSha);
    expect(converted.compressed).toBe(true); expect(converted.mime).toBe("image/jpeg");
    const output = Buffer.from(converted.base64, "base64"); expect(detectRasterImageMime(output)?.mime).toBe("image/jpeg"); expect(output.length).toBeLessThan(4 * 1024 * 1024);
    const jpeg = path.join(dir, "decoded.jpg"); writeFileSync(jpeg, output);
    await runMediaBinary(ff.ffmpegPath!, ["-hide_banner", "-nostdin", "-i", jpeg, "-frames:v", "1", "-f", "null", "-"]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}, 90000);
