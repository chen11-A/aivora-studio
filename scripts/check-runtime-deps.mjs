import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { builtinModules, createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const BUILTIN_SET = new Set([
  ...builtinModules,
  ...builtinModules.map((m) => (m.startsWith("node:") ? m.slice(5) : `node:${m}`)),
  "electron",
]);

const DEFAULT_DEV_EXCLUSIONS = [
  "!out/**/*.map",
  "!**/*.test.*",
  "!**/*.spec.*",
  "!**/__tests__/**",
  "!**/__fixtures__/**",
  "!node_modules/**/*.map",
  "!node_modules/**/*.d.ts",
  "!node_modules/**/*.d.cts",
  "!node_modules/**/*.d.mts",
  "!node_modules/*/README*",
  "!node_modules/*/CHANGELOG*",
  "!node_modules/*/HISTORY*",
  "!node_modules/*/docs/**",
  "!node_modules/*/examples/**",
  "!node_modules/*/test/**",
  "!node_modules/*/tests/**",
];

function stripComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:\\])\/\/[^\n]*/g, "$1");
}

/**
 * Extracts external runtime module specifiers from JS/TS source code.
 * Skips TypeScript `import type` / `export type` declarations.
 */
export function extractRuntimeSpecifiers(source) {
  const clean = stripComments(source);
  const specifiers = new Set();

  // Static import/export statements (ignoring `import type` and `export type`)
  const staticRe = /^\s*(import|export)\s+(?!type\b)(?:[\s\S]*?\s+from\s+)?["']([^"'\n]+)["']/gm;
  for (const m of clean.matchAll(staticRe)) {
    if (m[2]) specifiers.add(m[2]);
  }

  // CommonJS require("...") and dynamic import("...")
  const callRe = /(?:^|[^.\w$])(?:require|import)\s*\(\s*["']([^"'\n]+)["']\s*\)/g;
  for (const m of clean.matchAll(callRe)) {
    if (m[1]) specifiers.add(m[1]);
  }

  return [...specifiers];
}

export function normalizePackageName(specifier) {
  if (!specifier || typeof specifier !== "string") return null;
  if (
    specifier.startsWith(".") ||
    specifier.startsWith("/") ||
    specifier.startsWith("node:") ||
    specifier.startsWith("@shared/") ||
    specifier.startsWith("@main/") ||
    specifier.startsWith("@renderer/")
  ) {
    return null;
  }
  const pkg = specifier.startsWith("@")
    ? specifier.split("/").slice(0, 2).join("/")
    : specifier.split("/")[0];
  if (!pkg || BUILTIN_SET.has(pkg) || BUILTIN_SET.has(specifier)) return null;
  return pkg;
}

function walkFiles(dir, predicate, acc = []) {
  if (!existsSync(dir)) return acc;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === "__fixtures__" || entry.name === "__tests__") continue;
      walkFiles(full, predicate, acc);
    } else if (entry.isFile() && predicate(entry.name, full)) {
      acc.push(full);
    }
  }
  return acc;
}

function resolveLocalImport(rootDir, fromFile, specifier) {
  let candidateBase = null;
  if (specifier.startsWith(".")) {
    candidateBase = path.resolve(path.dirname(fromFile), specifier);
  } else if (specifier.startsWith("@shared/")) {
    candidateBase = path.resolve(rootDir, "src/shared", specifier.slice("@shared/".length));
  } else if (specifier.startsWith("@main/")) {
    candidateBase = path.resolve(rootDir, "src/main", specifier.slice("@main/".length));
  } else {
    return null;
  }
  const tryPaths = [
    candidateBase,
    `${candidateBase}.ts`,
    `${candidateBase}.tsx`,
    `${candidateBase}.js`,
    `${candidateBase}.mjs`,
    `${candidateBase}.cjs`,
    path.join(candidateBase, "index.ts"),
    path.join(candidateBase, "index.js"),
  ];
  for (const p of tryPaths) {
    if (existsSync(p) && statSync(p).isFile()) return p;
  }
  return null;
}

