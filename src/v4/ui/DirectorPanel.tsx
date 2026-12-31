import { Clapperboard, Cloud, Volume2 } from "lucide-react";
import { useState } from "react";
import type { AnimaticVoiceSelection } from "../animatic";
import type { AnimaticReceipt, DesktopRequest, DesktopResponse, RevisionEdit, Snapshot } from "../app/contracts";
import { compileAnimatic } from "../director";
import { plannedReferenceIds, plannedReferencesCurrent } from "../film";
import { audioSampleAtOrAfterTick, frameToTick, TICKS_PER_SECOND, ticksToSeconds } from "../timeline";
import { StagePlanningPanel } from "./StagePlanningPanel";
import { DirectorRequestPreview } from "./StoryReview";
import { labelFor } from "../film/dialogue";
import { compactDialogue } from "../director/compact";
import { ObservationStudy } from "./ObservationStudy";
import { activeRevisionCards, revisionCurrent } from "../film/feedback";

export type AnimaticPreview = { projectId: string; revision: number; url: string; receipt: AnimaticReceipt };
type Props = {
  snapshot: Snapshot;
  busy: boolean;
  onProject?(response: Extract<DesktopResponse, { kind: "project" }>): void;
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
  onProject,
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
  const [viewed, view] = useState<{revision:number;id:string}>();
  const latest = (viewed?.revision === snapshot.revision ? current.find(p => p.id === viewed.id) : undefined) ?? current.at(-1);
  let compact: ReturnType<typeof compactDialogue> | undefined;
  if (outline && latest && active && !latest.review) {
    try { compact = compactDialogue(outline, latest, "local-preview"); } catch { /* No compatible adjacent lines. */ }
  }
  const plan = latest && active && outline ? compileAnimatic(outline, latest, snapshot.timeline.frameRate) : undefined;
  const episodeShots =
    latest?.shots.filter(
      (shot) => snapshot.scenes.find((scene) => scene.id === shot.sceneId)?.episodeId === snapshot.production.activeEpisodeId,
    ) ?? [];
  const episodeTicks = episodeShots.reduce((sum, shot) => sum + shot.durationTick, 0);
  const adopted = snapshot.film.adoptedProposalId === latest?.id && latest !== undefined;
  const staleReferences = !!latest && !plannedReferencesCurrent(snapshot.film, latest);
  const [seconds, setSeconds] = useState<Record<string, string>>({});
  const [tick, setTick] = useState(0);
  const showing = preview?.receipt.shots.find((shot) => tick >= shot.timelineStartTick && tick < shot.timelineEndTick);
  const entity = (id: string) => {
    const item = outline?.entities.find(e => e.id === id);
    return item ? labelFor(item) : "未知角色";
  };
  const guideBasis = JSON.stringify([snapshot.project.id, outline?.id, latest?.shots.map(s => [s.id,s.lines]), snapshot.production.activeEpisodeId]);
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
  let guideInvalid = false, guideOverrun = false;
  for (const row of guideRows) {
    const draft = guideDrafts[row.key];
    if (!draft?.assetId) continue;
    const asset = guideAssets.find((item) => item.id === draft.assetId);
    const start = sampleTick(draft.sourceIn);
    const end = sampleTick(draft.sourceOut);
    if (!asset || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end <= start || end > asset.durationTick!) {
      guideInvalid = true;
      continue;
    }
    if (end - start > row.available) guideOverrun = true;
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
              onClick={() => {
                const review = document.getElementById("director-unit-review") as HTMLDetailsElement | null;
                if (review) { review.open = true; review.querySelector("button")?.focus(); }
              }}
            >
              <Cloud size={14} strokeWidth={1.75} aria-hidden="true" /> AI 导演分镜 · 查看分单
            </button>
          )}
          {act && <button disabled={busy || !active}
            onClick={() => void act({kind:"cloudDirector",projectId:snapshot.project.id,revision:snapshot.revision}, "云端导演提案")}>
            云端导演 · 整份提纲核价
          </button>}
          <button className="primary" disabled={busy || !active} onClick={() => edit({ type: "proposeDirector" }, "生成本地导演计划")}>
            {latest ? "重新拟定计划" : "生成本地导演计划"}
          </button>
        </div>
      </div>

      <p className="hint">
        {!active
          ? "剧本或节拍未确认，旧计划不能用于当前稿。"
          : "根据已确认节拍估算时长并按节拍顺序编排。引用范围或节拍齐全不证明原文因果完整，也不代表 AI 导演或真实动作、对白表现。"}
      </p>

      <ObservationStudy key={snapshot.project.id + ":" + snapshot.revision} snapshot={snapshot} edit={edit}/>
      {latest && active && (
        <>
          <div className="row wrap">
            <label className="field">同稿方案
              <select value={latest.id} onChange={e=>view({revision:snapshot.revision,id:e.target.value})}>
                {current.map((p,i)=><option key={p.id} value={p.id}>方案 {i+1} · {p.shots.length} 镜 · {p.id === snapshot.film.adoptedProposalId ? "已采用" : "备选"}</option>)}
              </select>
            </label>
            {compact && <button disabled={busy} onClick={() => edit({type:"directorDecision",decision:{
              kind:"compact",proposalId:latest.id,id:crypto.randomUUID()}},"生成不删句的紧凑备选")}>
              合并相邻对白为备选 · 全稿 {latest.shots.length} → {compact.shots.length} 镜，保留逐句时长
            </button>}
          </div>
          <div className="row between wrap">
            <strong className="tabular" data-testid="planned-time" data-frames={episodeTicks / frameToTick(1, snapshot.timeline.frameRate)}>
              {episodeShots.length} 镜 · {ticksToSeconds(episodeTicks).toFixed(2)} 秒（计划）
            </strong>
            <button
              className="primary"
              disabled={busy || adopted || staleReferences}
              onClick={() => edit({ type: "adoptDirectorProposal", proposalId: latest.id }, "采用导演计划")}
            >
              {adopted ? "当前计划已采用" : "采用导演计划"}
            </button>
          </div>

          {latest.review && (
            <section className="stack-8" data-testid="director-planned-review">
              <p className="hint">
                {latest.review.sourceProposalId === latest.id
                  ? "结构化候选的计划参考与扩写。"
                  : "人工派生计划，沿用来源计划的参考与扩写，不是新的模型响应。"}
                这份计划不证明参考图上传、视频生成、实际使用或表演；故事卷每镜最多展示第一张计划参考静帧。
              </p>
              {staleReferences && (
                <p role="alert">
                  计划选中的参考版本已变化。
                  {adopted ? "旧采用计划、画面与音轨仍保留；新生成前需复核。" : "请重新审查候选后再采用，不会自动替换参考。"}
                </p>
              )}
              {!!latest.review.proposedExpansions.length && (
                <details>
                  <summary>仅供计划审查的扩写建议（{latest.review.proposedExpansions.length}）</summary>
                  <p>建议不改变已确认原文事实、对白与结局，不代表已拍摄。</p>
                  {latest.review.proposedExpansions.map((item, i) => (
                    <p key={i}>
                      {outline?.beats.find((beat) => beat.id === item.beatId)?.text} · {item.description}
                    </p>
                  ))}
                </details>
              )}
            </section>
          )}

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
                  {(snapshot.film.revisionCards ?? []).filter(c=>c.shotId===shot.id && revisionCurrent(snapshot,c)).map(c=>
                    <small key={c.id}>{activeRevisionCards(snapshot,shot.id).some(a=>a.id===c.id) ? "拟用修订" : "本机意见"}
                      · {c.actionInstruction} · {c.id.slice(-6)}
                      <button disabled={busy} onClick={() => edit({type:"directorDecision",decision:{kind:"withdraw",target:"revision",id:c.id}},"撤回本镜修订")}>撤回本项</button>
                    </small>)}
                  {shot.lines.map((line) => (
                    <small key={line.beatId}>
                      计划对白 · {entity(line.speakerId)}：{line.text}
                    </small>
                  ))}
                  {!!shot.referenceEntityIds.length && (
                    <small>{latest.review ? "参考身份" : "参考"}：{shot.referenceEntityIds.map(entity).join("、")}</small>
                  )}
                  {latest.review && (
                    <small data-testid="director-shot-planned-references">
                      计划参考：
                      {(plannedReferenceIds(latest, shot.id) ?? [])
                        .map((id) => {
                          const ref = latest.review!.references.find((item) => item.candidateId === id)!;
                          const version = ref.variantId
                            ? snapshot.film.variants.find((item) => item.id === ref.variantId)?.name ?? ref.variantId
                            : "母资产";
                          const asset = snapshot.assets.find((item) => item.id === ref.assetId);
                          return `${entity(ref.entityId)} · ${version} · ${ref.role} · ${asset?.name ?? "素材"} (${ref.sha256.slice(0, 8)})`;
                        })
                        .join("；") || "无计划参考图片（故事卷占位）"}
                    </small>
                  )}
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
                  disabled={busy || !!rendering || guideInvalid}
                  onClick={() =>
                    edit(
                      {
                        type: "alignProposalToGuideAudio",
                        proposalId: latest.id,
                        measurements: guides.map((g) => ({
                          shotId: g.shotId,
                          beatId: g.beatId,
                          durationTick: g.sourceOutTick - g.sourceInTick,
                        })),
                      },
                      "按实测录音对齐导演时长",
                    )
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
            {guideInvalid && <p role="alert">所选录音区间无效，请先核对源文件和起止点。</p>}
            {guideOverrun && <p role="alert">录音超出计划窗口。可按实测录音扩展为新计划，不会截短录音或加速。</p>}
            <div className="row wrap">
              <button className="primary" disabled={busy || !!rendering || guideInvalid || guideOverrun || !guides.length} onClick={() => renderAnimatic(guides)}>
                生成含临时对白预演
              </button>
              <small>本次明确选择 {guides.length} 个录音区间；其他对白保持计划静音。</small>
            </div>
          </div>
        </details>
      )}

      {active && adopted && !!episodeShots.length && (
        <div className="row wrap">
          <button className="primary" disabled={!!rendering || busy} onClick={() => renderAnimatic([])}>生成故事卷预演</button>
          {rendering && <button onClick={cancel}>取消渲染</button>}
          <button onClick={onEditing}>进入剪辑</button>
        </div>
      )}

      <StagePlanningPanel snapshot={snapshot} busy={busy || !!rendering} edit={edit} />
      <DirectorRequestPreview snapshot={snapshot} busy={busy} onProject={onProject ?? (() => {})} />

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
