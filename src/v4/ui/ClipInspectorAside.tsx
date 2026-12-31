import { useState } from "react";
import type { RevisionEdit, Snapshot } from "../app/contracts";
import { isRetimed, type RenderPlan, type TimelineClip } from "../timeline";
import { DissolvePanel } from "./DissolvePanel";
import { RetimePanel } from "./RetimePanel";
import { StageInspector } from "./StageView";

export function ClipInspectorAside({
  mode,
  snapshot,
  plan,
  clips,
  selected,
  selectedIndex,
  frame,
  frameTick,
  busy,
  rendering,
  shotName,
  orderAt,
  moveTo,
  edit,
}: {
  mode: "video" | "stage";
  snapshot: Snapshot;
  plan: RenderPlan;
  clips: readonly TimelineClip[];
  selected?: TimelineClip;
  selectedIndex: number;
  frame: number;
  frameTick: number;
  busy: boolean;
  rendering: string;
  shotName(id: string): string;
  orderAt(target: number, from?: number): string[] | undefined;
  moveTo(target: number, from?: number, follow?: boolean): void;
  edit(command: RevisionEdit, description: string): void;
}) {
  const [rollDelta, setRollDelta] = useState("1");
  const [trimDraft, setTrimDraft] = useState<{ id: string; revision: number; start: string; end: string }>();
  const [moveDraft, setMoveDraft] = useState<{ id: string; revision: number; value: string }>();

  const selectedSpan = plan.videoSpans.find((span) => span.clipId === selected?.id);
  const sourceLabel = selected ? snapshot.assets.find((a) => a.id === selected.assetId)?.name : undefined;
  const trimmedStart = selected?.sourceInTick ?? 0;
  const trimmedEnd = selected?.sourceOutTick ?? 0;
  const draft = trimDraft?.id === selected?.id && trimDraft?.revision === snapshot.revision ? trimDraft : undefined;
  const start = draft?.start ?? String(trimmedStart / frameTick);
  const end = draft?.end ?? String(trimmedEnd / frameTick);
  const setDraft = (key: "start" | "end", value: string) => {
    if (selected) setTrimDraft({ id: selected.id, revision: snapshot.revision, start, end, [key]: value });
  };
  const validTrim =
    start.trim() !== "" &&
    end.trim() !== "" &&
    Number.isSafeInteger(Number(start)) &&
    Number.isSafeInteger(Number(end)) &&
    Number(start) >= 0 &&
    Number(end) > Number(start) &&
    (Number(start) * frameTick !== trimmedStart || Number(end) * frameTick !== trimmedEnd);

  const adjacentTransition = (id: string) => plan.transitions.some((item) => item.leftClipId === id || item.rightClipId === id);
  const targetValue = moveDraft?.id === selected?.id && moveDraft?.revision === snapshot.revision ? moveDraft.value : String(selectedIndex + 1);
  const targetOrdinal = targetValue.trim() === "" ? NaN : Number(targetValue) - 1;

  return (
    <aside className="panel inspector">
      <h2>{mode === "stage" ? "3D 场次卡点" : "镜头调整"}</h2>
      {mode === "stage" ? (
        <StageInspector snapshot={snapshot} plan={plan} frame={frame} edit={edit} busy={busy} />
      ) : selected ? (
        <>
          <strong>{shotName(selected.id)}</strong>
          <small className="source-name">{sourceLabel}</small>
          <p className="hint">仅修改源区间（以成片帧为单位），原视频不被覆盖。</p>
          <div className="welcome-grid">
            <label className="field">
              源起点（帧）
              <input aria-label="源起点帧" type="number" min="0" step="1" value={start} onChange={(e) => setDraft("start", e.target.value)} />
            </label>
            <label className="field">
              源终点（不含）
              <input aria-label="源终点帧" type="number" min="1" step="1" value={end} onChange={(e) => setDraft("end", e.target.value)} />
            </label>
          </div>
          <button
            className="primary"
            disabled={busy || !validTrim}
            onClick={() => edit({ type: "trim", clipId: selected.id, sourceInTick: Number(start) * frameTick, sourceOutTick: Number(end) * frameTick }, "应用裁切")}
          >
            应用裁切
          </button>
          <div className="row">
            <button
              disabled={busy || !orderAt(selectedIndex - 1)}
              onClick={() => {
                moveTo(selectedIndex - 1);
                setMoveDraft(undefined);
              }}
            >
              ← 前移
            </button>
            <button
              disabled={busy || !orderAt(selectedIndex + 1)}
              onClick={() => {
                moveTo(selectedIndex + 1);
                setMoveDraft(undefined);
              }}
            >
              后移 →
            </button>
          </div>
          {clips.length > 1 && (
            <div className="row wrap">
              <label className="row">
                移到第
                <input
                  aria-label="片段目标序位"
                  type="number"
                  style={{ width: 68 }}
                  min="1"
                  max={clips.length}
                  step="1"
                  value={targetValue}
                  disabled={busy}
                  onChange={(e) => setMoveDraft({ id: selected.id, revision: snapshot.revision, value: e.target.value })}
                />
                位
              </label>
              <button
                disabled={busy || !orderAt(targetOrdinal)}
                onClick={() => {
                  moveTo(targetOrdinal);
                  setMoveDraft(undefined);
                }}
              >
                移动到序位
              </button>
            </div>
          )}
          {selectedSpan && (
            <RetimePanel
              clip={selected}
              span={selectedSpan}
              rate={plan.frameRate}
              busy={busy || !!rendering}
              blockedByTransition={adjacentTransition(selected.id)}
              edit={edit}
            />
          )}
          <DissolvePanel right={selected} left={plan.videoSpans[selectedIndex - 1]} frameTick={frameTick} busy={busy || !!rendering} edit={edit} />
          <details>
            <summary>专业切点操作</summary>
            <div className="stack-8">
              {adjacentTransition(selected.id) && <p className="hint">此镜头参与已绑定的叠化；请先移除相关叠化，再拆分或滚切。</p>}
              <button
                disabled={
                  busy ||
                  adjacentTransition(selected.id) ||
                  isRetimed(selected.retime) ||
                  !selectedSpan ||
                  frame * frameTick <= selectedSpan.timelineStartTick ||
                  frame * frameTick >= selectedSpan.timelineEndTick
                }
                onClick={() => edit({ type: "split", clipId: selected.id, atFrame: frame }, "拆分镜头")}
              >
                在播放头拆分
              </button>
              {clips[selectedIndex + 1] && (
                <>
                  <label className="field">
                    与下一镜滚动切点（帧）
                    <input type="number" aria-label="滚动切点帧数" value={rollDelta} onChange={(e) => setRollDelta(e.target.value)} />
                  </label>
                  <button
                    disabled={
                      busy ||
                      adjacentTransition(selected.id) ||
                      adjacentTransition(clips[selectedIndex + 1]!.id) ||
                      isRetimed(selected.retime) ||
                      isRetimed(clips[selectedIndex + 1]?.retime) ||
                      !Number.isSafeInteger(Number(rollDelta)) ||
                      !Number(rollDelta)
                    }
                    onClick={() => edit({ type: "roll", leftClipId: selected.id, rightClipId: clips[selectedIndex + 1]!.id, deltaFrames: Number(rollDelta) }, "滚动切点")}
                  >
                    应用滚动切点
                  </button>
                </>
              )}
            </div>
          </details>
          <p className="hint">
            重排仅改变成片顺序，原场次、参考与素材不变。源定位字幕及其已应用配音跟随镜头，普通独立音轨保持原时刻；裁切或重排均可单步撤销。
          </p>
        </>
      ) : (
        <p className="hint">先在分镜页为镜头采用本地视频。</p>
      )}
    </aside>
  );
}
