import { randomUUID } from "node:crypto";
import { rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

type ExecStep = (
  bin: string,
  args: string[],
  opts?: { cwd?: string },
) => Promise<{ stdout: string; stderr: string }>;

/**
 * Offloads FFmpeg `-filter_complex` graphs into a temporary UTF-8 `-filter_complex_script` file
 * so long episodes (40–80+ shots with dozens of ducking windows / SFX events) never hit the
 * Windows `CreateProcess` 32,767-character command-line length ceiling.
 */
export async function runFfmpegWithFilterScript(params: {
  ffmpegPath: string;
  scratchDir?: string;
  beforeFilterArgs: string[];
  filterComplex: string;
  afterFilterArgs: string[];
  run: ExecStep;
  cwd?: string;
}): Promise<{ stdout: string; stderr: string }> {
  const baseDir = params.scratchDir ? path.resolve(params.scratchDir) : tmpdir();
  const scriptPath = path.join(baseDir, `.aivora-fc-${randomUUID().slice(0, 10)}.ffscript`);
  await writeFile(scriptPath, params.filterComplex, "utf8");
  try {
    return await params.run(
      params.ffmpegPath,
      [
        ...params.beforeFilterArgs,
        "-filter_complex_script",
        scriptPath,
        ...params.afterFilterArgs,
      ],
      params.cwd ? { cwd: params.cwd } : undefined,
    );
  } finally {
    await rm(scriptPath, { force: true }).catch(() => undefined);
  }
}
