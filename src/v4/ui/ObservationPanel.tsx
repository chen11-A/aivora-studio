import { Eye } from "lucide-react";
import { ObservationDecision, RevisionHistory } from "./ObservationDecision";
import { picture } from "../film/feedback";
import { useState } from "react";
import type { RevisionEdit, Snapshot } from "../app/contracts";
import type { ExtraDesktopResponse, ObservationSelection } from "../app/extra-contracts";

type Choice = { label: string; selection: ObservationSelection };

export function ObservationPanel({
  snapshot,
  choices,
  busy,
}: {
  snapshot: Snapshot;
  choices: Choice[];
  busy: boolean;
}) {
  const [result, setResult] = useState<Extract<ExtraDesktopResponse, { kind: "observation" }>>();
  const [running, setRunning] = useState(false);
  const [message, setMessage] = useState("");
  const [finding, setFinding] = useState("");
  const [findingKind, setKind] = useState<"fact" | "suggestion">("fact");
  const [selected, setSelected] = useState<string[]>([]);
  const [keyInput, setKeyInput] = useState("");

  if (!choices.length) return null;

  async function observe(selection: ObservationSelection) {
    setResult(undefined);
    setRunning(true);
    setMessage("");
    setFinding("");
    setSelected([]);
    try {
      if (selection.purpose !== "seam" && keyInput.trim()) {
        const keyTicks = keyInput.trim().split(/[、,，\s]+/u).map(s => Math.round(Number(s) * 240000));
        if (keyTicks.length > 3 || keyTicks.some(t => !Number.isSafeInteger(t) || t < 0))
          throw Error("请填最多三个非负的原片秒数。");
        selection = { ...selection, keyTicks };
      }
      const response = await window.aivoraV4.request({
        kind: "observe",
        projectId: snapshot.project.id,
        revision: snapshot.revision,
        selection,
      });
      if (response.kind === "observation") {
        setResult(response);
        setMessage("实际观察证据已导出");
      }
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setRunning(false);
    }
  }

  async function record() {
    if (!result) return;
    setRunning(true);
    setMessage("");
    try {
      const response = await window.aivoraV4.request({
        kind: "recordHumanObservation",
        projectId: snapshot.project.id,
        revision: snapshot.revision,
        observationId: result.observationId,
        text: finding,
        frameIds: selected,
        findingKind,
      });
      if (response.kind === "recordHumanObservation") {
        setMessage(`人工意见已保存 · ${response.record.status === "current" ? "当前依据" : "历史依据"} · ${response.path}`);
      }
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setRunning(false);
    }
  }

  async function runVlmReview() {
    if (!result) return;
    setRunning(true);
    setMessage("");
    try {
      await window.aivoraV4.request({
        kind: "cloudVision",
        projectId: snapshot.project.id,
        revision: snapshot.revision,
        observationId: result.observationId,
        ...(selected.length ? { frameIds: selected } : { useContactSheet: true }),
      });
      setMessage("VLM 云端审片完成，请在已保存观察面板查看并按需转为导演修订卡。");
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setRunning(false);
    }
  }

  return (
    <details className="observation-panel">
      <summary>实际帧观察 / 人工反馈</summary>
      <p className="hint">
        抽取已选媒体的实际帧与真实 PTS 接触表。支持人工看片标注或显式批准 VLM 云端审片（同证据自动去重，绝不自动覆盖已采用镜头）。
      </p>
      <div className="row wrap">
        {choices.some(c => c.selection.purpose !== "seam") &&
          <label className="field">重点检查的原片秒数（可选，最多三处，对比时指采用版）
            <input value={keyInput} placeholder="例如 3.24、3.28、3.32" onChange={e => setKeyInput(e.target.value)}/>
          </label>}
        {choices.map(({label, selection}, idx) => {
          if (selection.purpose === "seam") return <button key={idx} disabled={busy || running}
            onClick={() => void observe(selection)}>{label}</button>;
          const alternate = selection.purpose === "comparison" ? selection.alternateTakeId : undefined;
          const takeId = selection.purpose === "take-review" ? selection.takeId :
            snapshot.production.takeSelections.find(s => s.shotId === snapshot.production.takes.find(t => t.id === alternate)?.shotId)?.takeId;
          const clips = picture(snapshot).filter(c => c.takeId && c.takeId === takeId);
          if (!clips.length) return <button key={idx} disabled={busy || running} onClick={() => void observe(selection)}>{label} · 候选源段</button>;
          return clips.map((c, i) => <button key={idx + ":" + c.id} disabled={busy || running}
            onClick={() => void observe({ ...selection, clipId: c.id })}>
            {label} · 第 {i+1}/{clips.length} 段 · 原片 {(c.sourceInTick/240000).toFixed(3)}–{(c.sourceOutTick/240000).toFixed(3)} 秒
          </button>);
        })}
        {running && <button onClick={() => void window.aivoraV4.request({ kind: "cancelRender" })}>取消观察</button>}
      </div>
      {message && <p role="status">{message}</p>}
      {result && result.projectId === snapshot.project.id && (
        <section className="stack-8" data-testid="observation-result">
          <strong>
            {result.manifest.frames.length} 个实际帧 · {result.manifest.basis.purpose}
          </strong>
          <p className="hint">
            修订 {result.revision}
            {result.revision === snapshot.revision ? "" : "（历史证据）"} · {result.directory}
          </p>
          <img className="observation-sheet" alt="实际媒体接触表" src={result.url} />
          <p className="hint">先记录看到的事实，再写建议。仅为指定原片抽样，不能证明连续动作、时间线合成、叠字、原声或全片通过。</p>
          <div className="row wrap">
            {result.manifest.frames.map((frame) => (
              <label className="row" key={frame.id}>
                <input
                  type="checkbox"
                  checked={selected.includes(frame.id)}
                  onChange={(e) =>
                    setSelected((old) => (e.target.checked ? [...old, frame.id] : old.filter((id) => id !== frame.id)))
                  }
                />
                <span className="tabular">{frame.id} · {result.manifest.basis.targets[frame.targetIndex]?.role}
                  · {frame.frameIndex} 帧 · {(frame.sourceTick / 240000).toFixed(3)}s</span>
              </label>
            ))}
          </div>
          <label className="field">
            人工观察类别
            <select aria-label="人工观察类别" value={findingKind} onChange={(e) => setKind(e.target.value as typeof findingKind)}>
              <option value="fact">实际观察</option>
              <option value="suggestion">创作修改建议</option>
            </select>
          </label>
          <label className="field">
            人工看片意见
            <textarea
              aria-label="人工看片意见"
              value={finding}
              onChange={(e) => setFinding(e.target.value)}
              placeholder="请选取能支持此意见的帧"
            />
          </label>
          <div className="row wrap">
            <button className="primary" disabled={running || busy || !selected.length || !finding.trim()} onClick={() => void record()}>
              保存绑定实际帧的人工意见
            </button>
            <button disabled={running || busy || result.revision !== snapshot.revision} onClick={() => void runVlmReview()}>
              <Eye size={14} strokeWidth={1.75} aria-hidden="true" /> VLM 智能审片（{selected.length ? `${selected.length} 帧` : "接触表"}）
            </button>
          </div>
        </section>
      )}
    </details>
  );
}

