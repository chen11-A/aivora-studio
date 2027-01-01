import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { refineFilter } from "./letter-refine";

const cuts = { pullFirst: 2940, revealFirst: 3270 };

// A frame ID in luma, plus a brighter right-hand strip for the second actor.
// Sample two small patches instead of buffering a full two-minute raw master.
function markers(pull: boolean, reveal: boolean) {
  const graph = [
    "[0:v]scale=640:360:flags=neighbor,format=yuv420p[refine_in]",
    refineFilter({ pull, reveal, ...cuts }),
    "[refine_out]split[left][right]",
    "[left]crop=8:8:8:42[a]",
    "[right]crop=8:8:614:42[b]",
    "[a][b]hstack[markers]",
  ].join(";");
  const render = spawnSync(process.env.AIVORA_FFMPEG_PATH || process.env.FFMPEG_PATH || "ffmpeg",
    ["-v", "error", "-f", "lavfi", "-i",
      "nullsrc=size=64x36:r=30:d=112,geq=lum='20+4*mod(N,50)+if(gte(X,50),18,0)':cb=128:cr=128",
      "-filter_complex_threads", "2", "-filter_complex", graph, "-map", "[markers]",
      "-pix_fmt", "yuv420p", "-f", "rawvideo", "pipe:1"], { windowsHide: true });
  expect(render.status, render.stderr?.toString()).toBe(0);
  const size = 16 * 8 * 1.5;
  expect(render.stdout.length).toBe(3360 * size);
  return (frame: number, right = false) => render.stdout[frame * size + (right ? 8 : 0)];
}

describe("F 版局部试剪", () => {
  it("允许整体挪动，拒绝错距、分数、负数、时钟溢出与非布尔值，均关闭则直通", () => {
    const options = { ...cuts, pull: false, reveal: false };
    expect(refineFilter(options)).toBe("[refine_in]null[refine_out]");
    expect(() => refineFilter({ ...options, pull: true, pullFirst: 2941 })).toThrow(/剪点/);
    expect(() => refineFilter({ ...options, reveal: true, revealFirst: 3269 })).toThrow(/剪点/);
    expect(() => refineFilter({ ...options, reveal: 1 as unknown as boolean })).toThrow(/剪点/);
    for (const start of [-1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER - 500]) {
      expect(() => refineFilter({ ...options, pull: true, pullFirst: start, revealFirst: start + 330 })).toThrow(/剪点/);
    }
    expect(refineFilter({ ...options, reveal: true, pullFirst: 0, revealFirst: 330 })).toContain("start_frame=330");
  });

  it.each([[true, false], [false, true], [true, true]] as const)(
    "减缓夹持期 %s，构图渐退 %s，保持触纸、纸响、停稳、读字和口型时钟",
    (pull, reveal) => {
      const marker = markers(pull, reveal);
      // A bicubic pass can shift a flat luma patch by one code value. IDs
      // four levels apart leave a guard band, so a one-frame slip still fails.
      const stamp = (n: number) => 20 + 4 * (n % 50);
      for (let i = 0; i < 3360; i++) {
        if (pull && i >= 2940 + 24 && i < 2940 + 96) continue;
        if (reveal && i >= 3270 && i < 3270 + 55) {
          expect(Math.abs(marker(i)! - stamp(i))).toBeLessThanOrEqual(1);
          continue;
        }
        expect(marker(i)).toBe(stamp(i));
        expect(marker(i, true)).toBe(stamp(i) + 18);
      }
      expect(marker(2940 + 60)).toBe(stamp(2940 + (pull ? 52 : 60)));
      expect(marker(2940 + 69)).toBe(stamp(2940 + (pull ? 60 : 69)));
      expect(Math.abs(marker(3270, true)! - (stamp(3270) + (reveal ? 0 : 18)))).toBeLessThanOrEqual(1);
      expect(Math.abs(marker(3270 + 50, true)! - (stamp(3270 + 50) + 18))).toBeLessThanOrEqual(1);
    }, 20000);
});
