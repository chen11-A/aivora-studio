import { cpus } from "node:os";
import type {
  HardwareEncoderId,
  HardwareEncoderPreference,
  HardwareEncoderProbeResult,
} from "../../shared/types/v24-cinematics";
import { runMediaBinary } from "./ffmpeg-locator";
import { BASE_FFMPEG, VIDEO_ENC } from "./ffmpeg-presets";
import { mediaFileRevision } from "./media-tool-pair";

const ENCODER_LABELS: Record<HardwareEncoderId, string> = {
  h264_nvenc: "NVIDIA NVENC 硬件加速",
  h264_qsv: "Intel QSV 核显加速",
  h264_amf: "AMD AMF 显卡加速",
  h264_vaapi: "Linux VA-API 硬件加速",
  libx264: "CPU 确定性软编（libx264）",
};

const probeCache = new Map<string, { revision: string; result: HardwareEncoderProbeResult }>();

function adaptiveCpuThreads(): string {
  const count = Math.max(2, Math.min(6, cpus().length || 2));
  return String(count);
}

export function buildVideoEncoderArgs(encoderId: HardwareEncoderId): string[] {
  if (encoderId === "h264_nvenc") {
    return ["-c:v", "h264_nvenc", "-preset", "p4", "-cq", "21", "-pix_fmt", "yuv420p", "-r", "30", "-video_track_timescale", "15360"];
  }
  if (encoderId === "h264_qsv") {
    return ["-c:v", "h264_qsv", "-preset", "medium", "-global_quality", "22", "-pix_fmt", "yuv420p", "-r", "30", "-video_track_timescale", "15360"];
  }
  if (encoderId === "h264_amf") {
    return ["-c:v", "h264_amf", "-quality", "balanced", "-rc", "cqp", "-qp_i", "21", "-qp_p", "21", "-pix_fmt", "yuv420p", "-r", "30", "-video_track_timescale", "15360"];
  }
  if (encoderId === "h264_vaapi") {
    return ["-c:v", "h264_vaapi", "-qp", "21", "-r", "30", "-video_track_timescale", "15360"];
  }
  return [
    ...VIDEO_ENC.slice(0, VIDEO_ENC.indexOf("-threads")),
    "-threads",
    adaptiveCpuThreads(),
  ];
}

export function injectVaapiDeviceAndUploadArgs(args: string[], encoderId: HardwareEncoderId): string[] {
  if (encoderId !== "h264_vaapi") return args;
  const out = [...args];
  if (!out.includes("-vaapi_device")) {
    const firstInput = out.indexOf("-i");
    const insertAt = firstInput >= 0 ? Math.max(0, firstInput - (out[firstInput - 2] === "-f" ? 2 : 0)) : 0;
    out.splice(insertAt, 0, "-vaapi_device", "/dev/dri/renderD128");
  }
  const vfIdx = out.indexOf("-vf");
  if (vfIdx >= 0 && out[vfIdx + 1] && !out[vfIdx + 1]!.includes("hwupload")) {
    out[vfIdx + 1] = `${out[vfIdx + 1]},format=nv12,hwupload`;
  } else if (vfIdx < 0 && !out.includes("-filter_complex") && !out.includes("-filter_complex_script") && !out.includes("-/filter_complex")) {
    const cvIdx = out.indexOf("-c:v");
    if (cvIdx >= 0) out.splice(cvIdx, 0, "-vf", "format=nv12,hwupload");
  }
  return out;
}

async function smokeTestEncoder(
  ffmpegPath: string,
  encoderId: HardwareEncoderId,
): Promise<string | null> {
  try {
    const args: string[] = [
      ...BASE_FFMPEG,
      "-v", "error",
      "-f",
      "lavfi",
      "-i",
      "color=c=black:s=160x90:r=30:d=0.1",
      "-frames:v",
      "2",
    ];
    if (encoderId === "h264_vaapi") {
      args.push("-vaapi_device", "/dev/dri/renderD128", "-vf", "format=nv12,hwupload");
    }
    args.push(...buildVideoEncoderArgs(encoderId), "-f", "null", "-");
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 2500);
    try {
      await runMediaBinary(ffmpegPath, args, { signal: ctrl.signal, errorTailChars: 4096 });
      return null;
    } finally {
      clearTimeout(timer);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const useful = message.split(/\r?\n/).filter((line) => /driver does not support|minimum required|error creating|no device|not supported|cannot load|failed to initialise|failed to initialize/i.test(line));
    return (useful.length ? useful.join(" ") : message).replace(/\s+/g, " ").slice(0, 600) || "编码测试失败，原因未知";
  }
}

