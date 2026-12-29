import { afterEach, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readSafeFileBytesWithIdentity } from "./shared-library-safe-io";

const state = vi.hoisted(() => ({ short: false }));
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return { ...fs, readSync: (...args: Parameters<typeof fs.readSync>) =>
    state.short ? 0 : fs.readSync(...args) };
});
afterEach(() => { state.short = false; });
it("rejects premature EOF without publishing partial bytes or modifying the source", () => {
  const dir = mkdtempSync(join(tmpdir(), "library-short-"));
  try {
    const file = join(dir, "素材");
    writeFileSync(file, "original");
    expect(readSafeFileBytesWithIdentity(file, 8).buf.toString()).toBe("original");
    state.short = true;
    expect(() => readSafeFileBytesWithIdentity(file, 8)).toThrow("读取期间");
    state.short = false;
    expect(readFileSync(file, "utf8")).toBe("original");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
