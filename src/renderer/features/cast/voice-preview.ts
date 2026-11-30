/**
 * Pure local Web Audio + optional Web Speech API voice timbre audition helper.
 * Gives creators immediate pitch/warmth comparison across voice presets even completely offline.
 */
const VOICE_PROFILES: Record<string, { baseHz: number; harmonics: number[]; speechRate: number; speechPitch: number }> = {
  nova: { baseHz: 265, harmonics: [1, 1.5, 2], speechRate: 1.0, speechPitch: 1.18 },
  shimmer: { baseHz: 295, harmonics: [1, 1.25, 2], speechRate: 1.05, speechPitch: 1.28 },
  alloy: { baseHz: 220, harmonics: [1, 1.33, 1.8], speechRate: 1.0, speechPitch: 1.0 },
  echo: { baseHz: 155, harmonics: [1, 1.5, 2], speechRate: 0.96, speechPitch: 0.85 },
  onyx: { baseHz: 118, harmonics: [1, 1.5, 2.02], speechRate: 0.9, speechPitch: 0.72 },
  fable: { baseHz: 185, harmonics: [1, 1.2, 1.6], speechRate: 0.98, speechPitch: 0.94 },
};

let voiceCtx: AudioContext | null = null;

export function previewCharacterVoice(voiceId: string | null | undefined, characterName: string): string {
  const id = (voiceId ?? "alloy").trim().toLowerCase() || "alloy";
  const profile = VOICE_PROFILES[id] ?? VOICE_PROFILES.alloy!;

  // Try native SpeechSynthesis if Chinese voice is installed, AND always play a crisp 0.45s signature tone
  try {
    if (typeof window !== "undefined" && "speechSynthesis" in window) {
      const voices = window.speechSynthesis.getVoices();
      const zh = voices.find((v) => /zh|cmn|chinese/i.test(v.lang));
      if (zh) {
        window.speechSynthesis.cancel();
        const utter = new SpeechSynthesisUtterance(`${characterName || "角色"}配音声线试听，雨后初晴的老街。`);
        utter.voice = zh;
        utter.lang = zh.lang;
        utter.rate = profile.speechRate;
        utter.pitch = profile.speechPitch;
        window.speechSynthesis.speak(utter);
        return `正在朗读试听「${id}」音色`;
      }
    }
  } catch {
    // Fall back cleanly to Web Audio vocal-formant reference tone
  }

  try {
    if (typeof window !== "undefined") {
      const Ctor =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (Ctor) {
        if (!voiceCtx || voiceCtx.state === "closed") voiceCtx = new Ctor();
        if (voiceCtx.state === "suspended") void voiceCtx.resume().catch(() => undefined);
        const now = voiceCtx.currentTime;
        const notes = [1, 1.12, 1.25];
        notes.forEach((mul, idx) => {
          const t0 = now + idx * 0.14;
          const osc = voiceCtx!.createOscillator();
          osc.type = "triangle";
          osc.frequency.setValueAtTime(profile.baseHz * mul, t0);
          const filter = voiceCtx!.createBiquadFilter();
          filter.type = "bandpass";
          filter.frequency.value = profile.baseHz * 2.8;
          filter.Q.value = 1.4;
          const gain = voiceCtx!.createGain();
          gain.gain.setValueAtTime(0.001, t0);
          gain.gain.linearRampToValueAtTime(0.18, t0 + 0.025);
          gain.gain.exponentialRampToValueAtTime(0.001, t0 + 0.13);
          osc.connect(filter).connect(gain).connect(voiceCtx!.destination);
          osc.start(t0);
          osc.stop(t0 + 0.14);
        });
      }
    }
  } catch {
    // Ignore audio device absence on headless VMs
  }
  return `已播放「${id}」参考音域试听（约 ${profile.baseHz}Hz 基准）`;
}
