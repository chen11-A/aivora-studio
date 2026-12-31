import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { link, lstat, mkdtemp, open, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

export {
  TICKS_PER_SECOND as MEDIA_TICKS_PER_SECOND,
  AUDIO_SAMPLE_RATE as MEDIA_AUDIO_SAMPLE_RATE,
  ticksPerFrame as frameTicks,
  audioSampleAtOrAfterTick as sampleCeil,
} from "../timeline/time";
// Only ordinary local containers, not playlists/concat manifests/remote protocols.
export const LOCAL_INPUT_OPTIONS = [
  "-protocol_whitelist", "file",
  "-format_whitelist", "mov,matroska,webm,avi,wav,mp3,flac,ogg,mpegts,aac,png_pipe,jpeg_pipe",
] as const;

export function checkAbort(signal?: AbortSignal): void {
  if (signal?.aborted) throw new Error("媒体操作已取消");
}

/** Capture bounded metadata/errors, or stream line-based frame evidence. */
export async function runMedia(
  binary: string,
  args: readonly string[],
  signal?: AbortSignal,
  onLine?: (line: string) => void,
  onStderrLine?: (line: string) => void,
  cwd?: string,
): Promise<string> {
  checkAbort(signal);
  return await new Promise<string>((resolvePromise, reject) => {
    const executable = cwd && /[\\/]/.test(binary) ? resolve(binary) : binary;
    const child = spawn(executable, [...args], {
      cwd,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let stderrPending = "";
    let fault: Error | undefined;
    const cancel = () => {
      fault ??= new Error("媒体操作已取消");
      child.kill("SIGKILL");
    };
    signal?.addEventListener("abort", cancel, { once: true });
    if (signal?.aborted) cancel();
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (part: string) => {
      if (fault) return;
      try {
        stdout += part;
        if (onLine) {
          let i: number;
          while ((i = stdout.indexOf("\n")) >= 0) {
            const line = stdout.slice(0, i);
            stdout = stdout.slice(i + 1);
            onLine(line.endsWith("\r") ? line.slice(0,-1) : line);
          }
        }
        if (stdout.length > 2 * 1024 * 1024) {
          throw new Error("媒体探测返回过大");
        }
      } catch (error) {
        fault ??= error instanceof Error ? error : new Error(String(error));
        child.kill("SIGKILL");
      }
    });
    child.stderr.on("data", (part: string) => {
      stderr = (stderr + part).slice(-16 * 1024);
      if (fault || !onStderrLine) return;
      try {
        stderrPending += part;
        let i: number;
        while ((i = stderrPending.indexOf("\n")) >= 0) {
          const line=stderrPending.slice(0,i);
          onStderrLine(line.endsWith("\r")?line.slice(0,-1):line);
          stderrPending = stderrPending.slice(i + 1);
        }
        if (stderrPending.length > 2 * 1024 * 1024) throw new Error("媒体日志行过大");
      } catch (error) {
        fault ??= error instanceof Error ? error : new Error(String(error));
        child.kill("SIGKILL");
      }
    });
    child.on("error", (error) => { fault ??= error; });
    child.on("close", (code) => {
      signal?.removeEventListener("abort", cancel);
      if (fault) return reject(fault);
      if (code !== 0) return reject(new Error(`媒体工具失败（${code}）：${stderr}`));
      try {
        if (onLine && stdout) onLine(stdout.endsWith("\r")?stdout.slice(0,-1):stdout);
        if (onStderrLine && stderrPending) onStderrLine(stderrPending.endsWith("\r")?stderrPending.slice(0,-1):stderrPending);
        resolvePromise(onLine ? "" : stdout);
      } catch (error) {
        reject(error);
      }
    });
  });
}

export async function runMediaBuffer(
  binary: string,
  args: readonly string[],
  signal?: AbortSignal,
  maxBytes = 16 * 1024 * 1024,
): Promise<Buffer> {
  checkAbort(signal);
  return await new Promise<Buffer>((resolvePromise, reject) => {
    const child = spawn(binary, [...args], { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    const chunks: Buffer[] = [];
    let total = 0;
    let stderr = "";
    let fault: Error | undefined;
    const cancel = () => { fault ??= new Error("媒体操作已取消"); child.kill("SIGKILL"); };
    signal?.addEventListener("abort", cancel, { once: true });
    if (signal?.aborted) cancel();
    child.stdout.on("data", (chunk: Buffer) => {
      if (fault) return;
      total += chunk.length;
      if (total > maxBytes) {
        fault = new Error("媒体二进制输出超出内存上限");
        child.kill("SIGKILL");
        return;
      }
      chunks.push(chunk);
    });
    child.stderr.on("data", (part: Buffer) => { stderr = (stderr + part.toString("utf8")).slice(-16 * 1024); });
    child.on("error", (err) => { fault ??= err; });
    child.on("close", (code) => {
      signal?.removeEventListener("abort", cancel);
      if (fault) return reject(fault);
      if (code !== 0) return reject(new Error(`媒体工具失败（${code}）：${stderr}`));
      resolvePromise(Buffer.concat(chunks, total));
    });
  });
}

export async function fingerprint(
  path: string,
  signal?: AbortSignal,
): Promise<{ sha256: string; byteLength: number }> {
  checkAbort(signal);
  const hash = createHash("sha256");
  let byteLength = 0;
  for await (const part of createReadStream(path, { signal })) {
    const chunk = Buffer.from(part);
    hash.update(chunk);
    byteLength += chunk.length;
  }
  checkAbort(signal);
  return { sha256: hash.digest("hex"), byteLength };
}

export async function flushFile(path: string): Promise<void> {
  const file = await open(path, "r+");
  try {
    await file.sync();
  } finally {
    await file.close();
  }
}

/** FFmpeg 7 deprecated the old explicit script flag; newer builds removed it.
 * Inspect the selected executable's own help, not its filename or platform.
 * No retry of the actual render and no graph truncation. */
export async function filterGraphFileArgs(binary: string, script: string, signal?: AbortSignal): Promise<string[]> {
  let legacy = false, modern = false, complex = false;
  await runMedia(binary, ["-hide_banner", "-h", "full"], signal, line => {
    if (/^\s*-filter_complex(?:\s|$)/.test(line)) complex = true;
    if (/^\s*-filter_complex_script(?:\s|$)/.test(line)) {
      legacy = true;
      if (line.includes("-/filter_complex")) modern = true;
    }
  });
  if (!complex) throw new Error("本地 FFmpeg 未提供复杂滤镜图功能。");
  return [modern || !legacy ? "-/filter_complex" : "-filter_complex_script", script];
}

/** Publish only complete validated bytes; a pre-existing output never gets replaced. */
export async function publishNew(
  path: string,
  extension: string,
  signal: AbortSignal | undefined,
  produce: (temporary: string) => Promise<void>,
): Promise<void> {
  checkAbort(signal);
  const target = resolve(path);
  try {
    await lstat(target);
    throw new Error("输出文件已存在，请选择新路径");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const staging = await mkdtemp(join(dirname(target), ".aivora-media-"));
  try {
    const temporary = join(staging, "output" + extension);
    await produce(temporary);
    checkAbort(signal);
    await flushFile(temporary);
    checkAbort(signal);
    // Same-directory atomic no-clobber publication. Unsupported filesystems fail explicitly.
    await link(temporary, target);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}
