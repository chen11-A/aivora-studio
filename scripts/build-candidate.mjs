/** Single offline Windows candidate. No installs, signing, uploads or application launches. */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { release } from "node:os";
import { dirname, join, resolve } from "node:path";
import { analyzeRuntimeDependencies } from "./check-runtime-deps.mjs";

const read = p => readFileSync(p, "utf8");
const json = p => JSON.parse(read(p));
const save = (p, data) => writeFileSync(p, JSON.stringify(data, null, 2) + "\n", { flag: "wx" });
const fingerprint = p => ({
  bytes: statSync(p).size,
  sha256: createHash("sha256").update(readFileSync(p)).digest("hex"),
});
const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
const ensure = (ok, reason) => { if (!ok) throw new Error(reason); };
const commit = git("rev-parse", "HEAD");
function assertClean() {
  ensure(git("rev-parse", "HEAD") === commit && !git("status", "--porcelain"), "Changed work tree. No freeze.");
}
assertClean();
const pkg = json("package.json");
const channel = "internal-rc";
const { platform, arch } = process;
ensure(platform === "win32" && arch === "x64" && /^\d+\.\d+\.\d+-rc\.\d+$/.test(pkg.version), "Windows x64 RC required");
for (const file of [".env", ".env.local", ".env.production", ".env.production.local", "electron-builder.env"]) {
  ensure(!existsSync(file), "Local environment files are not permitted in a candidate build");
}
const media = {
  ffmpeg: "ad8f211bc894755e0061c55ab280ae00e8d3d4f15a8cc4372b24cfa247b5942e",
  ffprobe: "9df3b0b5275e830961df6d94e1f7a71121a7abd5ff708e9fec8a0b6084a55015",
};
const provenance = {
  distribution: "Gyan Windows full build 8.1.2",
  archive: "https://github.com/GyanD/codexffmpeg/releases/download/8.1.2/ffmpeg-8.1.2-full_build.7z",
  archiveSha256Expected: "0fff188997a499b5382e0f66e845d4556c48c54f0113ebed4853d556dbdd7059",
  archiveReverified: false,
  upstream: "https://ffmpeg.org/releases/ffmpeg-8.1.2.tar.xz",
  license: "GPL configuration including version3. Full source and external-library audit pending. Internal only.",
};
const evidence = {};
for (const [name, sum] of Object.entries(media)) {
  const file = "resources/media/" + name + ".exe";
  ensure(fingerprint(file).sha256 === sum, "Unrecognised Windows media binary: " + name);
  const lines = execFileSync(resolve(file), ["-version"], { encoding: "utf8" }).split(/\r?\n/);
  const configuration = lines.find(line => line.startsWith("configuration:")) ?? "";
  ensure(lines[0].startsWith(name + " version 8.1.2-full_build-www.gyan.dev") &&
    configuration.includes("--enable-gpl") && configuration.includes("--enable-version3") &&
    !configuration.includes("--enable-nonfree"), "Unexpected FFmpeg build flags");
  evidence[name] = { version: lines[0], configuration, sha256: sum };
}

const workspace = resolve("release");
mkdirSync(workspace, { recursive: true });
const root = mkdtempSync(join(workspace, pkg.version + "-" + commit.slice(0, 8) + "-"));
console.log("Candidate directory", root);
const stage = join(root, "stage");
const put = (file, from = file) => {
  mkdirSync(dirname(join(stage, file)), { recursive: true });
  cpSync(from, join(stage, file), { recursive: true, dereference: true, force: false, errorOnExist: true });
};
const env = { ...process.env, AIVORA_BUILD_COMMIT: commit, AIVORA_BUILD_CHANNEL: channel };
for (const key of Object.keys(env)) {
  if (/^(?:CSC_|WIN_CSC_|VITE_|MAIN_VITE_|PRELOAD_VITE_|RENDERER_VITE_|GH_TOKEN|GITHUB_TOKEN)/i.test(key)) delete env[key];
}
env.CSC_IDENTITY_AUTO_DISCOVERY = "false";
execFileSync(process.execPath, ["node_modules/electron-vite/bin/electron-vite.js", "build"], { stdio: "inherit", env });
const closure = analyzeRuntimeDependencies({ rootDir: process.cwd() });
ensure(closure.ok, JSON.stringify(closure.violations));
const versionOf = name => json(join("node_modules", name, "package.json")).version;
const dependencies = {};
for (const name of closure.requiredRuntimePackages) {
  ensure(Object.hasOwn(pkg.dependencies, name), "Review transitive dependency " + name);
  dependencies[name] = versionOf(name);
  put(join("node_modules", name), realpathSync(join("node_modules", name)));
}
for (const file of ["build/icon.png", "build/installer.nsh", "out"]) put(file);
const app = { ...pkg, dependencies };
delete app.scripts;
delete app.devDependencies;
save(join(stage, "package.json"), app);
const electron = versionOf("electron");
const config = read("electron-builder.yml").replaceAll("\r\n", "\n")
  .replace("  output: release\n", "  output: ../windows\n")
  .replace("\nwin:\n", "\nwin:\n  signExecutable: false\n")
  + "\nelectronVersion: " + electron + "\nelectronDist: " + JSON.stringify(realpathSync("node_modules/electron/dist"))
  + "\nnpmRebuild: false\n";
