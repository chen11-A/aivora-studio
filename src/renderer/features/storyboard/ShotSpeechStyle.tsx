import type { ShotSpeechFreshness } from "@shared/media-selection";
import { SPEECH_STYLE_MAX, SPEECH_STYLE_SKIPPED, supportsSpeechStyle } from "@shared/speech-style";
import type { Shot } from "@shared/types/domain";
import { useStudioStore } from "../../store/useStudioStore";

export function ShotSpeechStyle({ shot, status }: { shot: Shot; status: ShotSpeechFreshness | null }) {
  const editShot = useStudioStore((s) => s.editShot);
  const center = useStudioStore((s) => s.modelCenter);
  const route = center?.routing.tts;
  const provider = center?.providers.find((p) => p.id === route?.sourceId);
  const unsupported = route && (!provider || !supportsSpeechStyle({ ...provider, modelId: route.modelId }));
  return (
    <div className="min-w-0 text-[11px] text-[var(--text-secondary)]">
      <label className="flex items-center gap-2">
        <span className="shrink-0">怎么说</span>
        <input
          type="text"
          value={shot.speechStyle ?? ""}
          maxLength={SPEECH_STYLE_MAX}
          onChange={(e) => editShot({ shotId: shot.id, speechStyle: e.target.value })}
          placeholder="可选，如：压低声音，尾音稍停"
          className="min-w-0 flex-1 rounded-md bg-[var(--bg-surface)] px-2 py-1 text-[var(--text-primary)]"
        />
      </label>
      {unsupported && shot.speechStyle?.trim() && <div className="mt-1 text-[var(--accent-amber-ink)]">{SPEECH_STYLE_SKIPPED}</div>}
      {status?.styleChanged && <div className="mt-1">{status.label}</div>}
    </div>
  );
}
