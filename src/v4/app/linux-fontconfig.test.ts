import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, readdirSync, rmSync, statSync, symlinkSync, lstatSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { describe, it, expect } from "vitest";
import { bundledSubtitleFontPath, configureLinuxFonts, prepareLinuxFontconfig } from "./linux-fontconfig";

const linux = process.platform === "linux";
const font = resolve("resources/fonts/NotoSansCJK-Regular.ttc");
const useTemp = (run: (root: string) => void) => {
  const root = mkdtempSync(join(tmpdir(), "aivora-fontconfig-test-"));
  try { run(root); } finally { rmSync(root, { recursive: true, force: true }); }
};

describe("shared bundled font lookup", () => {
  it("uses one packaged TTC or the existing development TTC", () => useTemp(root => {
    const resources = join(root, "resources");
    const main = join(root, "out-v4", "main");
    const expected = join(resources, "fonts", "NotoSansCJK-Regular.ttc");
    expect(bundledSubtitleFontPath(join(root, "unpacked"), main)).toBe(expected);
    mkdirSync(join(resources, "fonts"), { recursive: true });
    writeFileSync(expected, "test path only");
    expect(bundledSubtitleFontPath(resources, main)).toBe(expected);
  }));
  it.skipIf(linux)("leaves non-Linux process Fontconfig settings untouched", () => {
    const before = process.env.FONTCONFIG_FILE;
    expect(configureLinuxFonts(font)).toBeUndefined();
    expect(process.env.FONTCONFIG_FILE).toBe(before);
  });
});

describe.skipIf(!linux)("app-private Linux Fontconfig", () => {
  it("retains Fontconfig search and original relative/absolute file, escapes XML and cleans on normal exit", () => useTemp(root => {
    for (const original of [undefined, "relative&<one>.conf", join(root, "absolute&<one>.conf")]) {
      const directory = join(root, "private");
      const env: NodeJS.ProcessEnv = { FONTCONFIG_PATH: join(root, "custom-search"), FOO: "untouched" };
      if (original !== undefined) env.FONTCONFIG_FILE = original;
      const previous = { ...env };
      const cleanup = prepareLinuxFontconfig(join(root, "fonts&<two>"), directory, env);
      const path = env.FONTCONFIG_FILE!;
      try {
        expect(readFileSync(path, "utf8")).toContain(`<include ignore_missing="no">${(original ?? "fonts.conf").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")}</include>`);
        expect(readFileSync(path, "utf8")).toContain("fonts&amp;&lt;two&gt;</dir>");
        expect(statSync(directory).mode & 0o777).toBe(0o700);
        expect(statSync(path).mode & 0o777).toBe(0o600);
        expect(env.FONTCONFIG_PATH).toBe(previous.FONTCONFIG_PATH);
      } finally { cleanup(); }
      expect(env).toEqual(previous);
      expect(readdirSync(directory)).toEqual([]);
    }
  }));

  it("reclaims only its private dead-PID files, not live or unrelated entries, and refuses a symlink root", () => useTemp(root => {
    const directory = join(root, "private");
    mkdirSync(directory, { mode: 0o700 });
    const live = join(directory, `${process.ppid}.conf`), stale = join(directory, "2147483647.conf");
    const other = join(directory, "other.conf"), link = join(directory, "2147483646.conf");
    writeFileSync(live, "live"); writeFileSync(stale, "stale"); writeFileSync(other, "other");
    symlinkSync(other, link);
    const cleanup = prepareLinuxFontconfig(root, directory, {});
    try {
      expect(readdirSync(directory)).not.toContain("2147483647.conf");
      expect(readFileSync(live, "utf8")).toBe("live");
      expect(readFileSync(other, "utf8")).toBe("other");
      expect(lstatSync(link).isSymbolicLink()).toBe(true);
    } finally { cleanup(); }
    const symlink = join(root, "link");
    symlinkSync(directory, symlink, "dir");
    expect(() => prepareLinuxFontconfig(root, symlink, {})).toThrow(/私有目录/);
    expect(readFileSync(other, "utf8")).toBe("other");
  }));

  // Actual library behavior in addition to XML structure. The native packaged
  // smoke separately checks CDP-selected glyphs without any system CJK font.
  it.skipIf(!linux || spawnSync("fc-list", ["--version"]).status !== 0)("includes custom relative and absolute configs with existing Latin font and bundled SC", () => useTemp(root => {
    const search = join(root, "custom"), latin = join(root, "latin"), cache = join(root, "cache");
    for (const path of [search, latin, cache]) mkdirSync(path);
    const fc = (bin: string, args: string[], env = process.env) => {
      const result = spawnSync(bin, args, { env, encoding: "utf8" });
      expect(result.status, result.stderr).toBe(0);
      return result.stdout.trim();
    };
    const latinSource = fc("fc-match", ["-f", "%{file}", "sans-serif:lang=en"]);
    const latinFile = join(latin, latinSource.split("/").at(-1)!);
    writeFileSync(latinFile, readFileSync(latinSource));
    const path = join(search, "base.conf");
    const base = `<?xml version="1.0"?><!DOCTYPE fontconfig SYSTEM "urn:fontconfig:fonts.dtd"><fontconfig><dir>${latin}</dir><cachedir>${cache}</cachedir></fontconfig>`;
    writeFileSync(path, base);
    for (const original of ["base.conf", path]) {
      const env = { ...process.env, FONTCONFIG_FILE: original, FONTCONFIG_PATH: search };
      expect(fc("fc-list", [":lang=zh-cn", "family"], env)).toBe("");
      const family = fc("fc-match", ["-f", "%{family}", "sans-serif:lang=en"], env);
      const cleanup = prepareLinuxFontconfig(resolve("resources/fonts"), join(root, "private"), env);
      try {
        expect(fc("fc-list", [":lang=zh-cn", "family"], env)).toContain("Noto Sans CJK SC");
        expect(fc("fc-match", ["-f", "%{file}", family], env)).toBe(latinFile);
        expect(readFileSync(path, "utf8")).toBe(base);
      } finally { cleanup(); }
      expect(env.FONTCONFIG_FILE).toBe(original);
      expect(env.FONTCONFIG_PATH).toBe(search);
    }
    // An ordinary launch without any override keeps the normal Fontconfig search.
    const env = { ...process.env };
    delete env.FONTCONFIG_FILE; delete env.FONTCONFIG_PATH;
    const family = fc("fc-match", ["-f", "%{family}", "sans-serif:lang=en"], env);
    const ordinaryFont = fc("fc-match", ["-f", "%{file}", family], env);
    const cleanup = prepareLinuxFontconfig(resolve("resources/fonts"), join(root, "private"), env);
    try {
      expect(fc("fc-list", [":lang=zh-cn", "family"], env)).toContain("Noto Sans CJK SC");
      expect(fc("fc-match", ["-f", "%{file}", family], env)).toBe(ordinaryFont);
      expect(env.FONTCONFIG_PATH).toBeUndefined();
    } finally { cleanup(); }
    expect(env.FONTCONFIG_FILE).toBeUndefined();
  }));
});
