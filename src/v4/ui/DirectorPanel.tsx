import { CheckCircle2, Clapperboard, Cloud, Play, Volume2 } from "lucide-react";
import { useState } from "react";
import type { AnimaticVoiceSelection } from "../animatic";
import type { AnimaticReceipt, DesktopRequest, RevisionEdit, Snapshot } from "../app/contracts";
import { compileAnimatic } from "../director";
import { audioSampleAtOrAfterTick, frameToTick, TICKS_PER_SECOND, ticksToSeconds } from "../timeline";
import { DirectorRequestPreview } from "./StoryReview";

export type AnimaticPreview = { projectId: string; revision: number; url: string; receipt: AnimaticReceipt };
type Props = {
  snapshot: Snapshot;
  busy: boolean;
  edit(command: RevisionEdit, description: string): void;
  act?(request: DesktopRequest, description: string): Promise<void>;
  preview?: AnimaticPreview;
  rendering: string;
  renderAnimatic(voices: AnimaticVoiceSelection[]): void;
  importGuideAudio(): void;
  cancel(): void;
  onEditing(): void;
};

type GuideDraft = { assetId: string; sourceIn: string; sourceOut: string };
const guideKey = (shotId: string, beatId: string) => JSON.stringify([shotId, beatId]);
const sampleTick = (seconds: string) => (seconds.trim() ? Math.round(Number(seconds) * 48000) * 5 : NaN);