function analyzeSourceEntryClosure(rootDir, entryRelPath) {
  const entryAbs = path.resolve(rootDir, entryRelPath);
  const visited = new Set();
  const packages = new Set();
  if (!existsSync(entryAbs)) {
    return { packages: [], filesScanned: 0 };
  }
  const stack = [entryAbs];
  while (stack.length > 0) {
    const file = stack.pop();
    if (!file || visited.has(file)) continue;
    visited.add(file);
    let content = "";
    try {
      content = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    for (const spec of extractRuntimeSpecifiers(content)) {
      const pkg = normalizePackageName(spec);
      if (pkg) {
        packages.add(pkg);
      } else {
        const local = resolveLocalImport(rootDir, file, spec);
        if (local && !visited.has(local)) stack.push(local);
      }
    }
  }
  return { packages: [...packages].sort(), filesScanned: visited.size };
}

function analyzeBuiltDir(rootDir, relDir) {
  const absDir = path.resolve(rootDir, relDir);
  const files = walkFiles(absDir, (name) => /\.(js|cjs|mjs)$/.test(name) && !name.endsWith(".map"));
  const packages = new Set();
  for (const file of files) {
    const content = readFileSync(file, "utf8");
    for (const spec of extractRuntimeSpecifiers(content)) {
      const pkg = normalizePackageName(spec);
      if (pkg) packages.add(pkg);
    }
  }
  return {
    files: files.map((f) => path.relative(rootDir, f).replaceAll("\\", "/")).sort(),
    packages: [...packages].sort(),
  };
}

function resolveTransitiveDependencies(rootDir, directPackages) {
  const resolved = new Set(directPackages);
  const queue = [...directPackages];
  const nodeModulesDir = path.resolve(rootDir, "node_modules");
  while (queue.length > 0) {
    const pkg = queue.pop();
    if (!pkg) continue;
    const pkgJsonPath = path.join(nodeModulesDir, ...pkg.split("/"), "package.json");
    if (!existsSync(pkgJsonPath)) continue;
    try {
      const parsed = JSON.parse(readFileSync(pkgJsonPath, "utf8"));
      const deps = Object.keys(parsed.dependencies ?? {});
      for (const dep of deps) {
        if (!resolved.has(dep)) {
          resolved.add(dep);
          queue.push(dep);
        }
      }
    } catch {
      /* ignore malformed package.json */
    }
  }
  return [...resolved].sort();
}

export function parseElectronBuilderYaml(yamlContent) {
  const lines = yamlContent.split(/\r?\n/);
  const files = [];
  const electronLanguages = [];
  let section = null;
  for (const rawLine of lines) {
    const line = rawLine.replace(/#.*$/, "");
    if (!line.trim()) continue;
    if (/^[A-Za-z0-9_-]+:/.test(line)) {
      const key = line.split(":")[0].trim();
      section = key === "files" || key === "electronLanguages" ? key : null;
      continue;
    }
    if (section) {
      const m = /^\s+-\s+(.+?)\s*$/.exec(line);
      if (m && m[1]) {
        const val = m[1].replace(/^["']|["']$/g, "");
        if (section === "files") files.push(val);
        else if (section === "electronLanguages") electronLanguages.push(val);
      }
    }
  }
  return { files, electronLanguages };
}

export function globMatchesPath(pattern, relPath) {
  const normPath = relPath.replaceAll("\\", "/").replace(/^\/+/, "");
  const normPat = pattern.replaceAll("\\", "/").replace(/^\/+/, "");
  // Convert glob syntax to anchored RegExp:
  // "**/" matches zero or more directories, "**" matches anything, "*" matches non-slash.
  let regexStr = "^";
  for (let i = 0; i < normPat.length; i += 1) {
    if (normPat.startsWith("**/", i)) {
      regexStr += "(?:.*/)?";
      i += 2;
    } else if (normPat.startsWith("**", i)) {
      regexStr += ".*";
      i += 1;
    } else if (normPat[i] === "*") {
      regexStr += "[^/]*";
    } else if (normPat[i] === "?") {
      regexStr += "[^/]";
    } else if (/[.+^${}()|[\]\\]/.test(normPat[i])) {
      regexStr += `\\${normPat[i]}`;
    } else {
      regexStr += normPat[i];
    }
  }
  regexStr += "$";
  return new RegExp(regexStr).test(normPath);
}

function collectPackageRuntimeCriticalFiles(rootDir, pkgName) {
  const critical = [`node_modules/${pkgName}/package.json`];
  const nodeModulesDir = path.resolve(rootDir, "node_modules");
  const pkgRoot = path.join(nodeModulesDir, ...pkgName.split("/"));
  if (!existsSync(pkgRoot)) return critical;

  try {
    const pkgJson = JSON.parse(readFileSync(path.join(pkgRoot, "package.json"), "utf8"));
    for (const field of ["main", "module"]) {
      if (typeof pkgJson[field] === "string") {
        const rel = pkgJson[field].replace(/^\.\//, "");
        critical.push(`node_modules/${pkgName}/${rel}`);
      }
    }
  } catch {
    /* ignore */
  }

  // Probe actual Node CJS resolution for entry file + immediate local requires inside the package.
  try {
    const req = createRequire(path.join(rootDir, "package.json"));
    const resolvedEntry = req.resolve(pkgName);
    const realPkgRoot = realpathSync.native(pkgRoot);
    const realEntry = realpathSync.native(resolvedEntry);
    const relFromPkg = path.relative(realPkgRoot, realEntry).replaceAll("\\", "/");
    if (relFromPkg && !relFromPkg.startsWith("..")) {
      const entryNodeRel = `node_modules/${pkgName}/${relFromPkg}`;
      if (!critical.includes(entryNodeRel)) critical.push(entryNodeRel);
    }
    // Trace local relative requires inside this package up to 60 files (e.g. zod/v3/locales/en.cjs).
    const seen = new Set();
    const queue = [realEntry];
    while (queue.length > 0 && seen.size < 60) {
      const cur = queue.pop();
      if (!cur || seen.has(cur)) continue;
      seen.add(cur);
      let txt = "";
      try {
        txt = readFileSync(cur, "utf8");
      } catch {
        continue;
      }
      for (const spec of extractRuntimeSpecifiers(txt)) {
        if (!spec.startsWith(".")) continue;
        const base = path.resolve(path.dirname(cur), spec);
        const candidates = [base, `${base}.cjs`, `${base}.js`, `${base}.mjs`, path.join(base, "index.cjs"), path.join(base, "index.js")];
        const found = candidates.find((c) => existsSync(c) && statSync(c).isFile());
        if (!found) continue;
        const realFound = realpathSync.native(found);
        const rel = path.relative(realPkgRoot, realFound).replaceAll("\\", "/");
        if (rel && !rel.startsWith("..")) {
          const fullNodeRel = `node_modules/${pkgName}/${rel}`;
          if (!critical.includes(fullNodeRel)) critical.push(fullNodeRel);
          if (!seen.has(realFound)) queue.push(realFound);
        }
      }
    }
  } catch {
    /* package may not be installed in synthetic test fixtures */
  }
  return [...new Set(critical)].sort();
}

function estimateExcludedSavings(rootDir, declaredDeps, exclusions) {
  const nodeModulesDir = path.resolve(rootDir, "node_modules");
  if (!existsSync(nodeModulesDir)) return { bytes: 0, files: 0 };
  let bytes = 0;
  let files = 0;

  const inspectPkgDir = (pkgName) => {
    const pkgDir = path.join(nodeModulesDir, ...pkgName.split("/"));
    if (!existsSync(pkgDir)) return;
    let realPkgDir;
    try {
      realPkgDir = realpathSync.native(pkgDir);
    } catch {
      return;
    }
    const stack = [realPkgDir];
    while (stack.length > 0) {
      const cur = stack.pop();
      for (const entry of readdirSync(cur, { withFileTypes: true })) {
        const full = path.join(cur, entry.name);
        if (entry.isDirectory()) {
          stack.push(full);
        } else if (entry.isFile()) {
          const relInside = path.relative(realPkgDir, full).replaceAll("\\", "/");
          const nodeRel = `node_modules/${pkgName}/${relInside}`;
          if (exclusions.some((pat) => globMatchesPath(pat, nodeRel))) {
            try {
              bytes += lstatSync(full).size;
              files += 1;
            } catch {
              /* ignore */
            }
          }
        }
      }
    }
  };

  for (const dep of declaredDeps) inspectPkgDir(dep);
  return { bytes, files };
}

/**
 * Verifies an `electron-builder.yml` configuration against the proven required runtime packages
 * and their runtime-critical files. Reports violations if ANY required package or file is excluded.
 */
export function verifyBuilderConfig({ rootDir, builderConfigPath, requiredRuntimePackages, declaredDependencies }) {
  const resolvedConfig = path.resolve(rootDir, builderConfigPath ?? "electron-builder.yml");
  if (!existsSync(resolvedConfig)) {
    return {
      ok: false,
      configPath: path.relative(rootDir, resolvedConfig).replaceAll("\\", "/"),
      exclusions: [],
      electronLanguages: [],
      excludedRequiredPackages: [],
      excludedRequiredFiles: [],
      violations: ["找不到 electron-builder 配置文件"],
      estimatedExcludedBytes: 0,
      estimatedExcludedFiles: 0,
    };
  }

  const parsed = parseElectronBuilderYaml(readFileSync(resolvedConfig, "utf8"));
  const exclusions = parsed.files
    .filter((entry) => entry.startsWith("!"))
    .map((entry) => entry.slice(1));

  const excludedRequiredPackages = [];
  const excludedRequiredFiles = [];
  const violations = [];

  for (const pkg of requiredRuntimePackages) {
    const criticalFiles = collectPackageRuntimeCriticalFiles(rootDir, pkg);
    let pkgFlagged = false;
    for (const relFile of criticalFiles) {
      const matched = exclusions.find((pat) => globMatchesPath(pat, relFile));
      if (matched) {
        pkgFlagged = true;
        excludedRequiredFiles.push({ package: pkg, file: relFile, matchedExclusion: `!${matched}` });
        violations.push(`配置错误：运行时必需文件 ${relFile} 被排除规则 !${matched} 误排除`);
      }
    }
    if (pkgFlagged) excludedRequiredPackages.push(pkg);
  }

  for (const coreFile of ["out/main/index.js", "out/preload/index.js", "out/renderer/index.html", "package.json"]) {
    const matched = exclusions.find((pat) => globMatchesPath(pat, coreFile));
    if (matched) {
      excludedRequiredFiles.push({ package: "<app>", file: coreFile, matchedExclusion: `!${matched}` });
      violations.push(`配置错误：应用产物 ${coreFile} 被排除规则 !${matched} 误排除`);
    }
  }

  const savings = estimateExcludedSavings(rootDir, declaredDependencies, exclusions);
  return {
    ok: violations.length === 0,
    configPath: path.relative(rootDir, resolvedConfig).replaceAll("\\", "/"),
    exclusions: exclusions.map((e) => `!${e}`),
    electronLanguages: parsed.electronLanguages,
    excludedRequiredPackages,
    excludedRequiredFiles,
    violations,
    estimatedExcludedBytes: savings.bytes,
    estimatedExcludedFiles: savings.files,
  };
}

/**
 * Main R49 static runtime dependency analyzer.
 * Analyzes `out/main`, `out/preload`, and reachable `src/main` / `src/preload` source files,
 * proves required vs unused `dependencies`, and audits `electron-builder.yml` exclusions.
 */
export function analyzeRuntimeDependencies(options = {}) {
  const rootDir = path.resolve(options.rootDir ?? process.cwd());
  const pkgJsonPath = path.join(rootDir, "package.json");
  const pkgJson = JSON.parse(readFileSync(pkgJsonPath, "utf8"));
  const declaredDependencies = Object.keys(pkgJson.dependencies ?? {}).sort();
  const declaredSet = new Set(declaredDependencies);

  const builtMain = analyzeBuiltDir(rootDir, "out/main");
  const builtPreload = analyzeBuiltDir(rootDir, "out/preload");
  const builtArtifactsAnalyzed = builtMain.files.length > 0 || builtPreload.files.length > 0;

  const sourceMain = analyzeSourceEntryClosure(rootDir, "src/main/index.ts");
  const sourcePreload = analyzeSourceEntryClosure(rootDir, "src/preload/index.ts");

  const directRuntimeSet = new Set([
    ...builtMain.packages,
    ...builtPreload.packages,
    ...sourceMain.packages,
    ...sourcePreload.packages,
  ]);
  const requiredRuntimePackages = resolveTransitiveDependencies(rootDir, [...directRuntimeSet]);
  const requiredSet = new Set(requiredRuntimePackages);

  const unusedRuntimeDependencies = declaredDependencies.filter((dep) => !requiredSet.has(dep));
  const undeclaredRuntimePackages = [...directRuntimeSet].filter((pkg) => !declaredSet.has(pkg)).sort();

  const recommendedExclusions = [
    ...unusedRuntimeDependencies.map((dep) => `!node_modules/${dep}/**/*`),
    ...DEFAULT_DEV_EXCLUSIONS,
  ];

  const builderAudit = verifyBuilderConfig({
    rootDir,
    builderConfigPath: options.builderConfigPath ?? "electron-builder.yml",
    requiredRuntimePackages,
    declaredDependencies,
  });

  const violations = [...builderAudit.violations];
  if (undeclaredRuntimePackages.length > 0) {
    violations.push(`发现未在 dependencies 声明的运行时模块：${undeclaredRuntimePackages.join(", ")}`);
  }

  return {
    ok: violations.length === 0,
    rootDir,
    builtArtifactsAnalyzed,
    builtArtifactFiles: [...builtMain.files, ...builtPreload.files],
    declaredDependencies,
    runtimeImportsFromBuild: {
      main: builtMain.packages,
      preload: builtPreload.packages,
    },
    runtimeImportsFromSource: {
      main: sourceMain.packages,
      preload: sourcePreload.packages,
      sourceFilesScanned: sourceMain.filesScanned + sourcePreload.filesScanned,
    },
    requiredRuntimePackages,
    unusedRuntimeDependencies,
    undeclaredRuntimePackages,
    recommendedExclusions,
    builderAudit,
    violations,
  };
}

const isMainModule =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMainModule) {
  const report = analyzeRuntimeDependencies({ rootDir: process.cwd() });
  console.log(JSON.stringify(report, null, 2));
  if (!report.ok) {
    process.exitCode = 1;
  }
}
