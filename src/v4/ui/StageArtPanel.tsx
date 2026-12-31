import { adjacentArtCuts, artContinuity } from "../stage/art-continuity";
import { useState } from "react";
import type { RevisionEdit, Snapshot } from "../app/contracts";
import { currentDirectorProposal, referenceRoleLabel, type DirectorShot } from "../film";
import { artForShot, artKeys, artLabels, isLocked, layerOf, previewArt, type ArtChange, type ArtFields, type ArtScope } from "../stage/art";
import { canonicalJson } from "../core/json";

interface Props {
  snapshot: Snapshot;
  busy: boolean;
  edit(command: RevisionEdit, description: string): void;
}

export function StageArtPanel(props: Props) {
  const { snapshot } = props;
  const proposal = currentDirectorProposal(snapshot.film);
  if (!proposal) return <p className="hint">采用分镜后，可在此查看作品、场次与镜头的美术覆盖关系，并冻结参考。</p>;
  return <details className="panel" data-testid="art-direction">
    <summary>美术规范与版本冻结</summary>
    <p className="hint">镜头例外优先，其次是场次和作品。画幅取自时间线。色板仅提示偏色，身份与灯位须人工核对。后期备注不进入生成提示。</p>
    <ArtEditor key={[snapshot.project.id, snapshot.revision, proposal.id].join("/")} {...props} shots={proposal.shots} />
  </details>;
}

