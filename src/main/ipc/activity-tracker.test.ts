import { spawn, spawnSync } from "node:child_process";
import { expect, it } from "vitest";
import { activeIpcActivityCount, canRunAssetCleanup, withTrackedActivity } from "./activity-tracker";

it("blocks cleanup for the full lifetime of an asynchronous local render", async () => {
  let finish!: () => void;
  const render = withTrackedActivity(() => new Promise<void>((resolve) => { finish = resolve; }));
  expect(activeIpcActivityCount()).toBe(1);
  await withTrackedActivity(() => expect(canRunAssetCleanup(false)).toBe(false));
  expect(canRunAssetCleanup(true)).toBe(false);
  finish();
  await render;
  await withTrackedActivity(() => expect(canRunAssetCleanup(false)).toBe(true));
  expect(activeIpcActivityCount()).toBe(0);
});

it.skipIf(spawnSync("ffmpeg", ["-version"], { windowsHide: true }).status !== 0)("blocks cleanup while an actual FFmpeg render remains active", async () => {
  const child = spawn("ffmpeg", ["-hide_banner", "-re", "-f", "lavfi", "-i", "color=s=64x64:r=10", "-t", "1", "-f", "null", "-"], { windowsHide: true, stdio: ["ignore", "ignore", "pipe"] });
  const render = withTrackedActivity(() => new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", resolve);
  }));
  try {
    await new Promise<void>((resolve, reject) => {
      child.stderr.once("data", () => resolve());
      child.once("error", reject);
    });
    await withTrackedActivity(() => expect(canRunAssetCleanup(false)).toBe(false));
    expect(await render).toBe(0);
    await withTrackedActivity(() => expect(canRunAssetCleanup(false)).toBe(true));
  } finally { if (child.exitCode === null) child.kill(); }
}, 10000);
