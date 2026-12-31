import { useState } from "react";
import type { RevisionEdit, Snapshot } from "../app/contracts";
import type { StoredObservation } from "../core/observation-state";
import type { DirectorPreference, DirectorRevisionCard } from "../film/types";
import { activeRevisionCards, citedTargets, heldReviewShots, localOnlyScope, preferenceCurrent, revisionCurrent } from "../film/feedback";
import { TechniqueForm } from "./ObservationStudy";

export type ReviewProps = {
  snapshot: Snapshot; edit(command: RevisionEdit, description: string): void;
};
const scopes = {
  review: "仅复核", lettering: "仅纸面或字层", sound: "仅声音", performance: "本镜表演", camera: "本镜机位",
};
const attributes = { action:"动作", pause:"停顿", camera:"摄影", lettering:"字形" };
export function ObservationDecision({ item, index, snapshot, edit }: ReviewProps & { item: StoredObservation; index: number }) {
  const finding = item.record.findings[index]!;
  const choices = citedTargets(item, index);
  const [selection, select] = useState(choices.length === 1 ? "0" : "");
  const choice = selection ? choices[Number(selection)] : undefined;
  const [instruction, setInstruction] = useState("");
  const [protections, setProtections] = useState("");
  const [scope, setScope] = useState<keyof typeof scopes>(localOnlyScope(finding.text) ?? "review");
  const [attempt, setAttempt] = useState("1");
  const [reviewed, acknowledge] = useState(false);
  const [reason, setReason] = useState<DirectorPreference["reason"]>("unseen");
  const [attribute, setAttribute] = useState<DirectorPreference["attribute"]>("pause");
  const [order, setOrder] = useState("");
  const [note, setNote] = useState("");
  const local = localOnlyScope(finding.text + "\n" + instruction);
  const remote = scope === "performance" || scope === "camera";
  const valid = !!choice && !!instruction.trim() && reviewed && Number.isSafeInteger(Number(attempt)) && Number(attempt) > 0;
  function store(disposition: "repair" | "reject") {
    if (!choice || !valid) return;
    const card: DirectorRevisionCard = {
      id: crypto.randomUUID(), templateVersion: "v1", shotId: choice.target.shotId,
      evidence: choice.link, observationRecordId: item.record.recordId, attempt: Number(attempt),
      category: scope === "sound" ? "audio" : item.manifest.basis.purpose === "seam" ? "seam" : "consistency",
      scope, disposition, issueSummary: finding.text, actionInstruction: instruction.trim(),
      protections: protections.trim(), createdAt: new Date().toISOString(),
    };
    edit({ type: "addDirectorRevisionCard", card }, disposition === "reject" ? "退回当前证据段" : "按作者范围保存修订卡");
  }
  return <details style={{ width: "100%" }}>
    <summary>核对责任镜与允许修改的范围</summary>
    <label className="field">只列出引用帧所在镜头
      <select value={selection} onChange={e => { select(e.target.value); acknowledge(false); setInstruction(""); }}>
        <option value="">请选择责任镜</option>
        {choices.map(({ target, link }, i) => <option key={target.takeId} value={String(i)}>
          {target.role === "next" ? "后镜" : target.role === "previous" ? "前镜" : target.role === "alternate" ? "候选" : "已采用"}
          · {snapshot.shots.find(s => s.id === target.shotId)?.title} · {target.shotId.slice(-8)} · {link.frameIds.join("、")}
        </option>)}
      </select>
    </label>
    {choice && <div className="stack-8" key={choice.target.takeId}>
      <small>版本 {choice.target.takeId.slice(-8)} · 原片 [{(choice.target.sourceInTick/240000).toFixed(3)}, {(choice.target.sourceOutTick/240000).toFixed(3)}) 秒
        · 仅处理此镜，邻镜需另行复核。尝试编号由作者标注，不能将滑落前后的不同动作合判为成功。</small>
      <div className="row wrap">
        <label>尝试编号 <input type="number" min="1" step="1" value={attempt} onChange={e => { setAttempt(e.target.value); acknowledge(false); }}/></label>
        <select aria-label="修改范围" value={scope} onChange={e => { setScope(e.target.value as keyof typeof scopes); acknowledge(false); }}>
          {Object.entries(scopes).map(([key,label]) => <option key={key} value={key}>{label}</option>)}
        </select>
      </div>
      {finding.kind === "suggestion" && item.record.observer.kind === "vlm" && <>
        <button disabled={!!instruction.trim()} onClick={() => { setInstruction(finding.text); acknowledge(false); }}>选取这条模型建议作草稿</button>
        <small>模型建议只作为起点。涉及表演或机位时，请用自己的话明确修改内容和保护项，再单独确认。</small>
      </>}
      <label className="field">作者指令或退回原因
        <textarea value={instruction} placeholder="例如，只加深落款，不改动作" onChange={e => { setInstruction(e.target.value); acknowledge(false); }}/>
      </label>
      <label className="field">保护项
        <input value={protections} placeholder="如原声、剪点、手指位置" onChange={e => { setProtections(e.target.value); acknowledge(false); }}/>
      </label>
      <p className="hint">{remote ? local ? "检测到局部要求，请改选本机范围。" :
        "仅作者指令和保护项将在另行批准的本镜生成请求中使用。请核对原文和时点。" :
        "只存本机待办，不改表演、声轨、剪点或视频请求。"}</p>
      <label><input type="checkbox" checked={reviewed} onChange={e => acknowledge(e.target.checked)}/>
        已看片并确认此镜、范围和保护项。退回会阻止含该版本问题段的正式交付。</label>
      <div className="row wrap">
        <button disabled={!valid || (remote && (!!local || !protections.trim() || instruction.trim() === finding.text.trim()))} onClick={() => store("repair")}>
          {remote ? "确认本镜修订卡" : "保存本机待办"}
        </button>
        <button disabled={!valid} onClick={() => store("reject")}>退回该版本与范围</button>
      </div>
      {choice.link.basis.purpose === "comparison" && <details>
        <summary>登记本剧取舍</summary>
        <select aria-label="观看顺序" value={order} onChange={e => setOrder(e.target.value)}>
          <option value="">尚未完整观看</option><option value="0">只看采用版</option>
          <option value="01">先采用版，再候选</option><option value="10">先候选，再采用版</option>
        </select>
        <select aria-label="取舍缘由" value={reason} onChange={e => setReason(e.target.value as typeof reason)}>
          <option value="unseen">未完整比选</option><option value="only">唯一可用</option>
          <option value="budget">因预算妥协</option><option value="compared">主动比较后偏好</option>
        </select>
        <select aria-label="评价属性" value={attribute} onChange={e => setAttribute(e.target.value as typeof attribute)}>
          {Object.entries(attributes).map(([id, value]) => <option key={id} value={id}>{value}</option>)}
        </select>
        <input value={note} placeholder="只记录一项属性的取舍理由" onChange={e => setNote(e.target.value)}/>
        <button disabled={!reviewed || !note.trim() || (reason === "compared" && order.length < 2)} onClick={() =>
          edit({ type: "directorDecision", decision: { kind:"preference", preference: { id: crypto.randomUUID(), evidence: choice.link,
            watchedOrder: [...order].map(i => choice.link.basis.targets[Number(i)]!.takeId), reason, attribute, note } } }, "登记本剧取舍")}>
          保存到本剧
        </button>
      </details>}
      {finding.kind === "fact" && reviewed && <TechniqueForm snapshot={snapshot} edit={edit} evidence={choice.link}/>}
    </div>}
  </details>;
}

