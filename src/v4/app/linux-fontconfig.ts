import { existsSync, lstatSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";

const fontName = "NotoSansCJK-Regular.ttc";

export function bundledSubtitleFontPath(resourcesPath: string, mainDirectory: string): string {
  const packaged = join(resourcesPath, "fonts", fontName);
  return existsSync(packaged) ? packaged : join(mainDirectory, "../../resources/fonts", fontName);
}

const xml = (value: string) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

function isExited(pid: number): boolean {
  try { process.kill(pid, 0); return false; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; }
}

/** Fontconfig keeps its ordinary lookup path, original config, aliases and fonts.
 * This file belongs only to the running desktop process and its descendants. */
export function prepareLinuxFontconfig(fontDirectory: string, directory: string, env: NodeJS.ProcessEnv): () => void {
  const uid = process.getuid!();
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const owner = lstatSync(directory);
  if (!owner.isDirectory() || owner.uid !== uid || (owner.mode & 0o077) !== 0) throw Error("字体临时目录不是当前用户的私有目录。");
  // Only remove our private, exact PID-named files from exited desktop processes.
  // A crash can leave one small file; subsequent starts reclaim it.
  for (const name of readdirSync(directory)) {
    const match = /^([1-9][0-9]*)\.conf$/.exec(name);
    if (!match) continue;
    const pid = Number(match[1]);
    if (!Number.isSafeInteger(pid) || pid > 2147483647) continue;
    if (pid !== process.pid && !isExited(pid)) continue;
    const stale = join(directory, name);
    try {
      const item = lstatSync(stale);
      if (item.isFile() && item.uid === uid) rmSync(stale, { force: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }

  const original = env.FONTCONFIG_FILE;
  const path = join(directory, `${process.pid}.conf`);
  const content = `<?xml version="1.0"?>
<!DOCTYPE fontconfig SYSTEM "urn:fontconfig:fonts.dtd">
<fontconfig>
  <include ignore_missing="no">${xml(original || "fonts.conf")}</include>
  <dir>${xml(fontDirectory)}</dir>
</fontconfig>
`;
  writeFileSync(path, content, { flag: "wx", mode: 0o600 });
  env.FONTCONFIG_FILE = path;
  return () => {
    if (env.FONTCONFIG_FILE === path) {
      if (original === undefined) delete env.FONTCONFIG_FILE;
      else env.FONTCONFIG_FILE = original;
    }
    rmSync(path, { force: true });
  };
}

/** Must run before the actual Electron desktop main module is required. */
export function configureLinuxFonts(fontPath: string): (() => void) | undefined {
  if (process.platform !== "linux" || !existsSync(fontPath)) return;
  try {
    const root = join(tmpdir(), `aivora-v4-fontconfig-${process.getuid!()}`);
    return prepareLinuxFontconfig(dirname(fontPath), root, process.env);
  } catch (error) {
    // Do not make otherwise usable desktop installs fail to start on a read-only/full temp filesystem.
    console.error("[AIVORA] 无法加载应用内中文界面字体", error);
  }
}
