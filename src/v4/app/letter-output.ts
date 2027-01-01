import type { LetterTrial, MediaFrameRate, MediaTools } from "../media";
import { LOCAL_INPUT_OPTIONS, runMediaBuffer } from "../media/process";
import { bandBytes, bandHeight, bandWidth, measureLetterBand } from "./letter-motion-edge";

export type TrialWindow = {
  first: number;
  total: number;
  rate: MediaFrameRate;
  mapping: LetterTrial;
};

export type TrialReview =
  | { status: "unavailable"; reason: string }
  | { status: "ready"; window: TrialWindow; url: string; motion: ReturnType<typeof measureLetterBand> };

// This is a second measurement, on the encoded composite. Never substitute
// either rehearsal anchors or measurements of the selected source.
export async function measureTrialOutput(path: string, window: TrialWindow, tools: MediaTools) {
  const {first, total, rate, mapping: {outputFrames: n}} = window;
  const fps = rate.num / rate.den;
  const unknown = (reason: string) => ({status: "unknown" as const, reason});
  if (!Number.isSafeInteger(first) || first < 0 || !Number.isSafeInteger(n) || n <= 0 ||
      !Number.isSafeInteger(total) || first+n > total || !Number.isFinite(fps) || fps <= 0 ||
      n > 1440 || n / fps > 20 + 1 / fps)
    return unknown("成片区间超出纸边复测范围，请逐帧查看。");

  // The verified CFR export starts at zero. Seek inside the preceding frame
  // so rounding the seek timestamp cannot discard the requested first frame.
  const seek = (Math.max(0, first - 0.25) / fps).toFixed(6);
  const vf = "scale=640:360:flags=area,format=gray,crop="+bandWidth+":"+bandHeight+":0:156";
  try {
    const bytes = await runMediaBuffer(tools.ffmpegPath, [
      "-nostdin","-v","error",...LOCAL_INPUT_OPTIONS,"-ss",seek,"-i",path,
      "-map","0:v:0","-an","-sn","-dn","-frames:v",String(n),"-vf",vf,
      "-fps_mode","passthrough","-pix_fmt","gray","-f","rawvideo","pipe:1",
    ], AbortSignal.timeout(45_000), n*bandBytes);
    if (bytes.length !== n*bandBytes) return unknown("成片解码帧不足，无法复核节拍。");
    return measureLetterBand(bytes, fps);
  } catch {
    return unknown("未能完整解码试剪片段，请在下方连看复核。");
  }
}