ensure(config.includes("output: ../windows") && config.includes("signExecutable: false"), "Unexpected builder config");
writeFileSync(join(stage, "electron-builder.yml"), config);

const resources = {};
const files = [
  "fonts/NotoSansCJK-Regular.ttc", "fonts/OFL-1.1-LICENSE.txt",
  "media/ffmpeg.exe", "media/ffprobe.exe",
  "audio/manifest.json", "audio/LICENSES.md", "audio/licenses/effacestudios-CC0.txt",
];
for (const track of json("resources/audio/manifest.json").tracks) {
  ensure(/^music\/music-[0-9a-f]+\.ogg$/.test(track.file) &&
    fingerprint("resources/audio/" + track.file).sha256 === track.sha256, "Audio manifest mismatch");
  files.push("audio/" + track.file);
}
for (const file of files) {
  put("resources/" + file);
  resources[file] = fingerprint(join(stage, "resources", file));
}
const notice = join(stage, "resources/MEDIA-NOTICE.txt");
writeFileSync(notice, [
  "Internal evaluation only. Do not redistribute this build.",
  "FFmpeg/FFprobe, Copyright the FFmpeg developers. https://ffmpeg.org/legal.html",
  "GPL v3 license text: https://www.gnu.org/licenses/gpl-3.0.txt",
  "See RELEASE.json for exact versions, configuration and individual digests.",
  "Archive reference and upstream source below are not a complete corresponding-source distribution.",
  ...Object.values(provenance), "Audio: audio/LICENSES.md. Fonts: fonts/OFL-1.1-LICENSE.txt.", "",
].join("\n"));
resources["MEDIA-NOTICE.txt"] = fingerprint(notice);
const schema = git("ls-files", "src/main/storage/schema*.ts").split(/\r?\n/).filter(p => !p.includes(".test."));
const migrations = [...new Set(schema.flatMap(file => [...read(file).matchAll(/\bversion:\s*"(v[^"]+)"/g)].map(m => m[1])))];
const compatible = [...read("src/main/storage/schema-compatibility.ts").matchAll(/^\s*"(v[^"]+)",/gm)].map(m => m[1]);
const inputs = ["package.json", "pnpm-lock.yaml", "electron-builder.yml", "electron.vite.config.ts",
  "build/installer.nsh", "build/icon.png", "scripts/build-candidate.mjs", "scripts/check-runtime-deps.mjs"];
const identity = {
  version: pkg.version, commit, platform, arch, channel, signing: "unsigned",
  srcTree: git("rev-parse", "HEAD:src"), gitTree: git("rev-parse", "HEAD^{tree}"),
  osRelease: release(), node: process.version, electron, builder: versionOf("electron-builder"),
  vite: versionOf("electron-vite"), dependencies,
  inputs: Object.fromEntries(inputs.map(p => [p, fingerprint(p)])),
  migrations, compatible, resources, media: { provenance, tools: evidence },
  policy: "Per-user. Back up offline first. Recover into a separate copy. Use paired media tools, CPU if hardware unavailable.",
};
assertClean();
save(join(stage, "resources/RELEASE.json"), identity);
execFileSync(process.execPath, [realpathSync("node_modules/electron-builder/cli.js"), "--win", "nsis", "--x64", "--publish", "never"], {
  env, cwd: stage, stdio: "inherit",
});
const output = join(root, "windows");
const installed = join(output, "win-unpacked/resources");
const asarPath = join(installed, "app.asar");
const req = createRequire(import.meta.url);
const asar = createRequire(createRequire(req.resolve("electron-builder")).resolve("app-builder-lib"))("@electron/asar");
const entries = asar.listPackage(asarPath).map(path => path.replaceAll("\\", "/").replace(/^\//, ""));
ensure(!entries.some(p => /(?:^|\/)\.env(?:\.|$)|\.map$/.test(p)), "Unexpected files in app.asar");
for (const file of ["out/main/index.js", "out/renderer/index.html", ...Object.keys(dependencies).map(n => "node_modules/" + n + "/package.json")]) {
  ensure(entries.includes(file), "Incomplete app.asar: " + file);
}
ensure(JSON.parse(asar.extractFile(asarPath, "package.json").toString()).version === pkg.version, "Wrong package identity");
for (const name of [...files, "MEDIA-NOTICE.txt", "RELEASE.json"]) {
  ensure(fingerprint(join(installed, name)).sha256 === fingerprint(join(stage, "resources", name)).sha256, "Resource mismatch: " + name);
}
const artifacts = ["AIVORA-Studio-Setup-" + pkg.version + "-win-x64.exe", "win-unpacked/AIVORA Studio.exe",
  "win-unpacked/resources/app.asar", "win-unpacked/resources/RELEASE.json"];
const sums = Object.fromEntries(artifacts.map(p => [p, fingerprint(join(output, p))]));
assertClean();
writeFileSync(join(output, "SHA256SUMS"), artifacts.map(p => sums[p].sha256 + "  " + p + "\n").join(""));
save(join(output, "freeze.json"), { ...identity, artifacts: sums, frozenAt: new Date().toISOString() });
console.log("FROZEN", commit, join(output, "freeze.json"));
