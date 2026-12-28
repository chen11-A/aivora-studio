import fs from "node:fs";
import process from "node:process";
import { setInterval } from "node:timers";
import { createRequire } from "node:module";
import ts from "typescript";
const load = createRequire(import.meta.url);
load.extensions[".ts"] = (module, file) => module._compile(ts.transpileModule(fs.readFileSync(file, "utf8"), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true } }).outputText, file);
const { acquireProjectWriteLock } = load("../project-write-lock.ts");
try {
  const release = acquireProjectWriteLock(process.argv[2], undefined, process.argv[4]);
  if (process.argv[3] === "hold") {
    globalThis.__aivoraHeldLock = release;
    process.stdout.write("READY\n");
    setInterval(() => { if (!globalThis.__aivoraHeldLock) process.exit(1); }, 1000);
  }
  else { release(); process.stdout.write("OPEN\n"); }
} catch (error) { process.stdout.write(`BLOCKED:${error.message}\n`); }
