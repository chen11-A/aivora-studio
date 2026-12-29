import type {
  AspectRatio,
  ColorGradePreset,
  ShotFrameCadence,
  ShotImpactFx,
} from "../../shared/types/domain";
import { videoDimensions } from "./subtitles";

/**
 * Builds deterministic FFmpeg video filters for v2.4/v3.2 cinematic controls:
 * - Speed ramping (`0.5x`–`2.0x`) via `setpts`
 * - Stylized stop-motion frame cadence (`12fps` / `8fps` step-hold on the normalized export timeline with a fixed output duration)
 * - Impact FX (`shake_light` / `shake_heavy` bounded crop + `impact_flash` opening white flash)
 * - 5 cinematic color grades (`noir_suspense` / `warm_ancient` / `cyber_neon` / `vintage_film` / `bw_flashback`)
 * - Intentional tail freeze hold (`tpad=stop_mode=clone`)
 */
export function buildFrameCadenceFilter(
  cadence: ShotFrameCadence | undefined,
  targetFps = 30,
): string | null {
  if (!cadence || cadence === "native") return null;
  const outFps = Number.isFinite(targetFps) && targetFps >= 1 ? Math.round(targetFps) : 30;
  if (cadence === "stop_motion_12fps") return `fps=12:round=up,fps=${outFps}`;
  if (cadence === "stop_motion_8fps") return `fps=8:round=up,fps=${outFps}`;
  return null;
}

export function buildPlaybackRateVideoFilter(playbackRate: number | undefined): string | null {
  const rate = Number(playbackRate ?? 1);
  if (!Number.isFinite(rate) || Math.abs(rate - 1) < 0.01) return null;
  const clamped = Math.max(0.5, Math.min(2, rate));
  const ptsFactor = (1 / clamped).toFixed(4);
  return `setpts=${ptsFactor}*PTS`;
}

export function buildPlaybackRateAudioFilter(playbackRate: number | undefined): string | null {
  const rate = Number(playbackRate ?? 1);
  if (!Number.isFinite(rate) || Math.abs(rate - 1) < 0.01) return null;
  const clamped = Number(Math.max(0.5, Math.min(2, rate)).toFixed(2));
  return `atempo=${clamped}`;
}

export function buildColorGradeFilter(preset: ColorGradePreset | undefined): string | null {
  if (!preset || preset === "none") return null;
  if (preset === "noir_suspense") {
    return "eq=contrast=1.18:brightness=-0.04:saturation=0.76,colorbalance=rs=-0.06:gs=-0.01:bs=0.08:rh=-0.03:bh=0.05";
  }
  if (preset === "warm_ancient") {
    return "eq=contrast=1.06:brightness=0.02:saturation=1.14,colorbalance=rs=0.07:gs=0.03:bs=-0.06:rh=0.08:gh=0.03:bh=-0.06";
  }
  if (preset === "cyber_neon") {
    return "eq=contrast=1.22:saturation=1.35,colorbalance=rs=0.06:gs=-0.04:bs=0.10:rh=0.08:bh=0.10";
  }
  if (preset === "vintage_film") {
    return "eq=contrast=0.94:brightness=0.02:saturation=0.82,colorbalance=rs=0.08:gs=0.05:bs=-0.08:rm=0.04:gm=0.02:bm=-0.04";
  }
  if (preset === "bw_flashback") {
    return "hue=s=0,eq=contrast=1.22:brightness=-0.02";
  }
  return null;
}

export function buildImpactFxFilter(
  impactFx: ShotImpactFx | undefined,
  aspectRatio: AspectRatio,
): string | null {
  if (!impactFx || impactFx === "none") return null;
  const [w, h] = videoDimensions(aspectRatio);
  if (impactFx === "impact_flash") {
    return "fade=t=in:st=0:d=0.28:color=white";
  }
  if (impactFx === "shake_light") {
    // Margin = 24px on every side; max shake amplitude = 16px -> strictly in-bounds for every frame
    const sw = w + 48;
    const sh = h + 48;
    return `scale=${sw}:${sh},crop=${w}:${h}:'24+if(lt(t,0.75),16*(1-t/0.75)*sin(t*44),0)':'24+if(lt(t,0.75),12*(1-t/0.75)*cos(t*37),0)'`;
  }
  if (impactFx === "shake_heavy") {
    // Margin = 36px on every side; max shake amplitude = 30px -> strictly in-bounds for every frame
    const sw = w + 72;
    const sh = h + 72;
    return `scale=${sw}:${sh},crop=${w}:${h}:'36+if(lt(t,0.90),30*(1-t/0.90)*sin(t*54),0)':'36+if(lt(t,0.90),26*(1-t/0.90)*cos(t*45),0)'`;
  }
  return null;
}

/**
 * Appends optional v2.4/v3.2 cinematic filters (stop-motion cadence + color grade + impact FX) to an
 * already-normalized WxH yuv420p filter chain while keeping final pixel format strictly `yuv420p`.
 */
export function appendCinematicVideoFilters(
  baseFilter: string,
  opts: {
    aspectRatio: AspectRatio;
    colorGradePreset?: ColorGradePreset;
    impactFx?: ShotImpactFx;
    frameCadence?: ShotFrameCadence;
  },
): string {
  const extra: string[] = [];
  const cadence = buildFrameCadenceFilter(opts.frameCadence);
  if (cadence) extra.push(cadence);
  const grade = buildColorGradeFilter(opts.colorGradePreset);
  if (grade) extra.push(grade);
  const fx = buildImpactFxFilter(opts.impactFx, opts.aspectRatio);
  if (fx) extra.push(fx);
  if (extra.length === 0) return baseFilter;
  return `${baseFilter},${extra.join(",")},format=yuv420p`;
}