/**
 * Probes real usable hardware H.264 encoders by executing a 2-frame lavfi encode.
 * Never trusts `ffmpeg -encoders` text listing alone (which reports NVENC even on CPU-only VMs).
 */
export async function probeHardwareEncoders(
  ffmpegPath: string,
  forceRefresh = false,
): Promise<HardwareEncoderProbeResult> {
  const revision = mediaFileRevision(ffmpegPath);
  const cached = probeCache.get(ffmpegPath);
  if (!forceRefresh && revision && cached?.revision === revision) return cached.result;
  probeCache.delete(ffmpegPath);
  const candidates: Array<Exclude<HardwareEncoderId, "libx264">> =
    process.platform === "win32"
      ? ["h264_nvenc", "h264_qsv", "h264_amf"]
      : process.platform === "linux"
        ? ["h264_nvenc", "h264_qsv", "h264_vaapi"]
        : [];

  const available: HardwareEncoderId[] = [];
  const unavailableReasons: Partial<Record<HardwareEncoderId, string>> = {};
  for (const cand of candidates) {
    const reason = await smokeTestEncoder(ffmpegPath, cand);
    if (reason === null) available.push(cand);
    else unavailableReasons[cand] = reason;
  }
  const cpuReason = await smokeTestEncoder(ffmpegPath, "libx264");
  if (cpuReason === null) available.push("libx264");
  else unavailableReasons.libx264 = cpuReason;
  const selectedAutoEncoder = available[0];
  if (!selectedAutoEncoder)
    throw new Error(`硬件编码和 CPU 编码均不可用，请修复带 libx264 的 FFmpeg 后重新检测。原因：${cpuReason ?? "未知原因"}`);
  const result: HardwareEncoderProbeResult = {
    availableEncoders: available,
    selectedAutoEncoder,
    label: ENCODER_LABELS[selectedAutoEncoder],
    probedAt: new Date().toISOString(),
    unavailableReasons,
  };
  if (revision) {
    if (mediaFileRevision(ffmpegPath) !== revision)
      throw new Error("检测期间 FFmpeg 文件发生变化，请重新检测。");
    probeCache.set(ffmpegPath, { revision, result });
  }
  return result;
}

export async function resolvePreferredVideoEncoder(
  ffmpegPath: string,
  preference: HardwareEncoderPreference = "auto",
): Promise<{ encoderId: HardwareEncoderId; args: string[]; label: string }> {
  if (preference === "cpu_only") {
    return {
      encoderId: "libx264",
      args: buildVideoEncoderArgs("libx264"),
      label: ENCODER_LABELS.libx264,
    };
  }
  const probed = await probeHardwareEncoders(ffmpegPath);
  const chosen = probed.selectedAutoEncoder;
  return {
    encoderId: chosen,
    args: buildVideoEncoderArgs(chosen),
    label: ENCODER_LABELS[chosen],
  };
}

/**
 * Executes an FFmpeg encoding step using the preferred encoder and transparently falls back
 * to deterministic `libx264` if a hardware encoder fails at runtime.
 */
export async function runWithVideoEncoderFallback(params: {
  ffmpegPath: string;
  encoderId: HardwareEncoderId;
  buildArgs: (videoEncArgs: string[], encoderId: HardwareEncoderId) => string[];
  run: (bin: string, args: string[], opts?: { cwd?: string }) => Promise<unknown>;
  cwd?: string;
}): Promise<{ encoderUsed: HardwareEncoderId }> {
  try {
    const hwArgs = injectVaapiDeviceAndUploadArgs(
      params.buildArgs(buildVideoEncoderArgs(params.encoderId), params.encoderId),
      params.encoderId,
    );
    await params.run(params.ffmpegPath, hwArgs, { cwd: params.cwd });
    return { encoderUsed: params.encoderId };
  } catch (err) {
    const reason = err instanceof Error ? err.name + " " + err.message : String(err);
    if (params.encoderId === "libx264" ||
        /AbortError|MediaProcessAbortedError|取消|ENOSPC|EACCES|EPERM|no space left|disk full|permission denied|磁盘空间/i.test(reason)) throw err;
    await params.run(
      params.ffmpegPath,
      params.buildArgs(buildVideoEncoderArgs("libx264"), "libx264"),
      { cwd: params.cwd },
    );
    return { encoderUsed: "libx264" };
  }
}

export function clearHardwareEncoderProbeCache(): void {
  probeCache.clear();
}
