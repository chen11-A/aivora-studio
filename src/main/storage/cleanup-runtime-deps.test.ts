import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  analyzeRuntimeDependencies,
  extractRuntimeSpecifiers,
  globMatchesPath,
  parseElectronBuilderYaml,
} from "../../../scripts/check-runtime-deps.mjs";

const tempDirs: string[] = [];

function makeTempProject(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "aivora-r49-deps-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("R49 runtime dependency proof & packaging slimming audit", () => {
  it("proves required vs unused runtime dependencies for AIVORA Studio and verifies electron-builder.yml excludes zero required modules/files", () => {
    const repoRoot = path.resolve(__dirname, "../../..");
    const report = analyzeRuntimeDependencies({ rootDir: repoRoot });

    expect(report.ok, JSON.stringify(report.violations)).toBe(true);
    expect(report.violations).toEqual([]);
    expect(report.requiredRuntimePackages).toContain("zod");
    expect(report.requiredRuntimePackages).toContain("three");
    expect(report.unusedRuntimeDependencies).toEqual(
      expect.arrayContaining(["lucide-react", "react", "react-dom", "zustand"]),
    );

    expect(report.builderAudit.ok).toBe(true);
    expect(report.builderAudit.excludedRequiredPackages).toEqual([]);
    expect(report.builderAudit.excludedRequiredFiles).toEqual([]);
    expect(report.builderAudit.electronLanguages).toEqual(["zh-CN", "en-US"]);
    expect(report.builderAudit.estimatedExcludedBytes).toBeGreaterThan(10 * 1024 * 1024);

    // Explicitly prove critical runtime files of required deps are NOT matched by any exclusion glob!
    const exclusions = report.builderAudit.exclusions.map((e: string) => e.slice(1));
    for (const critical of [
      "node_modules/three/package.json",
      "node_modules/three/build/three.cjs",
      "node_modules/three/build/three.module.js",
      "node_modules/zod/package.json",
      "node_modules/zod/index.cjs",
      "node_modules/zod/v3/locales/en.cjs",
      "out/main/index.js",
      "out/preload/index.js",
      "out/renderer/index.html",
    ]) {
      expect(exclusions.some((pat: string) => globMatchesPath(pat, critical))).toBe(false);
    }
  });

  it("extracts runtime imports while ignoring TypeScript import type and comments", () => {
    const code = `
      // require("commented-out")
      /* import "block-commented" */
      import type { Foo } from "type-only-pkg";
      export type { Bar } from "export-type-pkg";
      import * as THREE from "three";
      import { z } from "zod";
      const dyn = require("dynamic-cjs");
      const lazy = () => import("lazy-esm/subpath");
    `;
    const specs = extractRuntimeSpecifiers(code);
    expect(specs).toContain("three");
    expect(specs).toContain("zod");
    expect(specs).toContain("dynamic-cjs");
    expect(specs).toContain("lazy-esm/subpath");
    expect(specs).not.toContain("type-only-pkg");
    expect(specs).not.toContain("export-type-pkg");
    expect(specs).not.toContain("commented-out");
    expect(specs).not.toContain("block-commented");
  });

  it("fails audit when electron-builder.yml accidentally excludes a required runtime module or a required runtime locale file", () => {
    const dir = makeTempProject();
    mkdirSync(path.join(dir, "out", "main"), { recursive: true });
    mkdirSync(path.join(dir, "out", "preload"), { recursive: true });
    mkdirSync(path.join(dir, "node_modules", "zod", "v3", "locales"), { recursive: true });
    mkdirSync(path.join(dir, "node_modules", "unused-ui"), { recursive: true });

    writeFileSync(
      path.join(dir, "package.json"),
      JSON.stringify({
        name: "fixture-app",
        dependencies: { zod: "^3.25.0", "unused-ui": "^1.0.0" },
      }),
    );
    writeFileSync(
      path.join(dir, "node_modules", "zod", "package.json"),
      JSON.stringify({ name: "zod", main: "./index.cjs" }),
    );
    writeFileSync(
      path.join(dir, "node_modules", "zod", "index.cjs"),
      `module.exports = require("./v3/locales/en.cjs");\n`,
    );
    writeFileSync(
      path.join(dir, "node_modules", "zod", "v3", "locales", "en.cjs"),
      `module.exports = { locale: "en" };\n`,
    );
    writeFileSync(
      path.join(dir, "out", "main", "index.js"),
      `const { z } = require("zod"); console.log(z);\n`,
    );
    writeFileSync(
      path.join(dir, "out", "preload", "index.js"),
      `const { contextBridge } = require("electron"); console.log(contextBridge);\n`,
    );

    // Case 1: Unsafe glob `!**/locales/**` accidentally excludes `zod/v3/locales/en.cjs`!
    writeFileSync(
      path.join(dir, "electron-builder.yml"),
      [
        "files:",
        "  - out/**/*",
        "  - package.json",
        '  - "!node_modules/unused-ui/**/*"',
        '  - "!**/locales/**"',
      ].join("\n"),
    );

    const badReport = analyzeRuntimeDependencies({ rootDir: dir });
    expect(badReport.ok).toBe(false);
    expect(badReport.builderAudit.ok).toBe(false);
    expect(badReport.builderAudit.excludedRequiredPackages).toContain("zod");
    expect(
      badReport.builderAudit.excludedRequiredFiles.some(
        (f: { file: string }) => f.file === "node_modules/zod/v3/locales/en.cjs",
      ),
    ).toBe(true);

    // Case 2: Safe config using electronLanguages instead of blanket `!**/locales/**` passes!
    writeFileSync(
      path.join(dir, "electron-builder.yml"),
      [
        "electronLanguages:",
        "  - zh-CN",
        "  - en-US",
        "files:",
        "  - out/**/*",
        "  - package.json",
        '  - "!node_modules/unused-ui/**/*"',
        '  - "!node_modules/**/*.map"',
      ].join("\n"),
    );

    const goodReport = analyzeRuntimeDependencies({ rootDir: dir });
    expect(goodReport.ok).toBe(true);
    expect(goodReport.requiredRuntimePackages).toEqual(["zod"]);
    expect(goodReport.unusedRuntimeDependencies).toEqual(["unused-ui"]);
    expect(parseElectronBuilderYaml("electronLanguages:\n  - zh-CN\nfiles:\n  - out/**/*\n").electronLanguages).toEqual(["zh-CN"]);
  });

  it("flags undeclared external runtime requires found in built artifacts", () => {
    const dir = makeTempProject();
    mkdirSync(path.join(dir, "out", "main"), { recursive: true });
    writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "fixture", dependencies: {} }));
    writeFileSync(path.join(dir, "out", "main", "index.js"), `require("ghost-dep");\n`);
    writeFileSync(path.join(dir, "electron-builder.yml"), "files:\n  - out/**/*\n  - package.json\n");

    const report = analyzeRuntimeDependencies({ rootDir: dir });
    expect(report.ok).toBe(false);
    expect(report.undeclaredRuntimePackages).toEqual(["ghost-dep"]);
  });
});
