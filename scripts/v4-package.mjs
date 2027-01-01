/** Build an isolated unsigned v4 developer candidate. Never publishes or installs. */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { build, Platform } from "electron-builder";
import { builtinModules } from "node:module";

const root = process.cwd();
const commit = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
const installer = process.argv.includes("--installer");
if (process.argv.slice(2).some(arg => arg !== "--installer" && arg !== "--dir")) throw Error("Expected --dir or --installer");
if (!["win32", "linux"].includes(process.platform)) throw Error("Use target Windows or Linux machine");
const source = resolve("out-v4");
if (!existsSync(join(source, "main", "index.js")) || !existsSync(join(source, "mcp", "entry.cjs"))) {
  throw Error("Run pnpm v4:build and pnpm exec vite build --config src/v4/mcp/vite.config.ts first");
}
const json = path => JSON.parse(readFileSync(path, "utf8"));
const pkg = json("package.json");
const electronVersion = json("node_modules/electron/package.json").version;
const base = resolve("release", "v4-candidates");
mkdirSync(base, { recursive: true });
const dir = mkdtempSync(join(base, `${commit.slice(0, 8)}-${process.platform}-`));
const stage = join(dir, "stage"); const output = join(dir, "output");
mkdirSync(stage);
function copy(from, to) { mkdirSync(dirname(to), { recursive: true }); cpSync(from, to, { recursive: true, dereference: true, force: false, errorOnExist: true, filter: path => !path.endsWith(".map") }); }
for (const name of ["main", "preload", "renderer"]) copy(join(source, name), join(stage, "out-v4", name));
copy(join(source, "mcp"), join(stage, "resources", "mcp"));
copy(resolve("resources/speech/qwen-local.py"), join(stage, "resources/speech/qwen-local.py"));
copy(resolve("resources/speech/README.md"), join(stage, "resources/speech/README.md"));
copy(resolve("resources/fonts/NotoSansCJK-Regular.ttc"), join(stage, "resources/fonts/NotoSansCJK-Regular.ttc"));
copy(resolve("resources/fonts/OFL-1.1-LICENSE.txt"), join(stage, "resources/fonts/OFL-1.1-LICENSE.txt"));
for (const mediaName of ["ffmpeg", "ffprobe", "ffmpeg.exe", "ffprobe.exe"]) {
  if (existsSync(resolve("resources/media", mediaName))) {
    copy(resolve("resources/media", mediaName), join(stage, "resources/media", mediaName));
  }
}
if (existsSync(resolve("resources/MEDIA-NOTICE.txt"))) {
  copy(resolve("resources/MEDIA-NOTICE.txt"), join(stage, "resources/MEDIA-NOTICE.txt"));
}
copy(resolve("build/icon.png"), join(stage, "build/icon.png"));
copy(resolve("build/installer.nsh"), join(stage, "build/installer.nsh"));
copy(resolve("LICENSE"), join(stage, "LICENSE"));
// Backend bundles are authoritative; only declared external runtime packages are copied.
// Vite bundles renderer and MCP. Reject unresolved/non-declared static dependencies.
const builtins = new Set([...builtinModules, ...builtinModules.map(n => `node:${n}`), "electron"]);
const deps = {};
const visited = new Set();
function addPackage(name, from) {
  if (visited.has(name)) return;
  const path = realpathSync(join(from, "node_modules", name));
  const meta = json(join(path, "package.json"));
  visited.add(name);
  deps[name] = meta.version;
  copy(path, join(stage, "node_modules", name));
  for (const dep of Object.keys(meta.dependencies ?? {})) addPackage(dep, root);
}
for (const sub of ["main", "preload"]) for (const file of readdirSync(join(source, sub)).filter(name => /\.(?:js|cjs)$/.test(name))) {
  const text = readFileSync(join(source, sub, file), "utf8");
  for (const match of text.matchAll(/\brequire\(["']([^"']+)["']\)/g)) {
    const name = match[1];
    if (builtins.has(name) || name.startsWith("node:") || name.startsWith(".")) continue;
    const baseName = name.startsWith("@") ? name.split("/").slice(0, 2).join("/") : name.split("/")[0];
    if (!pkg.dependencies[baseName]) throw Error(`Undeclared packaged dependency ${name}`);
    addPackage(baseName, root);
  }
}
const metadata = { name: "aivora-studio-v4", version: pkg.version, description: "AIVORA Studio v4 isolated development candidate", author: pkg.author, license: pkg.license, homepage: pkg.homepage, main: "out-v4/main/index.js", dependencies: deps };
writeFileSync(join(stage, "package.json"), JSON.stringify(metadata, null, 2));
const dist = join(dir, "electron-dist");
copy(realpathSync("node_modules/electron/dist"), dist);
const developmentShell = join(dist, "resources", "default_app.asar");
if (existsSync(developmentShell)) {
  // This is a newly created private candidate copy, never the installed Electron distribution.
  const { unlinkSync } = await import("node:fs"); unlinkSync(developmentShell);
}
const bundledWinMedia = existsSync(join(stage, "resources/media/ffmpeg.exe")) && existsSync(join(stage, "resources/media/ffprobe.exe"));
const bundledLinuxMedia = existsSync(join(stage, "resources/media/ffmpeg")) && existsSync(join(stage, "resources/media/ffprobe"));
const requiresExternalFfmpeg = process.platform === "win32" ? !bundledWinMedia : !bundledLinuxMedia;
const bundledMedia = ["ffmpeg", "ffprobe", "ffmpeg.exe", "ffprobe.exe"].flatMap(name=>{
  const path=join(stage,"resources/media",name);
  return existsSync(path)?[{name,sha256:createHash("sha256").update(readFileSync(path)).digest("hex"),bytes:statSync(path).size}]:[];
});
const notice = { commit, bundledMedia, runtimeDependencies:deps, version: metadata.version, platform: process.platform, arch: process.arch, electronVersion,
  unsigned: true, release: false, ffmpeg: requiresExternalFfmpeg
    ? "External FFmpeg/ffprobe with libass, libx264, AAC and loudnorm required; PATH or AIVORA_V4_FFMPEG/AIVORA_V4_FFPROBE."
    : "Bundled FFmpeg/ffprobe in resources/media. See hashes and MEDIA-NOTICE. Distribution approval required.",
  mcp: "resources/mcp/entry.cjs requires compatible system Node.js (22+ with node:sqlite)." };
