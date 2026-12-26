import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { probeFfmpegStatus, runMediaBinary } from "../media/ffmpeg-locator";
import { downloadVerifiedRemoteMp4, saveAndVerifyMp4Bytes } from "./video-task-runtime";

const root = mkdtempSync(path.join(tmpdir(), "aivora-return-cache-"));
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
let original: Buffer;
let alternate: Buffer;

beforeAll(async () => {
  const tools = await probeFfmpegStatus();
  if (!tools.ffmpegPath || !tools.ffprobePath) throw new Error(tools.message);
  const clip = async (color: string) => {
    const file = path.join(root, color + ".mp4");
    await runMediaBinary(tools.ffmpegPath!, [
      "-nostdin", "-v", "error", "-f", "lavfi", "-i", "color=c=" + color + ":s=160x90:r=30:d=1",
      "-an", "-c:v", "libx264", "-pix_fmt", "yuv420p", file,
    ]);
    return readFileSync(file);
  };
  const red = await clip("red"), blue = await clip("blue");
  // A legal MP4 free box keeps both streams valid and exactly the same byte length.
  const pad = (bytes: Buffer) => {
    const free = Buffer.alloc(Math.max(red.length, blue.length) + 8 - bytes.length);
    free.writeUInt32BE(free.length);
    free.write("free", 4, "ascii");
    return Buffer.concat([bytes, free]);
  };
  original = pad(red);
  alternate = pad(blue);
  expect(original.length).toBe(alternate.length);
  expect(digest(original)).not.toBe(digest(alternate));
  for (const [color, bytes] of [["red", original], ["blue", alternate]] as const) {
    const file = path.join(root, color + "-padded.mp4");
    writeFileSync(file, bytes);
    const { stdout } = await runMediaBinary(tools.ffprobePath, [
      "-v", "error", "-count_frames", "-select_streams", "v:0", "-show_entries", "stream=nb_read_frames", "-of", "json", file,
    ]);
    expect(JSON.parse(stdout).streams[0].nb_read_frames).toBe("30");
  }
}, 30_000);

afterAll(() => rmSync(root, { recursive: true, force: true }));

function fixture(mode: "buffer" | "stream") {
  const projectDir = mkdtempSync(path.join(root, mode + "-"));
  const filename = digest(original).slice(0, 16) + ".mp4";
  const target = path.join(projectDir, "assets", filename);
  const get = vi.fn<typeof fetch>(async (_url, init) => {
    expect(init?.method).toBe("GET");
    return new Response(new Uint8Array(original));
  });
  const save = () => mode === "stream"
    ? downloadVerifiedRemoteMp4({ projectDir, url: "https://local.invalid/media" }, get)
    : saveAndVerifyMp4Bytes({ projectDir, bytes: original });
  return { save, filename, target, get };
}

for (const mode of ["buffer", "stream"] as const) {
  it(mode + " verifies first publication, concurrent identical writers and subsequent reuse", async () => {
    const { save, filename, target, get } = fixture(mode);
    const pair = await Promise.all([save(), save()]);
    for (const result of [...pair, await save()]) {
      expect(result).toEqual({ mediaPath: "assets/" + filename, mediaSha256: digest(original) });
      expect(digest(readFileSync(target))).toBe(result.mediaSha256);
    }
    expect(readdirSync(path.dirname(target))).toEqual([filename]);
    expect(get).toHaveBeenCalledTimes(mode === "stream" ? 3 : 0);
  });

  it(mode + " refuses substituted playable, short and empty destinations without touching them", async () => {
    const { save, filename, target, get } = fixture(mode);
    await save();
    for (const other of [alternate, Buffer.from("other"), Buffer.alloc(0)]) {
      writeFileSync(target, other);
      await expect(save()).rejects.toThrow("未覆盖原文件");
      expect(readFileSync(target)).toEqual(other);
      expect(readdirSync(path.dirname(target))).toEqual([filename]);
    }
    expect(get).toHaveBeenCalledTimes(mode === "stream" ? 4 : 0);
  });
}
