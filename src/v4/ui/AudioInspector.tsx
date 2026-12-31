import { Trash2, Volume2 } from "lucide-react";
import { useState } from "react";
import type { RevisionEdit, Snapshot } from "../app/contracts";
import { isSubtitleVoiceTrack } from "../subtitles";
import { isRetimed, ticksToSeconds, type TimelineClip } from "../timeline";

type Role = NonNullable<TimelineClip["audioRole"]>;
type Participation = NonNullable<TimelineClip["audio"]>["participation"];

const roles: Record<Role, string> = { dialogue: "对白", ambience: "环境", sfx: "音效", music: "配乐" };
const participation: Record<Participation, string> = {
  "native-mix": "原生混音（可能含对白）",
  "clean-ambient": "已确认无对白的环境声",
  replace: "由独立声音替换",
  mute: "静音",
};

export function AudioInspector({
  snapshot,
  clip,
  frameTick,
  frame,
  busy,
  edit,
  importAudio,
}: {
  snapshot: Snapshot;
  clip?: TimelineClip;
  frameTick: number;
  frame: number;
  busy: boolean;
  edit(command: RevisionEdit, description: string): void;
  importAudio(): void;
}) {
  const [asset, setAsset] = useState("");
  const [role, setRole] = useState<Role>("ambience");
  const [gain, setGain] = useState("0.5");
  const [move, setMove] = useState<Record<string, string>>({});
  const [pan, setPan] = useState<Record<string, string>>({});
  const [clipGain, setClipGain] = useState<Record<string, string>>({});
  const [trimOut, setTrimOut] = useState<Record<string, string>>({});

  const clips = snapshot.timeline.tracks
    .filter((track) => track.kind === "audio")
    .flatMap((track) => track.clips.map((c) => ({ track, clip: c })));

  return (
    <details className="panel audio-panel">
      <summary>独立声音轨 / 声音所有权</summary>
      <label className="row">
        <input
          type="checkbox"
          aria-label="对白优先"
          checked={snapshot.timeline.dialogueDucking === true}
          disabled={busy}
          onChange={(e) => edit({ type: "setDialogueDucking", enabled: e.target.checked }, "切换对白优先")}
        />
        对白优先
      </label>
      <small>按已标记且非静音的独立对白放置，环境/配乐 −9 dB，平滑进入与退出；无独立对白时不改变声音。</small>
      <p className="hint">原生混音不等于干净分轨。叠加外部对白前须由用户确认原声环境或明确静音/替换。</p>

      {clip && (
        <label className="field">
          选中视频原声
          <select
            aria-label="视频声音所有权"
            disabled={busy}
            value={clip.audio?.participation ?? (snapshot.timeline.audioMode === "tracks" ? "mute" : "native-mix")}
            onChange={(e) =>
              edit(
                {
                  type: "setVideoAudio",
                  clipId: clip.id,
                  audio: { participation: e.target.value as Participation, gain: clip.audio?.gain ?? 1 },
                },
                "修改声音所有权",
              )
            }
          >
            {Object.entries(participation).map(([value, label]) => (
              <option value={value} key={value} disabled={isRetimed(clip.retime) && (value === "native-mix" || value === "clean-ambient")}>
                {label}
              </option>
            ))}
          </select>
        </label>
      )}

      <div className="row wrap">
        <button onClick={importAudio} disabled={busy}>
          <Volume2 size={14} strokeWidth={1.75} aria-hidden="true" /> 导入独立音频
        </button>
        <select aria-label="独立音频素材" value={asset} onChange={(e) => setAsset(e.target.value)}>
          <option value="">选择音频</option>
          {snapshot.assets
            .filter((a) => a.kind === "audio")
            .map((a) => (
              <option key={a.id} value={a.id}>{a.name}</option>
            ))}
        </select>
        <select aria-label="音轨角色" value={role} onChange={(e) => setRole(e.target.value as Role)}>
          {Object.entries(roles).map(([value, label]) => (
            <option key={value} value={value}>{label}</option>
          ))}
        </select>
        <label className="row">
          音量倍率
          <input aria-label="音频音量倍率" type="number" min="0" max="2" step=".1" value={gain} onChange={(e) => setGain(e.target.value)} />
        </label>
        <button
          className="primary"
          disabled={busy || !asset || gain.trim() === "" || !Number.isFinite(Number(gain)) || Number(gain) < 0 || Number(gain) > 2}
          onClick={() =>
            edit(
              { type: "addAudio", assetId: asset, timelineStartTick: frame * frameTick, audioRole: role, gain: Number(gain) },
              "添加独立音频",
            )
          }
        >
          添加到当前播放头
        </button>
      </div>

      {clips.map(({ track, clip: aClip }) => (
        <div className="stack-8 audio-edit-row" key={aClip.id}>
          <div className="row between wrap">
            <strong>{roles[aClip.audioRole ?? "ambience"]} · {snapshot.assets.find((a) => a.id === aClip.assetId)?.name}</strong>
            <small className="tabular">
              起点 {ticksToSeconds(aClip.timelineStartTick).toFixed(3)}s · 时长 {ticksToSeconds(aClip.sourceOutTick - aClip.sourceInTick).toFixed(3)}s · 音量 {aClip.gain ?? 1}
            </small>
          </div>
          {isSubtitleVoiceTrack(track.id) ? (
            <small>随字幕源定位 · 声道居中 · 修改字幕后可重新应用配音</small>
          ) : (
            <div className="row wrap">
              <label className="row">
                起始帧
                <input
                  type="number"
                  min="0"
                  step="1"
                  aria-label={`音轨起始帧 ${aClip.id}`}
                  value={move[aClip.id] ?? String(Math.round(aClip.timelineStartTick / frameTick))}
                  onChange={(e) => setMove((old) => ({ ...old, [aClip.id]: e.target.value }))}
                />
              </label>
              <button
                disabled={busy || move[aClip.id] === undefined || !Number.isSafeInteger(Number(move[aClip.id])) || Number(move[aClip.id]) < 0}
                onClick={() =>
                  edit({ type: "moveAudio", trackId: track.id, clipId: aClip.id, timelineStartTick: Number(move[aClip.id]) * frameTick }, "移动独立音频")
                }
              >
                应用音频位置
              </button>

              <label className="row">
                裁切终帧
                <input
                  type="number"
                  min="1"
                  step="1"
                  aria-label={`音轨裁切终帧 ${aClip.id}`}
                  value={trimOut[aClip.id] ?? String(Math.round(aClip.sourceOutTick / frameTick))}
                  onChange={(e) => setTrimOut((old) => ({ ...old, [aClip.id]: e.target.value }))}
                />
              </label>
              <button
                disabled={
                  busy ||
                  trimOut[aClip.id] === undefined ||
                  !Number.isSafeInteger(Number(trimOut[aClip.id])) ||
                  Number(trimOut[aClip.id]) * frameTick <= aClip.sourceInTick
                }
                onClick={() =>
                  edit(
                    {
                      type: "trimAudio",
                      trackId: track.id,
                      clipId: aClip.id,
                      sourceInTick: aClip.sourceInTick,
                      sourceOutTick: Number(trimOut[aClip.id]) * frameTick,
                    },
                    "裁切独立音频",
                  )
                }
              >
                裁切音频
              </button>

              <label className="row">
                增益
                <input
                  type="number"
                  min="0"
                  max="2"
                  step=".1"
                  aria-label={`音轨音量 ${aClip.id}`}
                  value={clipGain[aClip.id] ?? String(aClip.gain ?? 1)}
                  onChange={(e) => setClipGain((old) => ({ ...old, [aClip.id]: e.target.value }))}
                />
              </label>
              <button
                disabled={
                  busy ||
                  clipGain[aClip.id] === undefined ||
                  !Number.isFinite(Number(clipGain[aClip.id])) ||
                  Number(clipGain[aClip.id]) < 0 ||
                  Number(clipGain[aClip.id]) > 2
                }
                onClick={() =>
                  edit({ type: "setAudioGain", trackId: track.id, clipId: aClip.id, gain: Number(clipGain[aClip.id]) }, "修改音频增益")
                }
              >
                应用增益
              </button>

              <label className="row">
                左右声道平衡
                <input
                  type="number"
                  min="-1"
                  max="1"
                  step=".1"
                  aria-label={`音轨左右平衡 ${aClip.id}`}
                  value={pan[aClip.id] ?? String(aClip.pan ?? 0)}
                  onChange={(e) => setPan((old) => ({ ...old, [aClip.id]: e.target.value }))}
                />
              </label>
              <button
                disabled={
                  busy ||
                  pan[aClip.id] === undefined ||
                  pan[aClip.id]!.trim() === "" ||
                  !Number.isFinite(Number(pan[aClip.id])) ||
                  Math.abs(Number(pan[aClip.id])) > 1
                }
                onClick={() => {
                  edit({ type: "setAudioPan", trackId: track.id, clipId: aClip.id, pan: Number(pan[aClip.id]) }, "修改左右声道平衡");
                  setPan((old) => {
                    const next = { ...old };
                    delete next[aClip.id];
                    return next;
                  });
                }}
              >
                应用平衡
              </button>

              <button
                disabled={busy}
                onClick={() => edit({ type: "removeAudio", trackId: track.id, clipId: aClip.id }, "移除独立音频")}
              >
                <Trash2 size={14} strokeWidth={1.75} aria-hidden="true" /> 移除
              </button>
            </div>
          )}
        </div>
      ))}
    </details>
  );
}
