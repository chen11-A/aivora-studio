import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const result = spawnSync(process.execPath, ["scripts/v4-package.mjs", "--dir"], { encoding: "utf8", windowsHide: true, timeout: 300000, maxBuffer: 4 * 1024 * 1024 });
if (result.status !== 0) throw Error(result.error ?? result.stderr ?? "Package command failed");
process.stdout.write(result.stdout);
const lines = result.stdout.trim().split(/\r?\n/);
const receipt = JSON.parse(lines.at(-1));
if (!receipt.ok || !receipt.executable || !receipt.payload?.sha256) throw Error("Packaged entry not verified");
const evidence = resolve("artifacts/v4-smoke/packaged-dev");
mkdirSync(evidence, { recursive: true });
copyFileSync(join(receipt.dir, "candidate.json"), join(evidence, "candidate.json"));
// Read the package's actual included resource, not the source-tree version.
const packaged = JSON.parse(readFileSync(join(receipt.output, process.platform === "win32" ? "win-unpacked" : "linux-unpacked", "resources", "CANDIDATE.json"), "utf8"));
if (packaged.commit !== JSON.parse(readFileSync(join(receipt.dir, "candidate.json"), "utf8")).commit || packaged.release !== false) throw Error("Packaged revision/channel mismatch");
const smoke = spawnSync(process.execPath, ["scripts/v4-desktop-smoke.mjs"], {
  env: { ...process.env, AIVORA_V4_PACKAGED_EXECUTABLE: receipt.executable }, stdio: "inherit", timeout: 240000, windowsHide: true,
});
if (smoke.status !== 0) throw Error(smoke.error ?? `Packaged desktop smoke failed ${smoke.status}`);
if (process.platform === "linux") {
  const fontSmoke = spawnSync(process.execPath, ["scripts/v4-packaged-font-smoke.mjs"], {
    env: { ...process.env, AIVORA_V4_PACKAGED_EXECUTABLE: receipt.executable }, stdio: "inherit", timeout: 300000,
  });
  if (fontSmoke.status !== 0) throw Error(fontSmoke.error ?? `Packaged font smoke failed ${fontSmoke.status}`);
}

writeFileSync(join(evidence, "verified.json"), JSON.stringify({ ok: true, commit: packaged.commit, payload: receipt.payload, requiresExternalFfmpeg: true, installer: false }, null, 2));
console.log(JSON.stringify({ packagedSmoke: true, commit: packaged.commit, payload: receipt.payload, requiresExternalFfmpeg: true }));