export function ObservationHistory({
  snapshot,
  edit,
}: {
  snapshot: Snapshot;
  edit?(command: RevisionEdit, description: string): void;
}) {
  const [history, setHistory] = useState<Extract<ExtraDesktopResponse, { kind: "observationHistory" }>>();
  const [error, setError] = useState("");
  const current = history?.projectId === snapshot.project.id && history.revision === snapshot.revision ? history.records : undefined;

  return (
    <details className="panel observation-panel">
      <summary>
        <span>已保存人工观察</span> / 模型候选
      </summary>
      <div className="row wrap">
        <button
          onClick={() => {
            setError("");
            void window.aivoraV4
              .request({ kind: "listObservations", projectId: snapshot.project.id, revision: snapshot.revision })
              .then((result) => {
                if (result.kind === "observationHistory") setHistory(result);
              })
              .catch((e) => setError(e instanceof Error ? e.message : String(e)));
          }}
        >
          查看已保存观察
        </button>
      </div>
      {edit && <RevisionHistory snapshot={snapshot} edit={edit}/>}
      {current && (
        <div className="stack-8" data-testid="observation-history">
          <small>{current.length} 条记录</small>
          {current.map(({ manifest, record }) => {
            return (
              <article className="candidate-row" key={record.recordId}>
                <strong>
                  {record.status === "current" ? "当前依据" : "历史依据"} · {manifest.basis.purpose} · 修订 {manifest.basis.revision}
                </strong>
                <p className="hint">
                  {record.observer.kind === "vlm" ? `模型候选 · 未人工确认 · ${record.observer.modelVersion}` : "人工记录"}
                </p>
                {record.outcome === "no-reportable-findings" && <p>在已批准静帧中未报告问题，不代表审片通过。</p>}
                {record.outcome === "insufficient-evidence" && <p>证据不足，无法判断；需补充证据或人工看片。</p>}
                {record.findings.map((finding, index) => (
                  <div className="row between wrap" key={index}>
                    <p>
                      {finding.kind === "fact" ? (record.observer.kind === "vlm" ? "模型观察陈述" : "实际观察") : "修改建议"}：
                      {finding.text}（{finding.frameIds.join("、")}）
                      {record.observer.kind === "vlm" && finding.confidence !== undefined && (
                        <small> · 自报置信度 {Math.round(finding.confidence * 100)}%</small>
                      )}
                    </p>
                    {edit && record.status === "current" && <ObservationDecision
                      item={{manifest,record}} index={index} snapshot={snapshot} edit={edit}/>}
                  </div>
                ))}
                <small className="tabular">证据 {manifest.evidenceDigest.slice(0, 16)} · 不会自动采用或改稿</small>
              </article>
            );
          })}
        </div>
      )}
      {error && <p role="alert">{error}</p>}
    </details>
  );
}