export function DirectorPanel({
  snapshot,
  busy,
  edit,
  act,
  preview,
  rendering,
  renderAnimatic,
  importGuideAudio,
  cancel,
  onEditing,
}: Props) {
  const outline = snapshot.film.outline;
  const active = outline?.scriptRevision === snapshot.film.scriptRevision;
  const current = snapshot.film.proposals.filter(
    (item) => item.scriptRevision === snapshot.film.scriptRevision && item.outlineId === outline?.id,
  );
  const latest = current.at(-1);
  const plan = latest && active && outline ? compileAnimatic(outline, latest, snapshot.timeline.frameRate) : undefined;
  const episodeShots =
    latest?.shots.filter(
      (shot) => snapshot.scenes.find((scene) => scene.id === shot.sceneId)?.episodeId === snapshot.production.activeEpisodeId,
    ) ?? [];
  const episodeTicks = episodeShots.reduce((sum, shot) => sum + shot.durationTick, 0);
  const adopted = snapshot.film.adoptedProposalId === latest?.id && latest !== undefined;
  const [seconds, setSeconds] = useState<Record<string, string>>({});
  const [tick, setTick] = useState(0);
  const showing = preview?.receipt.shots.find((shot) => tick >= shot.timelineStartTick && tick < shot.timelineEndTick);
  const entity = (id: string) => outline?.entities.find((item) => item.id === id)?.name ?? "未知角色";
  const guideBasis = JSON.stringify([snapshot.project.id, snapshot.revision, latest?.id, snapshot.production.activeEpisodeId]);
  const [guideState, setGuideState] = useState<{ basis: string; drafts: Record<string, GuideDraft> }>({ basis: "", drafts: {} });
  const guideDrafts = guideState.basis === guideBasis ? guideState.drafts : {};
  const guideAssets = snapshot.assets.filter((asset) => asset.kind === "audio" && asset.durationTick !== undefined);
  const setGuide = (key: string, draft: GuideDraft) =>
    setGuideState((old) => ({ basis: guideBasis, drafts: { ...(old.basis === guideBasis ? old.drafts : {}), [key]: draft } }));

  const guideRows: { shotId: string; beatId: string; speakerId: string; text: string; key: string; label: string; available: number }[] = [];
  let episodeCursor = 0;
  for (const [shotIndex, shot] of episodeShots.entries()) {
    const shotTiming = plan?.shots.find((item) => item.shotId === shot.id);
    for (const [lineIndex, line] of shot.lines.entries()) {
      const cue = plan?.cues.find((item) => item.shotId === shot.id && item.beatId === line.beatId);
      if (!shotTiming || !cue) continue;
      const alignedStart = audioSampleAtOrAfterTick(episodeCursor + cue.startTick - shotTiming.startTick) * 5;
      guideRows.push({
        shotId: shot.id,
        beatId: line.beatId,
        speakerId: line.speakerId,
        text: line.text,
        key: guideKey(shot.id, line.beatId),
        label: `临时对白 ${shotIndex + 1}-${lineIndex + 1}`,
        available: episodeCursor + cue.endTick - shotTiming.startTick - alignedStart,
      });
    }
    episodeCursor += shot.durationTick;
  }

  const guides: AnimaticVoiceSelection[] = [];
  let guideInvalid = false;
  for (const row of guideRows) {
    const draft = guideDrafts[row.key];
    if (!draft?.assetId) continue;
    const asset = guideAssets.find((item) => item.id === draft.assetId);
    const start = sampleTick(draft.sourceIn);
    const end = sampleTick(draft.sourceOut);
    if (!asset || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end <= start || end > asset.durationTick! || end - start > row.available) {
      guideInvalid = true;
      continue;
    }
    guides.push({
      shotId: row.shotId,
      beatId: row.beatId,
      speakerId: row.speakerId,
      assetId: asset.id,
      sha256: asset.sha256,
      sourceInTick: start,
      sourceOutTick: end,
    });
  }

  const previewHasGuide = preview?.receipt.audio === "temporary-guide-voice";
  const renderedGuides =
    preview?.receipt.shots.flatMap((shot) =>
      (shot.guideVoices ?? []).map((voice) => ({
        shotId: shot.shotId,
        beatId: voice.beatId,
        speakerId: voice.speakerId,
        assetId: voice.assetId,
        sha256: voice.sha256,
        sourceInTick: voice.sourceInTick,
        sourceOutTick: voice.sourceOutTick,
      })),
    ) ?? [];
  const sameGuide = (a: AnimaticVoiceSelection, b: AnimaticVoiceSelection) =>
    a.shotId === b.shotId &&
    a.beatId === b.beatId &&
    a.speakerId === b.speakerId &&
    a.assetId === b.assetId &&
    a.sha256 === b.sha256 &&
    a.sourceInTick === b.sourceInTick &&
    a.sourceOutTick === b.sourceOutTick;
  const guideSelectionChanged =
    !!preview && (guideInvalid || renderedGuides.length !== guides.length || guides.some((g) => !renderedGuides.some((old) => sameGuide(g, old))));
  const showingVoice = showing?.guideVoices?.find(
    (voice) =>
      tick - showing.timelineStartTick >= voice.shotOffsetTick &&
      tick - showing.timelineStartTick < voice.shotOffsetTick + voice.sourceOutTick - voice.sourceInTick,
  );

  return (
    <section className="panel planning-panel">
      <div className="row between wrap">
        <h2>
          <Clapperboard size={15} strokeWidth={1.75} aria-hidden="true" /> 导演计划
        </h2>
        <div className="row wrap">
          {act && (
            <button
              disabled={busy || !active}
              onClick={() =>
                void act(
                  {
                    kind: "cloudDirector",
                    projectId: snapshot.project.id,
                    revision: snapshot.revision,
                    ...(snapshot.project.intent?.targetDurationSec ? { targetSeconds: snapshot.project.intent.targetDurationSec } : {}),
                  },
                  "AI 云端导演分镜",
                )
              }
            >
              <Cloud size={14} strokeWidth={1.75} aria-hidden="true" /> AI 导演分镜
            </button>
          )}
          <button className="primary" disabled={busy || !active} onClick={() => edit({ type: "proposeDirector" }, "生成本地导演计划")}>
            {latest ? "重新拟定计划" : "生成本地导演计划"}
          </button>
        </div>
      </div>

      <p className="hint">
        {!active
          ? "剧本或节拍未确认，旧计划不能用于当前稿。"
          : "按已确认节拍估算镜头时长并保持原文因果顺序；可切换本地规则导演或已授权的云端结构化导演。"}
      </p>

      {latest && active && (
        <>
          <div className="row between wrap">
            <strong className="tabular" data-testid="planned-time" data-frames={episodeTicks / frameToTick(1, snapshot.timeline.frameRate)}>
              {episodeShots.length} 镜 · {ticksToSeconds(episodeTicks).toFixed(2)} 秒（计划）
            </strong>
            <button className="primary" disabled={busy || adopted} onClick={() => edit({ type: "adoptDirectorProposal", proposalId: latest.id }, "采用导演计划")}>
              {adopted ? <><CheckCircle2 size={14} strokeWidth={1.75} aria-hidden="true" /> 当前计划已采用</> : "采用导演计划"}
            </button>
          </div>
          {!!plan?.issues.length && (
            <details>
              <summary>人工复核提示（{plan.issues.length} 项）</summary>
              {plan.issues.map((issue, index) => (
                <p className="hint" key={index}>{issue.message}</p>
              ))}
            </details>
          )}
          <div className="director-grid">
            {episodeShots.map((shot, index) => {
              const key = `${latest.id}:${shot.id}`;
              const cleanDefaultSec = String(Number(ticksToSeconds(shot.durationTick).toFixed(2)));
              const value = seconds[key] ?? cleanDefaultSec;
              const frameTick = frameToTick(1, snapshot.timeline.frameRate);
              const durationTick = Math.round((Number(value) * TICKS_PER_SECOND) / frameTick) * frameTick;
              return (
                <article className="shot-card" key={key}>
                  <div className="shot-label">
                    <strong>{index + 1}. {shot.title}</strong>
                    <span className="badge num">{ticksToSeconds(shot.durationTick).toFixed(2)}s</span>
                  </div>
                  <small>{outline?.scenes.find((scene) => scene.id === shot.sceneId)?.title}</small>
                  {shot.beatIds.map((id) => (
                    <p key={id}>{outline?.beats.find((beat) => beat.id === id)?.text}</p>
                  ))}
                  {shot.lines.map((line) => (
                    <small key={line.beatId}>
                      计划对白 · {entity(line.speakerId)}：{line.text}
                    </small>
                  ))}
                  {!!shot.referenceEntityIds.length && <small>参考：{shot.referenceEntityIds.map(entity).join("、")}</small>}
                  <label className="field">
                    镜头计划秒数
                    <input
                      className="tabular"
                      type="number"
                      step="0.1"
                      min="0.1"
                      aria-label={`计划镜头 ${index + 1} 秒数`}
                      value={value}
                      onChange={(e) => setSeconds((old) => ({ ...old, [key]: e.target.value }))}
                    />
                  </label>
                  <button
                    disabled={busy || !Number.isSafeInteger(durationTick) || durationTick <= 0 || durationTick === shot.durationTick}
                    onClick={() => edit({ type: "adjustProposal", proposalId: latest.id, shotId: shot.id, durationTick }, "修改导演计划")}
                  >
                    保存镜头时长为新计划
                  </button>
                </article>
              );
            })}
          </div>
        </>
      )}

      {active && adopted && !!guideRows.length && (
        <details>
          <summary><Volume2 size={14} strokeWidth={1.75} aria-hidden="true" /> 本地临时对白（仅故事卷指引）</summary>
          <div className="stack-8">
            <p className="hint">明确选择已录制 WAV 和源区间，按当前计划对白节拍播放。无需模型、不拉伸、不自动裁切，也不会写入正式配音或剪辑轨。</p>
            <div className="row wrap">
              <button disabled={busy || !!rendering} onClick={importGuideAudio}>导入临时对白 WAV</button>
              {latest && guides.length > 0 && (
                <button
                  disabled={busy || !!rendering}
                  onClick={() =>
                    edit({
                      type: "alignProposalToGuideAudio",
                      proposalId: latest.id,
                      measurements: guides.map((g) => ({
                        shotId: g.shotId,
                        beatId: g.beatId,
                        durationTick: g.sourceOutTick - g.sourceInTick,
                      })),
                    }, "按实测录音对齐导演时长")
                  }
                >
                  按实测录音自动扩展镜头时长
                </button>
              )}
            </div>
            {guideRows.map((row) => {
              const draft = guideDrafts[row.key];
              return (
                <section key={row.key} className="shot-card">
                  <small className="tabular">
                    {row.label} · {entity(row.speakerId)}：{row.text} · 计划窗口 {ticksToSeconds(Math.max(0, row.available)).toFixed(3)} 秒
                  </small>
                  <label className="field">
                    临时录音
                    <select
                      aria-label={`${row.label} 素材`}
                      disabled={busy || !!rendering}
                      value={draft?.assetId ?? ""}
                      onChange={(e) => {
                        const asset = guideAssets.find((item) => item.id === e.target.value);
                        setGuide(row.key, {
                          assetId: asset?.id ?? "",
                          sourceIn: "0",
                          sourceOut: asset ? String((Math.floor(asset.durationTick! / 5) * 5) / TICKS_PER_SECOND) : "",
                        });
                      }}
                    >
                      <option value="">不使用录音（静音计划）</option>
                      {guideAssets.map((asset) => (
                        <option key={asset.id} value={asset.id}>
                          {asset.name} · {ticksToSeconds(asset.durationTick!).toFixed(3)}s
                        </option>
                      ))}
                    </select>
                  </label>
                  {draft?.assetId && (
                    <div className="row wrap">
                      {(["sourceIn", "sourceOut"] as const).map((key, i) => (
                        <label key={key} className="field">
                          源{i ? "出" : "入"}秒
                          <input
                            aria-label={row.label + (i ? " 源出秒" : " 源入秒")}
                            type="number"
                            min="0"
                            step="0.001"
                            disabled={busy || !!rendering}
                            value={draft[key]}
                            onChange={(e) => setGuide(row.key, { ...draft, [key]: e.target.value })}
                          />
                        </label>
                      ))}
                    </div>
                  )}
                </section>
              );
            })}
            {guideInvalid && <p role="alert">所选源区间超出计划窗口或无效，请手动修改或点击上方对齐镜头时长；不会自动缩短。</p>}
            <div className="row wrap">
              <button className="primary" disabled={busy || !!rendering || guideInvalid || !guides.length} onClick={() => renderAnimatic(guides)}>
                生成含临时对白预演
              </button>
              <small>本次明确选择 {guides.length} 个录音区间；其他对白保持计划静音。</small>
            </div>
          </div>
        </details>
      )}

      {active && adopted && !!episodeShots.length && (
        <div className="row wrap">
          <button className="primary" disabled={!!rendering || busy} onClick={() => renderAnimatic([])}>
            <Play size={14} strokeWidth={1.75} aria-hidden="true" /> 生成故事卷预演
          </button>
          {rendering && <button onClick={cancel}>取消渲染</button>}
          <button onClick={onEditing}>进入剪辑</button>
        </div>
      )}

      <DirectorRequestPreview snapshot={snapshot} busy={busy} />

      {preview && (
        <div className="animatic-box">
          {guideSelectionChanged && <p className="hint">当前录音选择与下方预演回执不同；重新生成后才会应用。</p>}
          <div className="row between wrap">
            <strong>故事卷粗预演 · 非正式成片</strong>
            <span className="badge">{previewHasGuide ? "本地临时录音 / 非正式" : "计划对白 / 静音"}</span>
          </div>
          <video
            key={preview.url}
            aria-label="本地故事卷预演"
            src={preview.url}
            controls
            onLoadedMetadata={() => setTick(0)}
            onTimeUpdate={(e) => setTick(Math.round(e.currentTarget.currentTime * TICKS_PER_SECOND))}
          />
          <p>
            当前画面：{showing?.visual === "reference" ? "已采用参考静帧" : "占位画面"} ·{" "}
            {showingVoice ? "正在播放已选临时录音，未核实语音内容" : previewHasGuide ? "当前未播放临时录音" : "无真实配音，仅显示计划对白"}
          </p>
          {showing?.dialogue.map((line, index) => (
            <p key={index}>
              {entity(line.speakerId)}：{line.text} ·{" "}
              {showing.guideVoices?.some((voice) => voice.beatId === line.beatId && voice.speakerId === line.speakerId)
                ? "已绑定指引录音"
                : "仅计划，静音"}
            </p>
          ))}
          <small className="tabular">
            预演依据 {preview.receipt.basisDigest.slice(0, 12)} · 修订 {preview.revision} · 不会写入实际剪辑轨。
          </small>
        </div>
      )}
    </section>
  );
}
