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
 * Offloads FFmpeg `-filter_complex` graphs into a temporary UTF-8 script file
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
  await writeFile(scriptPath, params.filterComplex, { encoding: "utf8", flag: "wx" });
  // Long episode paths often share the scratch directory. Keep FFmpeg protocols
  // untouched and resolve ordinary files relative to the exact subprocess cwd.
  const inputs = params.beforeFilterArgs.map((arg, index, args) => {
    if (!params.cwd || args[index - 1] !== "-i" || !path.isAbsolute(arg)) return arg;
    const relative = path.relative(params.cwd, arg);
    if (!relative || relative.startsWith("-") || relative.includes(":")) return arg;
    return relative.length < arg.length ? relative : arg;
  });
  const execute = (option: string) =>
    params.run(
      params.ffmpegPath,
      [...inputs, option, scriptPath, ...params.afterFilterArgs],
      params.cwd ? { cwd: params.cwd } : undefined,
    );
  try {
    // Current builds read option values from files. Older builds support the
    // legacy spelling only. Never retry an encode error or a cancelled job.
    try {
      return await execute("-/filter_complex");
    } catch (error) {
      if (!(error instanceof Error) || !/Unrecognized option ['"]-?\/filter_complex['"]/.test(error.message)) {
        throw error;
      }
      return await execute("-filter_complex_script");
    }
  } finally {
    await rm(scriptPath, { force: true }).catch(() => undefined);
  }
}
