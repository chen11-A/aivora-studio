import { useEffect, useRef, useState } from "react";
import { Square, Volume2 } from "lucide-react";
import { resolveEffectiveSpeechTake } from "@shared/media-selection";
import type { Asset, ProjectWorkspace } from "@shared/types/domain";
import { getDesktopClient } from "../../lib/desktop-client";
import { useStudioStore } from "../../store/useStudioStore";

function currentLine(ws: ProjectWorkspace, episodeId: string, actor: Asset) {
  const uniqueName = actor.name.trim() && ws.assets.filter(
    (a) => a.kind === "character" && a.name.trim() === actor.name.trim(),
  ).length === 1;
  for (const shot of ws.shots) {
    if (shot.episodeId !== episodeId || shot.speakerStatus !== "confirmed" ||
        !shot.dialogue.trim() || !shot.selectedSpeechTakeId) continue;
    if (shot.speakerAssetId ? shot.speakerAssetId !== actor.id :
      !uniqueName || shot.speaker.trim() !== actor.name.trim()) continue;
    const { take, status } = resolveEffectiveSpeechTake(shot, ws.takes, ws.assets);
    if (status.state === "ready" && take?.mediaPath && !/\.svg$/i.test(take.mediaPath)) {
      const start = Math.max(0, shot.speechOffsetSec ?? 0);
      const end = shot.speechTrimEndSec ?? null;
      if (end !== null && end <= start + 0.01) continue;
      return { take, text: shot.dialogue, start, end };
    }
  }
  return null;
}

export function CharacterVoicePreview({ workspace, actor }: { workspace: ProjectWorkspace; actor: Asset }) {
  const episodeId = useStudioStore((s) => s.activeEpisodeId) ?? workspace.episodes[0]?.id;
  const line = episodeId ? currentLine(workspace, episodeId, actor) : null;
  const src = line ? getDesktopClient().mediaUrl(workspace.project.id, line.take.mediaPath) : "";
  const start = line?.start ?? 0;
  const end = line?.end ?? null;
  return <SpeechButton key={line ? `${line.take.id}:${start}:${end}` : "none"}
    src={src} text={line?.text ?? ""} start={start} end={end} />;
}

function SpeechButton({ src, text, start, end }: { src: string; text: string; start: number; end: number | null }) {
  const audio = useRef<HTMLAudioElement | null>(null);
  const [playing, setPlaying] = useState(false);
  const showToast = useStudioStore((s) => s.showToast);
  useEffect(() => {
    const player = audio.current;
    return () => { player?.pause(); };
  }, [src]);

  function toggle() {
    const player = audio.current;
    if (!player) return;
    if (!player.paused) { player.pause(); return; }
    player.currentTime = start;
    void player.play().catch((error: unknown) => {
      if (audio.current !== player || (error instanceof Error && error.name === "AbortError")) return;
      setPlaying(false);
      showToast("配音播放失败，请在分镜页检查这条音频。");
    });
  }

  return <>
    <button type="button" data-testid="btn-preview-voice" disabled={!src} onClick={toggle}
      className="btn-secondary h-9 px-2.5 text-[11px] shrink-0"
      title={src ? `试听本集已采用的配音：${text}` : "本集暂无可试听的台词，请先在分镜页确认说话人并采用配音。"}>
      {playing ? <Square className="w-3.5 h-3.5" /> : <Volume2 className="w-3.5 h-3.5" />}
      <span>{!src ? "暂无配音" : playing ? "停止" : "试听本集"}</span>
    </button>
    {src && <audio ref={audio} preload="none"
      src={end !== null ? `${src}#t=${start},${end}` : src}
      onPlaying={() => setPlaying(true)}
      onTimeUpdate={(event) => {
        const player = event.currentTarget;
        if (end !== null && player.currentTime >= end) player.pause();
      }}
      onPause={() => setPlaying(false)} onEnded={() => setPlaying(false)} onError={() => setPlaying(false)} />}
  </>;
}
