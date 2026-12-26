import { readdirSync, readFileSync, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { createRequire } from "node:module";
import { analyzeRuntimeDependencies } from "./check-runtime-deps.mjs";

const require = createRequire(import.meta.url);
const failures = [];
const run = (cmd, args) => execFileSync(cmd, args, { encoding: "utf8", windowsHide: true }).trim();
const bundled = join("resources", "media", process.platform === "win32" ? "ffmpeg.exe" : "ffmpeg");
const ffmpeg = process.env.AIVORA_FFMPEG_PATH || (existsSync(bundled) ? bundled : "ffmpeg");
console.log(JSON.stringify({
  commit: run("git", ["rev-parse", "HEAD"]),
  node: process.version, electron: require("electron/package.json").version,
  ffmpeg: run(ffmpeg, ["-version"]).split("\n")[0],
}));
for (const [variable, file] of [
  ["AIVORA_FLOW_AUDIO_FIXTURE", "flow-audio-continuity"],
  ["AIVORA_TRIM_MIGRATION_BASELINE", "trim-speech-boundary (legacy v4 cache)"],
]) {
  if (!process.env[variable]) console.log("Optional fixture unavailable:", file, variable);
}
for (const dir of ["src", "scripts", "colab"]) {
  for (const relative of readdirSync(dir, { recursive: true })) {
    if (!/\.(?:[mc]?[jt]sx?|css|py)$/.test(relative) || /\.(?:spec|test)\.|__fixtures__/.test(relative)) continue;
    const file = join(dir, relative);
    const lines = readFileSync(file, "utf8").replace(/\r?\n$/, "").split("\n").length;
    if (lines > 500) failures.push(file + " exceeds 500 lines: " + lines);
  }
}
if (!process.argv.includes("--source-only")) {
  const report = analyzeRuntimeDependencies({ rootDir: process.cwd() });
  failures.push(...report.violations);
  const preload = readFileSync("out/preload/index.js", "utf8");
  if (/\bzod\b|ZodError|ZodObject/.test(preload)) failures.push("Unexpected Zod runtime in preload");
  if (!existsSync("out/main/index.js")) failures.push("Missing production main bundle");
  console.log(JSON.stringify(report, null, 2));
}
for (const failure of failures) console.error(failure);
if (failures.length) process.exitCode = 1;