writeFileSync(join(stage, "resources", "CANDIDATE.json"), JSON.stringify(notice, null, 2));
const platform = process.platform === "win32" ? Platform.WINDOWS : Platform.LINUX;
const targets = platform.createTarget(installer ? (process.platform === "win32" ? ["nsis"] : ["AppImage", "deb"]) : ["dir"]);
process.env.CSC_IDENTITY_AUTO_DISCOVERY = "false";
const paths = await build({ projectDir: stage, targets, publish: "never", config: {
  appId: "com.aivora.studio", productName: "AIVORA Studio v4 Preview", electronVersion, electronDist: dist, npmRebuild: false,
  directories: { output, buildResources: "build" }, files: ["out-v4/**/*", "package.json", "LICENSE", "!**/*.map"],
  asar: true, extraResources: [{ from: "resources", to: "." }],
  win: { signExecutable: false, artifactName: "AIVORA-v4-Preview-${version}-win-${arch}.${ext}" },
  nsis: { include: "build/installer.nsh", allowElevation: false, unicode: true, oneClick: false, perMachine: false, allowToChangeInstallationDirectory: true, runAfterFinish: false, deleteAppDataOnUninstall: false },
  linux: { icon: "build/icon.png", category: "AudioVideo", executableName: "aivora-v4-preview", artifactName: "AIVORA-v4-Preview-${version}-linux-${arch}.${ext}" },
  deb: { depends: ["ffmpeg", "libgtk-3-0t64 | libgtk-3-0", "libnss3", "libxss1", "libasound2t64 | libasound2"] },
} });
const unpacked = join(output, process.platform === "win32" ? "win-unpacked" : "linux-unpacked");
const executable = join(unpacked, process.platform === "win32" ? "AIVORA Studio v4 Preview.exe" : "aivora-v4-preview");
const asar = join(unpacked, "resources", "app.asar");
if (!existsSync(executable) || !existsSync(asar) || existsSync(join(unpacked,"resources","default_app.asar"))) throw Error("Actual packaged entry missing or development shell included");
if (process.platform === "win32") {
  const nshText = readFileSync(resolve("build/installer.nsh"), "utf8");
  const ownedFiles = new Set([...nshText.matchAll(/StrCmp \$3 "([^"]+)" owned/g)].map(m => m[1]));
  const ownedFolders = new Set([...nshText.matchAll(/StrCmp \$3 "([^"]+)" descend/g)].map(m => m[1]));
  const verifyNsh = (folder, relPrefix = "") => {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      const rel = relPrefix ? `${relPrefix}\\${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (!ownedFolders.has(rel)) throw Error(`build/installer.nsh missing folder whitelist entry: ${rel}`);
        verifyNsh(join(folder, entry.name), rel);
      } else if (entry.name !== "AIVORA Studio v4 Preview.exe" && !/^uninstall.*\.exe$/i.test(entry.name)) {
        if (!ownedFiles.has(rel)) throw Error(`build/installer.nsh missing file whitelist entry: ${rel}`);
      }
    }
  };
  verifyNsh(unpacked);
}
const payload = { sha256: createHash("sha256").update(readFileSync(asar)).digest("hex"), bytes: statSync(asar).size };
const artifacts = paths.filter(path => existsSync(path) && statSync(path).isFile()).map(path => ({ path, sha256: createHash("sha256").update(readFileSync(path)).digest("hex"), bytes: statSync(path).size }));
writeFileSync(join(dir, "candidate.json"), JSON.stringify({ ...notice, output, executable, payload, artifacts }, null, 2));
console.log(JSON.stringify({ ok: true, dir, output, executable, payload, artifacts, requiresExternalFfmpeg }));