export function RevisionHistory({snapshot,edit}: ReviewProps) {
  const { film } = snapshot;
  const holds = heldReviewShots(snapshot);
  return <div className="stack-8">
    {holds.length > 0 && <p role="alert">当前画面仍含退回的源段 · {holds.join("、")}</p>}
    {[...(film.revisionCards ?? [])].reverse().map(card => {
      const current = revisionCurrent(snapshot, card);
      const active = current && activeRevisionCards(snapshot, card.shotId).some(c => c.id === card.id);
      return <details key={card.id}>
        <summary>{card.revoked ? "已撤回" : !current ? "依据已变" : card.disposition === "reject" ? "退回" : active ? "有效指令" : "仅本机"}
          · {snapshot.shots.find(s => s.id === card.shotId)?.title} · {card.shotId.slice(-8)} · {scopes[card.scope ?? "performance"]}</summary>
        <p>{card.issueSummary}</p>
        <p>作者意见 · {card.actionInstruction}</p>
        <p>保留 · {card.protections || "未指定"}</p>
        {card.evidence && <small>尝试 {card.attempt} · {card.evidence.frameIds.join("、")} · {card.evidence.evidenceDigest.slice(0,16)}</small>}
        {!card.revoked && <button onClick={() => edit({type:"directorDecision",decision:{kind:"withdraw",target:"revision",id:card.id}}, "撤回本次导演决定")}>
          撤回此项，保留历史
        </button>}
      </details>;
    })}
    {film.preferences?.map(p => <div key={p.id}>{preferenceCurrent(snapshot,p) ? "本剧当前剪辑取舍" : "仅历史，不推断偏好"}
      · {attributes[p.attribute]} · {p.note}
      {!p.revoked && <button onClick={() => edit({type:"directorDecision",decision:{kind:"withdraw",target:"preference",id:p.id}}, "撤回取舍")}>撤回取舍</button>}
    </div>)}
  </div>;
}
