/**
 * Continuous Room Tone & Shared Space Reverb helpers (anti-dead-air across cuts):
 * - Generates a subtle -38dB to -44dB continuous room-tone ambience bed spanning an entire scene
 *   so TTS clips and native audio cuts never drop into abrupt digital silence.
 * - Provides lightweight FFmpeg `aecho` spatial reverb presets and 3-frame equal-power crossfades.
 */

export type RoomTonePreset = "quiet_room" | "hall_reverb" | "night_exterior" | "rain_window" | "none";

export function inferRoomTonePreset(sceneText: string): RoomTonePreset {
  const t = sceneText;
  if (/雨|暴雨|檐|窗外/.test(t)) return "rain_window";
  if (/大殿|祠堂|公堂|洞|厅堂|宫|庙/.test(t)) return "hall_reverb";
  if (/山|江|河|桥|街|巷|林|夜|院/.test(t)) return "night_exterior";
  if (/室|屋|房|卧|书房|茶|办公/.test(t)) return "quiet_room";
  return "quiet_room";
}

/**
 * FFmpeg lavfi source expression for continuous subtle room tone matching a scene's acoustic floor.
 */
export function buildRoomToneLavfiSource(preset: RoomTonePreset, durationSec: number): string | null {
  if (preset === "none") return null;
  const dur = Math.max(0.5, durationSec).toFixed(3);
  switch (preset) {
    case "hall_reverb":
      return `anoisesrc=color=brown:amplitude=0.014:sample_rate=48000:duration=${dur}`;
    case "rain_window":
      return `anoisesrc=color=pink:amplitude=0.024:sample_rate=48000:duration=${dur}`;
    case "night_exterior":
      return `anoisesrc=color=brown:amplitude=0.018:sample_rate=48000:duration=${dur}`;
    case "quiet_room":
      return `anoisesrc=color=brown:amplitude=0.008:sample_rate=48000:duration=${dur}`;
  }
}

/**
 * Subtle shared room filter (lowpass + gentle `aecho` for halls/rooms) so dry TTS matches physical space.
 */
export function buildSharedSpaceAudioFilter(preset: RoomTonePreset): string {
  switch (preset) {
    case "hall_reverb":
      return "aecho=0.82:0.75:45|90:0.18|0.10";
    case "quiet_room":
      return "aecho=0.88:0.65:18:0.08";
    case "rain_window":
      return "lowpass=f=6500,aecho=0.86:0.70:22:0.08";
    case "night_exterior":
      return "highpass=f=70,lowpass=f=7200";
    case "none":
      return "anull";
  }
}

/**
 * 3-frame (~0.10s at 30fps) micro fade-in/out preventing click/pop artifacts at hard dialogue splice points.
 */
export function buildDialogueMicroFadeFilter(clipDurationSec: number, fps = 30): string {
  const fadeSec = Math.min(0.12, Math.max(0.02, 3 / Math.max(1, fps)));
  const outStart = Math.max(0, clipDurationSec - fadeSec);
  return `afade=t=in:st=0:d=${fadeSec.toFixed(3)},afade=t=out:st=${outStart.toFixed(3)}:d=${fadeSec.toFixed(3)}`;
}
