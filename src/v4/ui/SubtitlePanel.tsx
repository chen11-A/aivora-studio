import { AudioWaveform, Cloud, Scissors } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { DesktopRequest, RevisionEdit, Snapshot } from "../app/contracts";
import type { SpeechAuditionRequest, SpeechAuditionSelection } from "../app/speech-audition-contract";
import { currentDirectorProposal } from "../film";
import { compileSubtitles, isSubtitleVoiceTrack, selectSubtitleLanguage, setSubtitleVariant, type SubtitleDocument } from "../subtitles";
import { secondsToTicks, ticksToSeconds, type RenderPlan, type TimelineClip } from "../timeline";
import { SpeechReview } from "./SpeechReview";
import { VoiceAudition } from "./VoiceAudition";

export function SubtitlePanel({
  snapshot,
  plan,
  clip,
  frameTick,
  busy,
  edit,
  exportSrt,
  act,
  programmePlayback,
  onAuditionStart,
}: {
  snapshot: Snapshot;
  plan: RenderPlan;
  clip?: TimelineClip;
  frameTick: number;
  busy: boolean;
  edit(command: RevisionEdit, description: string): void;
  exportSrt(): void;
  act?(request: DesktopRequest, description: string): Promise<void>;
  programmePlayback?: number;
  onAuditionStart?(): void;
}) {
  const episodeId = snapshot.production.activeEpisodeId;
  const document: SubtitleDocument = snapshot.production.subtitleDocuments.find((item) => item.episodeId === episodeId)?.document ?? {
    version: 1,
    language: "zh-CN",
    lines: [],
  };
  const compiled = compileSubtitles(document, plan);
  const proposal = currentDirectorProposal(snapshot.film);
  const shot = proposal?.shots.find((item) => item.id === (clip?.shotId ?? clip?.id));
  const [beatId, setBeatId] = useState("");
  const [start, setStart] = useState("");
  const [end, setEnd] = useState("");
  const [lang, setLang] = useState("en-US");
  const [draft, setDraft] = useState<{ scope: string; text: string }>();
  const [lineId, setLineId] = useState("");
  const [error, setError] = useState("");
  const [voiceAsset, setVoiceAsset] = useState("");
  const [voiceEnd, setVoiceEnd] = useState("");
  const [alignNote, setAlignNote] = useState("");
  const [experimentalRunning,setExperimentalRunning]=useState<string>();
  const experimentId=useRef<string|undefined>(undefined);
  const [experimentalTimes,setExperimentalTimes]=useState<string[]>([]);
  const [audition, setAudition] = useState<{ scope: string; request: SpeechAuditionRequest }>();

  const scope = JSON.stringify([snapshot.project.id, snapshot.revision, episodeId, lineId, lang, voiceAsset, voiceEnd, clip?.id, programmePlayback]);
  useEffect(() => setAudition((old) => (old?.scope === scope ? old : undefined)), [scope]);

  const chooseAudition = (selection: SpeechAuditionSelection) => {
    onAuditionStart?.();
    setAudition({
      scope,
      request: {
        kind: "speechAudition",
        projectId: snapshot.project.id,
        revision: snapshot.revision,
        requestId: crypto.randomUUID(),
        selection,
      },
    });
  };

  const line = shot?.lines.find((item) => item.beatId === beatId);
  const currentLine = document.lines.find((item) => item.id === lineId);
  const variant = currentLine?.variants.find((v) => v.language === lang.trim());
  const draftScope = JSON.stringify([snapshot.project.id, episodeId, lineId, lang.trim(), variant?.revision]);
  const translation = draft?.scope === draftScope ? draft.text : (variant?.text ?? "");
  const saved = !!variant && translation === variant.text;
  const boundCue = compiled.cues.find(cue=>cue.lineId===currentLine?.id && cue.language===lang.trim());
  const boundVoice = variant?.voice;
  const boundAudio = !saved || document.language !== lang.trim() || !boundVoice || !boundCue ? [] :
    plan.audioSpans.filter(span=>span.assetId===boundVoice.assetId &&
      span.sourceInTick===boundVoice.sourceInTick && span.sourceOutTick===boundVoice.sourceOutTick &&
      span.timelineStartTick>=boundCue.startTick && span.timelineEndTick<=boundCue.endTick);
  const alignScope = JSON.stringify([snapshot.revision, draftScope, translation, voiceAsset, voiceEnd, clip?.id]);
  const alignJob = useRef(0);
  useLayoutEffect(() => {
    setAlignNote("");setExperimentalTimes([]);
    return () => { alignJob.current++;const id=experimentId.current;if(id)void window.aivoraV4.request({kind:"cancelRender",experimentalSpeechRequestId:id}).catch(()=>{}); };
  }, [alignScope]);
  const candidate = snapshot.assets.find((a) => a.id === voiceAsset && a.kind === "audio");
  let candidateEnd = 0;
  try {
    candidateEnd = voiceEnd.trim() ? secondsToTicks(Number(voiceEnd)) : (candidate?.durationTick ?? 0);
  } catch {
    /* invalid edit input */
  }
  const selectedScope = episodeId && currentLine ? { episodeId, lineId: currentLine.id, language: lang.trim() } : undefined;
  const alignSelection: Exclude<SpeechAuditionSelection, { mode: "evidence" }> | undefined =
    !saved || !selectedScope ? undefined : voiceAsset
      ? candidate && candidateEnd > 0 && candidateEnd <= (candidate.durationTick ?? 0)
        ? { ...selectedScope, mode: "candidate", assetId: candidate.id, sourceOutTick: candidateEnd } : undefined
      : variant.voice ? { ...selectedScope, mode: "bound" } : undefined;
  const sourceStart = start === "" ? (clip?.sourceInTick ?? 0) / frameTick : Number(start);
  const sourceEnd = end === "" ? (clip?.sourceOutTick ?? 0) / frameTick : Number(end);
  const apply = (next: SubtitleDocument, description: string) => {
    if (episodeId) edit({ type: "setEpisodeSubtitles", episodeId, document: next }, description);
  };

  const add = () => {
    if (!clip || !shot || !line) return;
    apply(
      {
        ...document,
        lines: [
          ...document.lines,
          {
            id: crypto.randomUUID(),
            beatId: line.beatId,
            shotId: shot.id,
            takeId: clip.takeId,
            originClipId: clip.originClipId ?? clip.id,
            videoAssetId: clip.assetId,
            sourceInTick: sourceStart * frameTick,
            sourceOutTick: sourceEnd * frameTick,
            sourceText: line.text,
            variants: [{ language: "zh-CN", text: line.text, revision: 0, manual: true }],
          },
        ],
      },
      "保存源定位字幕",
    );
    setStart("");
    setEnd("");
    setBeatId("");
  };

  const saveVoice = () => {
    if (!currentLine) return;
    setError("");
    const existing = currentLine.variants.find((item) => item.language === lang.trim());
    const asset = snapshot.assets.find((item) => item.id === voiceAsset && item.kind === "audio");
    if (!existing || !asset?.durationTick) {
      setError("请先保存该语种文本并导入实际配音文件。");
      return;
    }
    try {
      const endTick = voiceEnd.trim() ? secondsToTicks(Number(voiceEnd)) : asset.durationTick;
      if (endTick <= 0 || endTick > asset.durationTick) throw new Error("配音源范围超出实测时长。");
      apply(
        setSubtitleVariant(
          document,
          currentLine.id,
          { ...existing, revision: existing.revision + 1, manual: true, voice: { assetId: asset.id, sourceInTick: 0, sourceOutTick: endTick } },
          existing.revision,
        ),
        "绑定实测配音",
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const saveVariant = () => {
    if (!currentLine) return;
    setError("");
    const old = currentLine.variants.find((item) => item.language === lang.trim());
    try {
      apply(
        setSubtitleVariant(
          document,
          currentLine.id,
          {
            language: lang.trim(),
            text: translation,
            revision: old ? old.revision + 1 : 0,
            manual: true,
            voice: old?.text === translation ? old.voice : undefined,
          },
          old?.revision,
        ),
        "保存字幕语言版本",
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const runLocalAlign = async (experimentalQwen = false) => {
    if (!alignSelection) return;
    const job = ++alignJob.current;
    setAlignNote("");setExperimentalTimes([]);
    const experimentalSpeechRequestId=experimentalQwen?crypto.randomUUID():undefined;
    if(experimentalSpeechRequestId){experimentId.current=experimentalSpeechRequestId;setExperimentalRunning(experimentalSpeechRequestId); }
    try {
      const res = await window.aivoraV4.request({
        kind: "localSpeechAlign",
        ...(experimentalSpeechRequestId?{experimentalQwen:true,experimentalSpeechRequestId}:{}),
        projectId: snapshot.project.id,
        revision: snapshot.revision,
        selection: alignSelection,
      });
      if(job===alignJob.current&&res.kind==="experimentalSpeechAligned"&&res.projectId===snapshot.project.id&&res.revision===snapshot.revision){
        const {tokens,wordDerivation,transcript}=res.alignment;
        const derivation=wordDerivation.kind==="zh-character-derived"?` · 本地分词推导 ${wordDerivation.words.length} 词（由首末原始单位时间聚合，不是模型直接预测词边界）`:wordDerivation.kind==="unavailable"?` · ${wordDerivation.reason}`:"";
        setAlignNote(`实验性未验收模型 · ${transcript} · ${tokens.length} 个模型原始时间单位${derivation}（未写入字幕）`);
        const format=(t:typeof tokens[number])=>`${t.text} · ${ticksToSeconds(t.timelineStartTick).toFixed(3)}–${ticksToSeconds(t.timelineEndTick).toFixed(3)} s（主时间线） · ${ticksToSeconds(t.sourceStartTick).toFixed(3)}–${ticksToSeconds(t.sourceEndTick).toFixed(3)} s（原声）`;
        setExperimentalTimes(wordDerivation.kind==="zh-character-derived"?[...wordDerivation.words.map(w=>`推导词 · ${format(w)}`),...tokens.map(t=>`原始单位 · ${format(t)}`)]:tokens.map(format));
      }
      if (job === alignJob.current && res.kind === "localSpeechAligned" && res.projectId === snapshot.project.id && res.revision === snapshot.revision) {
        const result = res.alignment;
        setAlignNote(`${alignSelection.language} · ${result.degradedToLineLevel ? "" : `估算 ${result.tokens.length} 个字词位置。`}${result.reason}`);
      }
    } catch (e) {
      if (job === alignJob.current) setAlignNote(e instanceof Error ? e.message : String(e));
    }finally{if(experimentalQwen){experimentId.current=undefined;setExperimentalRunning(undefined);}}
  };

  return (
    <details
      className="panel subtitle-panel"
      onToggle={(e) => {
        if (!e.currentTarget.open) setAudition(undefined);
      }}
    >
      <summary>字幕 · {compiled.cues.length} 个当前语言时间段</summary>
      <p className="hint">
        人工字幕锚定当前采用视频的源帧，裁切和拆分时自动重新映射。文字是计划对白或人工录入，并非已证实的实际发声/口型。当前语言字幕会烧录到视频预览和 MP4。
      </p>

      {!!shot?.lines.length && clip ? (
        <div className="row wrap">
          <label className="field">
            原文对白
            <select aria-label="字幕原文对白" value={beatId} onChange={(e) => setBeatId(e.target.value)}>
              <option value="">选择原文对白</option>
              {shot.lines.map((item) => (
                <option value={item.beatId} key={item.beatId}>{item.text}</option>
              ))}
            </select>
          </label>
          <label className="field">
            源起帧
            <input aria-label="字幕源起帧" type="number" value={start || String(sourceStart)} onChange={(e) => setStart(e.target.value)} />
          </label>
          <label className="field">
            源终帧（不含）
            <input aria-label="字幕源终帧" type="number" value={end || String(sourceEnd)} onChange={(e) => setEnd(e.target.value)} />
          </label>
          <button
            className="primary"
            disabled={
              busy ||
              !line ||
              !Number.isSafeInteger(sourceStart) ||
              !Number.isSafeInteger(sourceEnd) ||
              sourceStart * frameTick < clip.sourceInTick ||
              sourceEnd * frameTick > clip.sourceOutTick ||
              sourceEnd <= sourceStart
            }
            onClick={add}
          >
            保存源定位字幕
          </button>
          {act && (
            <button
              disabled={busy}
              onClick={() =>
                void act(
                  {
                    kind: "extractClipWav",
                    projectId: snapshot.project.id,
                    revision: snapshot.revision,
                    assetId: clip.assetId,
                    sourceInTick: clip.sourceInTick,
                    sourceOutTick: clip.sourceOutTick,
                  },
                  "提取镜头对白短段 WAV",
                )
              }
            >
              <Scissors size={14} strokeWidth={1.75} aria-hidden="true" /> 提取镜头 WAV
            </button>
          )}
        </div>
      ) : (
        <p className="hint">当前镜头没有已确认的对白；先选择采用的视频对白镜头。</p>
      )}

      {document.lines.length > 0 && (
        <>
          <label className="field">
            编辑语言版本
            <select
              aria-label="选择字幕条目"
              value={lineId}
              onChange={(e) => {
                setLineId(e.target.value);
                setDraft(undefined);
                setAlignNote("");
              }}
            >
              <option value="">选择字幕</option>
              {document.lines.map((item) => (
                <option key={item.id} value={item.id}>{item.sourceText}</option>
              ))}
            </select>
          </label>

          {currentLine && (
            <div className="row wrap">
              <label className="field">
                语言代码
                <input aria-label="字幕语言代码" value={lang} onChange={(e) => { setDraft(undefined); setLang(e.target.value); }} />
              </label>
              <label className="field">
                该语言人工文本
                <input aria-label="字幕人工译文" value={translation} onChange={(e) => setDraft({ scope: draftScope, text: e.target.value })} />
              </label>
              <button disabled={busy || !lang.trim() || !translation.trim()} onClick={saveVariant}>保存人工语言版本</button>
              <button
                disabled={busy}
                onClick={() => {
                  if (window.confirm("移除此条字幕及其语言版本？可撤销。")) {
                    apply({ ...document, lines: document.lines.filter((item) => item.id !== currentLine.id) }, "移除字幕");
                  }
                }}
              >
                移除此条字幕
              </button>
            </div>
          )}

          {currentLine?.variants.some((v) => v.language === lang.trim() && v.voice) && (
            <small>改动这段文字后，旧录音会保留在素材库，不会自动作为新版配音；请听过后重新绑定。</small>
          )}

          {currentLine && (
            <div className="row wrap">
              <label className="field">
                导入的配音文件
                <select aria-label="字幕配音素材" value={voiceAsset} onChange={(e) => setVoiceAsset(e.target.value)}>
                  <option value="">选择已导入音频</option>
                  {snapshot.assets
                    .filter((item) => item.kind === "audio")
                    .map((item) => (
                      <option value={item.id} key={item.id}>{item.name}</option>
                    ))}
                </select>
              </label>
              <label className="field">
                源结束（秒）
                <input
                  aria-label="配音源结束秒数"
                  type="number"
                  min="0"
                  step=".01"
                  placeholder="默认完整音频"
                  value={voiceEnd}
                  onChange={(e) => setVoiceEnd(e.target.value)}
                />
              </label>
              <button disabled={busy || !voiceAsset || !saved} onClick={saveVoice}>绑定实际配音</button>
              <button
                disabled={busy || !variant || !selectedScope || !candidate || candidateEnd <= 0 || candidateEnd > (candidate.durationTick ?? 0)}
                onClick={() => {
                  if (selectedScope && candidate) chooseAudition({ ...selectedScope, mode: "candidate", assetId: candidate.id, sourceOutTick: candidateEnd });
                }}
              >
                试听待绑定音频
              </button>
              {variant?.voice && selectedScope && (
                <button disabled={busy} onClick={() => chooseAudition({ ...selectedScope, mode: "bound" })}>试听当前绑定音频</button>
              )}
              <button disabled={busy || !!experimentalRunning || !alignSelection} onClick={() => void runLocalAlign()}>
                <AudioWaveform size={14} strokeWidth={1.75} aria-hidden="true" /> 本地能量对齐
              </button>
              <details><summary>实验性离线语音核对（默认未启用）</summary><button disabled={busy||!!experimentalRunning||!alignSelection} onClick={()=>void runLocalAlign(true)}>核对真实识别及字词时间候选</button>{experimentalRunning&&<button onClick={()=>void window.aivoraV4.request({kind:"cancelRender",experimentalSpeechRequestId:experimentalRunning})}>取消实验核对</button>}<small>需预置 Linux 模型与隔离运行环境；不会下载、联网或修改字幕。准确性尚未验收。</small></details>
              {act && (
                <button
                  disabled={busy || !saved}
                  onClick={() =>
                    void act(
                      {
                        kind: "cloudVoice",
                        projectId: snapshot.project.id,
                        revision: snapshot.revision,
                        shotId: currentLine.shotId,
                        beatId: currentLine.beatId,
                        subtitle: { lineId: currentLine.id, language: lang.trim() },
                      },
                      "云端生成角色配音",
                    )
                  }
                >
                  <Cloud size={14} strokeWidth={1.75} aria-hidden="true" /> AI 角色配音 · 核价
                </button>
              )}
              {act && <>
                <button disabled={busy || boundAudio.length!==1} onClick={()=>{
                  if (boundAudio.length!==1) return;
                  void act({kind:"cloudSpeechAlign",projectId:snapshot.project.id,revision:snapshot.revision,
                    lineId:currentLine.id,language:lang.trim(),audioClipId:boundAudio[0]!.clipId},"云端语音对齐");
                }}>云端语音对齐 · 核价</button>
                <small className="hint">{boundAudio.length===1 ?
                  "核价后可授权上传当前已绑定并应用的独立短 WAV，未绑定的试听素材不会上传。" :
                  "云端对齐需选择当前烧录语言，并在该字幕区间应用一段唯一匹配的独立短 WAV。"}</small>
              </>}
              {!saved && <small className="hint">请先保存该语种文本，再对齐或生成配音。</small>}
              <small className="hint">独立试听当前支持可精确核验的短 PCM WAV；其它导入格式仍可按原流程绑定。</small>
            </div>
          )}

          {alignNote && <small>{alignNote}</small>}
          {experimentalTimes.length>0&&<ul>{experimentalTimes.map((text,i)=><li key={i}>{text}</li>)}</ul>}

          <label className="field">
            当前烧录语言
            <select
              aria-label="字幕烧录语言"
              value={document.language}
              onChange={(e) => apply(selectSubtitleLanguage(document, e.target.value), "切换字幕语言")}
            >
              {[...new Set([document.language, ...document.lines.flatMap((item) => item.variants.map((variant) => variant.language))])].map(
                (language) => (
                  <option key={language}>{language}</option>
                ),
              )}
            </select>
          </label>

          {compiled.cues.map((cue) => (
            <div className="candidate-row" key={`${cue.lineId}:${cue.clipId}:${cue.startTick}`}>
              <small className="tabular">
                {ticksToSeconds(cue.startTick).toFixed(3)}–{ticksToSeconds(cue.endTick).toFixed(3)}s · {cue.language}
              </small>
              <p>{cue.text}</p>
            </div>
          ))}
          {compiled.issues.map((issue, index) => (
            <p className="hint" role={issue.severity === "error" ? "alert" : undefined} key={index}>{issue.message}</p>
          ))}

          <p className="hint">语言切换不自动替换已采用声音。配音必须重新核对时长及声音所有权，原生混音和外部对白重叠时禁止应用。</p>
          <div className="row wrap">
            <button
              disabled={busy || !document.lines.some((item) => item.variants.some((variant) => variant.language === document.language && variant.voice))}
              onClick={() => {
                if (window.confirm("用当前语种已绑定的实际配音替换字幕所属配音轨？其它音轨保留。")) {
                  edit({ type: "applySubtitleVoiceTracks" }, "应用当前语种配音轨");
                }
              }}
            >
              应用当前语种配音轨
            </button>
            <button disabled={busy || !compiled.cues.length || compiled.issues.some((issue) => issue.severity === "error")} onClick={exportSrt}>
              导出当前语言 SRT
            </button>
          </div>
        </>
      )}

      {snapshot.timeline.tracks.some((t) => t.kind === "audio" && isSubtitleVoiceTrack(t.id)) && (
        <button
          disabled={busy}
          onClick={() => {
            if (window.confirm("移除当前分集所有已应用的字幕配音轨？保留素材、字幕配音绑定及其它音轨，可撤销。")) {
              edit({ type: "clearAppliedSubtitleVoiceTracks" }, "移除已应用的字幕配音轨");
            }
          }}
        >
          移除已应用的字幕配音轨
        </button>
      )}

      {!!document.wordHighlightApprovals?.length && (
        <p className="hint">
          {document.wordHighlightApprovals.length} 条人工逐词高亮审批；预览及导出重新核实实际语音和字幕依据，失效时保留普通文字。SRT 为普通字幕。
        </p>
      )}
      <SpeechReview
        key={`${snapshot.project.id}:${snapshot.revision}:${episodeId}:${currentLine?.id ?? "all"}`}
        snapshot={snapshot}
        lineId={currentLine?.id}
        busy={busy}
        edit={edit}
        onAudition={(record) => {
          if (episodeId) chooseAudition({ episodeId, lineId: record.lineId, language: record.language, mode: "evidence", recordId: record.recordId });
        }}
        onAuditionSelectionChanged={() => setAudition((old) => (old?.request.selection.mode === "evidence" ? undefined : old))}
      />
      {audition?.scope === scope && (
        <VoiceAudition key={audition.request.requestId} request={audition.request} onClose={() => setAudition(undefined)} onPlay={onAuditionStart} />
      )}
      {error && <p role="alert">{error}</p>}
    </details>
  );
}