function ArtEditor({ snapshot: input, busy, edit, shots }: Props & { shots: DirectorShot[] }) {
  const active = input.scenes.filter(s => s.episodeId === input.production.activeEpisodeId && shots.some(shot => shot.sceneId === s.id));
  const [sceneId, setSceneId] = useState(active[0]?.id);
  const [scope, setScope] = useState<ArtScope>("shot");
  const [selected, setSelected] = useState<string[]>([]);
  const [fields, setFields] = useState<ArtFields>({});
  const [entityId, setEntityId] = useState("");
  const [variant, setVariant] = useState("inherit");
  const [preview, setPreview] = useState<ArtChange>();
  const [error, setError] = useState("");
  const sceneShots = shots.filter(s => s.sceneId === sceneId);
  const reset = () => {
    setPreview(undefined);
    setError("");
    setFields({});
    setSelected([]);
    setEntityId("");
  };
  const ids = scope === "project" ? [input.project.id] : scope === "scene" && sceneId ? [sceneId] : selected;
  const existing = ids.length === 1 ? layerOf(input, scope, ids[0]!) : undefined;
  const name = (id: string) => input.film.outline?.entities.find(e => e.id === id)?.name ?? id;
  const version = (id: string | null) => id === null ? "母图" : input.film.variants.find(v => v.id === id)?.name ?? id;
  const variants = input.film.variants.filter(v => v.entityId === entityId && v.outlineId === input.film.outline?.id);
  const entityChoices = input.film.outline?.entities.filter(e => scope !== "shot" || selected.every(id =>
    sceneShots.find(s => s.id === id)?.referenceEntityIds.includes(e.id)));
  const offer = (command: ArtChange) => {
    try { previewArt(input, command); setPreview(command); setError(""); }
    catch (e) { setPreview(undefined); setError(e instanceof Error ? e.message : String(e)); }
  };
  const diff = preview && previewArt(input, preview).diff;
  let cuts:ReturnType<typeof adjacentArtCuts> = [];
  let unavailable=false;
  try { cuts=adjacentArtCuts(input); } catch { unavailable=true; }
  if (!active.length) return <p>当前分集尚无采用的镜头。</p>;
  return <div className="stack-8">
    <div className="row wrap">
      <label className="field">查看场次<select value={sceneId} onChange={e => { reset(); setSceneId(e.target.value); }}>
        {active.map(s => <option key={s.id} value={s.id}>{s.title}</option>)}</select></label>
      <label className="field">编辑范围<select data-testid="art-scope" value={scope} onChange={e => { reset(); setScope(e.target.value as ArtScope); }}>
        <option value="project">作品全部场次</option><option value="scene">当前场次</option><option value="shot">勾选镜头</option>
      </select></label>
      <small>生效画幅 {input.timeline.width} × {input.timeline.height} · 冻结镜和锁定镜保留原规范</small>
    </div>
    {sceneShots.map(shot => {
      const art = artForShot(input, shot);
      const locked = isLocked(input, shot.id);
      return <article className="candidate-row" key={shot.id}>
        <div className="row between wrap">
          <label className="row"><input type="checkbox" aria-label={"选择美术镜头 " + shot.title}
            disabled={scope !== "shot" || art.frozen || locked} checked={selected.includes(shot.id)}
            onChange={e => { setPreview(undefined); setEntityId(""); setSelected(e.target.checked ?
              [...selected, shot.id] : selected.filter(id => id !== shot.id)); }} />
            <strong>{shot.title}</strong> {locked ? "已锁镜" : art.frozen ? "美术已冻结" : "随上级更新"}
          </label>
          <button data-testid="art-freeze" disabled={busy || locked && art.frozen}
            onClick={() => offer({ kind: "freeze", shotIds: [shot.id], frozen: !art.frozen })}>
            {art.frozen ? "预览解冻" : "预览冻结"}
          </button>
        </div>
        <small>{art.visualStyle || "沿用默认基调"} · {art.value.width} × {art.value.height}</small>
        {art.value.fields.finish && <small>后期 {art.value.fields.finish}</small>}
        {art.value.entities.map(e => <small key={e.entityId}>{name(e.entityId)} / {version(e.variantId)} · {
          art.value.references.filter(r => r.entityId === e.entityId)
            .map(r => referenceRoleLabel(r.role) + " " + r.sha256.slice(0,12)).join("、") || "未选图"}</small>)}
        {unavailable && <small>当前剪辑不可解析，暂不能对照前镜。</small>}
        {cuts.filter(({right})=>(right.shotId??right.clipId)===shot.id).map(pair=>{
          const prior=shots.find(s=>s.id===(pair.left.shotId??pair.left.clipId));
          return <details key={pair.right.clipId} data-testid="art-cut-comparison">
            <summary>对照实际前镜 · {prior?.title??"未匹配导演镜头"} → {shot.title}</summary>
            {prior ? artContinuity(input,prior,shot,[pair]).map((line,i)=>
              <p className="hint" style={{overflowWrap:"anywhere"}} key={i}>{line}</p>)
              : <small>前镜缺少可关联的导演记录，请核对剪辑来源。</small>}
          </details>;
        })}
        {art.issues.map((issue, i) => <p key={i} role="alert">{issue}</p>)}
      </article>;
    })}
    <p className="hint">仅修改填过的字段。清空某项可恢复继承。角色变体按身份逐次更改。明确锁定的导演参考另须重审。</p>
    <div className="welcome-grid">
      {artKeys.map(key => <label className="field" key={key}>{artLabels[key]}
        <input maxLength={240} value={fields[key] ?? existing?.fields[key] ?? ""} placeholder="未填写则沿用"
          onChange={e => { setPreview(undefined); setFields({ ...fields, [key]: e.target.value }); }} /></label>)}
      <label className="field">另设参考版本<select value={entityId} onChange={e => {
        setEntityId(e.target.value); setVariant("inherit"); setPreview(undefined);
      }}><option value="">保持图像版本</option>
        {entityChoices?.map(e => <option key={e.id} value={e.id}>{e.name} · {e.id}</option>)}
      </select></label>
      {entityId && <label className="field">母资产与变体<select data-testid="art-variant" value={variant}
        onChange={e => { setPreview(undefined); setVariant(e.target.value); }}>
        <option value="inherit">恢复继承</option><option value="">明确使用母图</option>
        {variants.map(v => <option value={v.id} key={v.id}>{v.name}</option>)}
      </select></label>}
    </div>
    <button disabled={busy || ids.length === 0 || !Object.keys(fields).length && !entityId}
      onClick={() => offer({ kind: "art", scope, ids, fields, ...(entityId ? { variant: {entityId, variantId: variant || null} } : {}) })}>
      预览受影响镜头
    </button>
    {error && <p role="alert">{error}</p>}
    {preview && diff && <section className="stack-8" data-testid="art-diff">
      <strong>拟更改 {diff.length} 镜 · 仅在确认后写入</strong>
      {diff.map(({ shot, before, after }) => <div className="candidate-row" key={shot.id}>
        <b>{input.scenes.find(s => s.id === shot.sceneId)?.title} / {shot.title}</b>
        {artKeys.filter(key => before.value.fields[key] !== after.value.fields[key]).map(key =>
          <small key={key}>{artLabels[key]} {before.value.fields[key] || "未设"} → {after.value.fields[key] || "未设"}</small>)}
        {after.value.entities.map(e => {
          const prev = before.value.entities.find(a => a.entityId === e.entityId);
          return prev && prev.variantId !== e.variantId &&
            <small key={e.entityId}>{name(e.entityId)} {version(prev.variantId)} → {version(e.variantId)}</small>;
        })}
        {canonicalJson(before.value.references) !== canonicalJson(after.value.references) &&
          <small>图片 {before.value.references.map(c => c.sha256.slice(0,8)).join("、") || "未选"} → {after.value.references.map(c => c.sha256.slice(0,8)).join("、") || "未选"}</small>}
        {before.frozen !== after.frozen && <small>{after.frozen ? "冻结并保留当前版本" : "解除冻结，恢复继承"}</small>}
        {after.issues.map((msg, i) => <small key={i}>{msg}</small>)}
      </div>)}
      <button className="primary" data-testid="art-save" disabled={busy}
        onClick={() => edit({ type: "editStudio", change: preview }, "确认美术版本与影响范围")}>
        确认写入美术记录
      </button>
    </section>}
  </div>;
}

