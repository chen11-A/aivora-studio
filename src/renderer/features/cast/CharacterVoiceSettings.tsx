import { useMemo } from "react";
import type { Asset, ProjectWorkspace } from "@shared/types/domain";
import { VOICE_PRESETS } from "../../lib/human-labels";
import { useStudioStore } from "../../store/useStudioStore";
import { useCreativeDecisions } from "../story/useCreativeDecisions";
import { CastV3ProfilePanel } from "./CastV3ProfilePanel";
import { CharacterVoicePreview } from "./voice-preview";

export function CharacterVoiceSettings({ workspace, actor }: { workspace: ProjectWorkspace; actor: Asset }) {
  const editAsset = useStudioStore(s => s.editAsset);
  const scope = useMemo(() => ({ projectId: workspace.project.id, actorId: actor.id }), [workspace.project.id, actor.id]);
  const { rows, busy, notice, refresh, record } = useCreativeDecisions(scope);
  const voice = rows.find(row => row.topic === "voice");
  const locked = voice?.status === "accepted" || voice?.status === "changed";
  const disabled = locked || busy || !!workspace.readOnlyReason || !voice;
  const custom = actor.voiceId && !VOICE_PRESETS.some(v => v.id === actor.voiceId);

  return <div className="flex flex-col gap-1 text-[11px]">
    <div className="flex items-center gap-1.5">
      <select aria-label="默认配音声线" disabled={disabled} value={actor.voiceId ?? ""}
        onChange={event => editAsset({ assetId: actor.id, voiceId: event.target.value || null })}
        className="input-field h-9 min-w-0 flex-1 py-1 px-2.5 text-[12px]">
        {custom && <option value={actor.voiceId!}>{actor.voiceId}</option>}
        {VOICE_PRESETS.map(v => <option key={v.id} value={v.id}>{v.label}</option>)}
      </select>
      <CharacterVoicePreview workspace={workspace} actor={actor} />
    </div>
    {actor.voiceProfile?.voiceId && actor.voiceProfile.voiceId !== actor.voiceId && <button type="button"
      disabled={disabled} className="btn-secondary self-start"
      onClick={() => editAsset({ assetId: actor.id, voiceId: actor.voiceProfile!.voiceId })}>
      将已保存的音色 ID 用于默认配音
    </button>}
    {voice && <div className="flex items-center gap-2">
      <button className="btn-secondary shrink-0" type="button" disabled={busy || (!locked && !!voice.blocked)}
        onClick={() => void record(voice, !locked)}>{locked ? "解除声线锁定" : "锁定已保存声线"}</button>
      <span className="text-[var(--text-muted)] break-all">{voice.blocked || voice.summary} · 记录 {voice.revision}</span>
    </div>}
    <p className="text-[var(--text-muted)]">试听使用本集已采用配音。锁定影响本作品各集的默认声线与已保存档案，未保存输入不计入。</p>
    {notice && <p role="alert">{notice} <button type="button" className="underline" onClick={refresh}>刷新</button></p>}
    <CastV3ProfilePanel asset={actor} voiceDisabled={disabled}
      onSave={patch => editAsset({ assetId: actor.id, ...patch })} />
  </div>;
}
