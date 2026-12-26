import { existsSync, mkdirSync, rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { probeFfmpegStatus, runMediaBinary } from "./ffmpeg-locator";
import { resolveEffectiveVideoDurationSec, type ProbedMediaInfo } from "./stream-duration";

/** A 24 fps recoded candidate. Do not use this path for pixel-locked footage. */
export async function spliceVideoSegmentRetake(params: {
  baseVideoAbsPath: string;
  replacementAbsPath: string;
  inSec: number;
  outSec: number;
  outputAbsPath: string;
}): Promise<{ ok: boolean; totalDurationSec: number; replacedDurationSec: number; message: string }> {
  if (!existsSync(params.baseVideoAbsPath)) {
    return { ok: false, totalDurationSec: 0, replacedDurationSec: 0, message: "原视频文件不存在" };
  }
  if (!existsSync(params.replacementAbsPath)) {
    return { ok: false, totalDurationSec: 0, replacedDurationSec: 0, message: "补拍替换片段不存在" };
  }
  const ff = await probeFfmpegStatus();
  if (!ff.available || !ff.ffmpegPath || !ff.ffprobePath) {
    return { ok: false, totalDurationSec: 0, replacedDurationSec: 0, message: ff.message };
  }

  const probe = JSON.parse(
    (
      await runMediaBinary(ff.ffprobePath, [
        "-v",
        "error",
        "-show_streams",
        "-show_format",
        "-of",
        "json",
        params.baseVideoAbsPath,
      ])
    ).stdout,
  ) as ProbedMediaInfo;
  const totalDur = resolveEffectiveVideoDurationSec(probe) ?? 0;
  const vStream = probe.streams?.find((s) => s.codec_type === "video") as
    | { width?: number; height?: number }
    | undefined;
  const hasAudio = Boolean(probe.streams?.some((s) => s.codec_type === "audio"));
  const width = vStream?.width ?? 1280;
  const height = vStream?.height ?? 720;

  const { inSec, outSec } = params;
  if (!Number.isFinite(inSec) || !Number.isFinite(outSec) || inSec < 0 || outSec > totalDur ||
      (inSec > 0 && inSec < 1 / 24) || (outSec < totalDur && totalDur - outSec < 1 / 24))
    return { ok: false, totalDurationSec: totalDur, replacedDurationSec: 0,
      message: "替换区间越界或前后不足一帧，请明确使用片头或片尾。" };
  const segDur = outSec - inSec;
  if (segDur + 1e-9 < 0.15) {
    return { ok: false, totalDurationSec: totalDur, replacedDurationSec: 0, message: "替换区间过短（至少需 0.15s）" };
  }

  const workDir = path.join(tmpdir(), `aivora-retake-${randomUUID().slice(0, 8)}`);
  mkdirSync(workDir, { recursive: true });
  try {
    const scalePad = `scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2,fps=24,setsar=1,format=yuv420p`;
    const parts: string[] = [];

    if (inSec > 0.04) {
      const pPre = path.join(workDir, "pre.mp4");
      await runMediaBinary(ff.ffmpegPath, [
        "-hide_banner", "-nostdin", "-y", "-i", params.baseVideoAbsPath,
        "-t", inSec.toFixed(3), "-an", "-vf", scalePad,
        "-c:v", "libx264", "-preset", "fast", "-crf", "17", pPre,
      ]);
      parts.push(pPre);
    }

    const pMid = path.join(workDir, "mid.mp4");
    await runMediaBinary(ff.ffmpegPath, [
      "-hide_banner", "-nostdin", "-y", "-i", params.replacementAbsPath,
      "-t", segDur.toFixed(3), "-an",
      "-vf", `${scalePad},tpad=stop_mode=clone:stop_duration=${segDur.toFixed(3)},trim=duration=${segDur.toFixed(3)},setpts=PTS-STARTPTS`,
      "-c:v", "libx264", "-preset", "fast", "-crf", "17", pMid,
    ]);
    parts.push(pMid);

    if (outSec < totalDur - 0.04) {
      const pPost = path.join(workDir, "post.mp4");
      await runMediaBinary(ff.ffmpegPath, [
        "-hide_banner", "-nostdin", "-y", "-ss", outSec.toFixed(3), "-i", params.baseVideoAbsPath,
        "-an", "-vf", `${scalePad},setpts=PTS-STARTPTS`,
        "-c:v", "libx264", "-preset", "fast", "-crf", "17", pPost,
      ]);
      parts.push(pPost);
    }

    const inputs = parts.flatMap((p) => ["-i", p]);
    const concatSpec = parts.map((_, i) => `[${i}:v:0]`).join("") + `concat=n=${parts.length}:v=1:a=0[vout]`;
    const args = ["-hide_banner", "-nostdin", "-y", ...inputs];
    if (hasAudio) {
      args.push(
        "-i", params.baseVideoAbsPath,
        "-filter_complex", concatSpec,
        "-map", "[vout]",
        "-map", `${parts.length}:a:0`,
        "-c:v", "libx264", "-preset", "fast", "-crf", "17", "-pix_fmt", "yuv420p",
        "-c:a", "copy", "-shortest", params.outputAbsPath,
      );
    } else {
      args.push(
        "-filter_complex", concatSpec,
        "-map", "[vout]",
        "-c:v", "libx264", "-preset", "fast", "-crf", "17", "-pix_fmt", "yuv420p",
        params.outputAbsPath,
      );
    }
    await runMediaBinary(ff.ffmpegPath, args, { timeoutMs: 120_000 });
    return {
      ok: true,
      totalDurationSec: Number(totalDur.toFixed(3)),
      replacedDurationSec: Number(segDur.toFixed(3)),
      message: `已制作 24 帧/秒重编码候选，替换 ${inSec.toFixed(2)}s–${outSec.toFixed(2)}s，请复核接点、时长和音轨`,
    };
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}
