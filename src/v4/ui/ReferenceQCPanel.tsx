import { Layers } from "lucide-react";
import { useState } from "react";
import type { Snapshot } from "../app/contracts";
import type { ExtraDesktopResponse } from "../app/extra-contracts";
import { referenceLabel } from "../film";

export function ReferenceQCPanel({ snapshot, busy }: { snapshot: Snapshot; busy: boolean }) {
  const [requireTransparency, setRequireTransparency] = useState(false);
  const [result, setResult] = useState<Extract<ExtraDesktopResponse, { kind: "referenceInspect" }>>();
  const [consistency, setConsistency] = useState<Extract<ExtraDesktopResponse, { kind: "referenceConsistency" }>>();
  const [sheet, setSheet] = useState<Extract<ExtraDesktopResponse, { kind: "referenceSheet" }>>();
  const [running, setRunning] = useState(false);
  const [message, setMessage] = useState("");
  const [selected, setSelected] = useState<string[]>([]);

  const current = result?.revision === snapshot.revision && result.projectId === snapshot.project.id ? result.inspections : undefined;
  const currentConsistency =
    consistency?.revision === snapshot.revision && consistency.projectId === snapshot.project.id ? consistency.reports : undefined;

  async function check() {
    setRunning(true);
    setMessage("");
    setResult(undefined);
    setSheet(undefined);
    setSelected([]);
    try {
      const response = await window.aivoraV4.request({
        kind: "referenceInspect",
        projectId: snapshot.project.id,
        revision: snapshot.revision,
        requireTransparency,
      });
      if (response.kind === "referenceInspect") {
        setResult(response);
        setSelected(
          response.inspections
            .filter((item) => item.status === "valid")
            .slice(0, 12)
            .map((item) => item.inspectionDigest),
        );
        setMessage("参考像素检查完成");
      }
    } catch (e) {
      setMessage(e instanceof Error ? e.message : String(e));
    } finally {
      setRunning(false);
    }
  }

  async function checkConsistency() {
    setRunning(true);
    setMessage("");
    setConsistency(undefined);
    try {
      const response = await window.aivoraV4.request({
        kind: "referenceConsistency",
        projectId: snapshot.project.id,
        revision: snapshot.revision,
      });
      if (response.kind === "referenceConsistency") {
        setConsistency(response);
        setMessage("多角度设定色板与覆盖一致性检查完成");
      }
    } catch (e) {
      setMessage(e instanceof Error ? e.message : String(e));
    } finally {
      setRunning(false);
    }
  }

  async function exportSheet() {
    setRunning(true);
    setMessage("");
    try {
      const response = await window.aivoraV4.request({
        kind: "referenceSheet",
        projectId: snapshot.project.id,
        revision: snapshot.revision,
        inspectionDigests: selected,
        requireTransparency,
      });
      if (response.kind === "referenceSheet") {
        setSheet(response);
        setMessage("真实参考接触表已导出");
      }
    } catch (e) {
      setMessage(e instanceof Error ? e.message : String(e));
    } finally {
      setRunning(false);
    }
  }

  return (
    <details className="panel reference-qc-panel">
      <summary>已采用参考 · 真实像素检查</summary>
      <p className="hint">
        读取当前已采用参考的实际图片字节、解码 alpha 像素与多角度色板直方图统计。透明度不等于身份一致，接触表仅供人工对比；不会自动改动采用状态。
      </p>
      <label className="row">
        <input
          type="checkbox"
          aria-label="参考必须具有透明像素"
          checked={requireTransparency}
          onChange={(e) => {
            setRequireTransparency(e.target.checked);
            setResult(undefined);
            setSheet(undefined);
            setSelected([]);
          }}
        />
        本次参考必须具有有效透明像素
      </label>
      <div className="row wrap">
        <button disabled={busy || running} onClick={() => void check()}>检查当前已采用参考</button>
        <button disabled={busy || running} onClick={() => void checkConsistency()}>
          <Layers size={14} strokeWidth={1.75} aria-hidden="true" /> 多角度一致性核验
        </button>
        {running && <button onClick={() => void window.aivoraV4.request({ kind: "cancelRender" })}>取消参考检查</button>}
      </div>
      {message && <p role="status">{message}</p>}

      {currentConsistency && (
        <section className="stack-8" data-testid="reference-consistency-results">
          {currentConsistency.length === 0 ? (
            <small>当前尚无已采用的实体参考图。</small>
          ) : (
            currentConsistency.map((rep) => (
              <article className="candidate-row" key={`${rep.entityId}:${rep.variantId ?? "base"}`}>
                <div className="row between wrap">
                  <strong>{rep.entityName} · 视角 {rep.rolesCompared.join(" / ")}</strong>
                  <span className={rep.status === "consistent" ? "badge used" : "badge warn"}>
                    {rep.status === "consistent" ? "色板一致" : rep.status === "single-angle" ? "单角度设定" : "待人工复核"} · {(rep.paletteSimilarity * 100).toFixed(0)}%
                  </span>
                </div>
                <small>{rep.message}</small>
              </article>
            ))
          )}
        </section>
      )}

      {current && (
        <section className="stack-8" data-testid="reference-qc-results">
          <p>{current.length} 个已采用参考 · 身份一致性未评估</p>
          {current.map((item) => {
            const label = referenceLabel(snapshot.film, snapshot.assets, item);
            return (
              <article className="candidate-row" key={item.candidateId}>
                <div className="row">
                  <input
                    type="checkbox"
                    aria-label={`选择 ${label} 参考检查`}
                    disabled={item.status !== "valid" || (!selected.includes(item.inspectionDigest) && selected.length >= 12)}
                    checked={selected.includes(item.inspectionDigest)}
                    onChange={(e) =>
                      setSelected((old) =>
                        e.target.checked ? [...old, item.inspectionDigest] : old.filter((id) => id !== item.inspectionDigest),
                      )
                    }
                  />
                  <strong>{label} · {item.status === "valid" ? "像素检查有效" : "检查无效"}</strong>
                </div>
                <p className="tabular">
                  {item.format?.toUpperCase()} {item.width ?? "—"} × {item.height ?? "—"} · {item.alpha?.encoding ?? "无可验证 alpha"}
                  {item.alpha ? ` · ${item.alpha.decodedBitDepth}-bit alpha` : ""}
                </p>
                {item.alpha && (
                  <p
                    className="tabular"
                    data-testid="alpha-pixels"
                    data-transparent={item.alpha.transparent}
                    data-semitransparent={item.alpha.semitransparent}
                    data-opaque={item.alpha.opaque}
                    data-total={item.alpha.total}
                  >
                    全透明 {item.alpha.transparent} · 半透明 {item.alpha.semitransparent} · 不透明 {item.alpha.opaque} · 共 {item.alpha.total} 像素
                  </p>
                )}
                {item.issues.map((issue, index) => (
                  <p role={item.status === "invalid" ? "alert" : undefined} key={index}>{issue}</p>
                ))}
                <small className="tabular">素材 SHA256 {item.sha256}</small>
              </article>
            );
          })}
          <button disabled={busy || running || !selected.length} onClick={() => void exportSheet()}>导出所选有效参考接触表</button>
        </section>
      )}

      {sheet && (
        <section className="stack-8" data-testid="reference-sheet-result">
          <p>{sheet.sheet.tiles.length} 个实际参考 · {sheet.sheet.path} · {sheet.revision === snapshot.revision ? "当前版本" : "历史版本"}</p>
          <img className="observation-sheet" alt="真实参考图片接触表" src={sheet.url} />
          <small className="tabular">SHA256 {sheet.sheet.sha256} · 未评估多角度身份一致</small>
        </section>
      )}
    </details>
  );
}
