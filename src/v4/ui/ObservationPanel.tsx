import { ClipboardEdit, Eye } from "lucide-react";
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

  if (!choices.length) return null;

  async function observe(selection: ObservationSelection) {
    setRunning(true);
    setMessage("");
    setFinding("");
    setSelected([]);
    try {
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
        {choices.map((choice) => (
          <button key={choice.label} disabled={busy || running} onClick={() => void observe(choice.selection)}>
            {choice.label}
          </button>
        ))}
        {running && <button onClick={() => void window.aivoraV4.request({ kind: "cancelRender" })}>取消观察</button>}
      </div>
      {message && <p role="status">{message}</p>}
      {result && (
        <section className="stack-8" data-testid="observation-result">
          <strong>
            {result.manifest.frames.length} 个实际帧 · {result.manifest.basis.purpose}
          </strong>
          <p className="hint">
            修订 {result.revision}
            {result.revision === snapshot.revision ? "" : "（历史证据）"} · {result.directory}
          </p>
          <img className="observation-sheet" alt="实际媒体接触表" src={result.url} />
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
                <span className="tabular">{frame.id} · {(frame.sourceTick / 240000).toFixed(2)}s</span>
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
            <button disabled={running || busy} onClick={() => void runVlmReview()}>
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
      {current && (
        <div className="stack-8" data-testid="observation-history">
          <small>{current.length} 条记录</small>
          {current.map(({ manifest, record }) => {
            const targetShotId = manifest.basis?.targets?.[0]?.shotId;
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
                    {edit && targetShotId && (
                      <button
                        onClick={() =>
                          edit(
                            {
                              type: "addDirectorRevisionCard",
                              card: {
                                id: crypto.randomUUID(),
                                templateVersion: "v1",
                                shotId: targetShotId,
                                observationRecordId: record.recordId,
                                category: manifest.basis.purpose === "seam" ? "seam" : "consistency",
                                issueSummary: finding.text.slice(0, 80),
                                actionInstruction: finding.text,
                                createdAt: new Date().toISOString(),
                              },
                            },
                            "转为导演修订卡",
                          )
                        }
                      >
                        <ClipboardEdit size={13} strokeWidth={1.75} aria-hidden="true" /> 转为导演修订卡
                      </button>
                    )}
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
