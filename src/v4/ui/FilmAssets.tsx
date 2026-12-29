import { useState } from "react";
import type { Snapshot, RevisionEdit } from "../app/contracts";
import type { FilmEntity } from "../film";
import { acceptsRender } from "./render-identity";

const labels = { character: "角色", location: "场景", prop: "道具" };
type Props = { snapshot: Snapshot; busy: boolean; edit(command: RevisionEdit, description: string): void; importImages(): void };
export function FilmAssets({ snapshot, busy, edit, importImages }: Props) {
  const outline = snapshot.film.outline;
  const current = outline?.scriptRevision === snapshot.film.scriptRevision;
  return <section className="panel">
    <div className="row between"><h2>角色、场景与道具参考</h2><button className="primary" disabled={busy} onClick={importImages}>导入参考图片</button></div>
    <p className="hint">本地 PNG / JPEG 只作为参考候选。明确采用后用于故事卷，无法替代真实视频；远程模型未验证，赠金-only 未核实，远程派发已关闭。</p>
    {!current ? <p className="hint">请先在剧本页确认当前稿的故事节拍。</p> : !outline?.entities.length ? <p className="hint">本稿还没有实体，在剧本节拍编辑中添加。</p> :
      <div className="film-entities">{outline.entities.map(entity => <EntityCard key={entity.id} entity={entity} {...{snapshot,busy,edit}} />)}</div>}
  </section>;
}

function EntityCard({ snapshot, busy, edit, entity }: Omit<Props, "importImages"> & { entity: FilmEntity }) {
  const [selected, setSelected] = useState("");
  const [variantId,setVariantId]=useState("");const [variantName,setVariantName]=useState("");
  const [image, setImage] = useState<{ url: string; assetId: string; revision: number }>();
  const [error, setError] = useState("");
  const outlineId = snapshot.film.outline?.id;
  const variants=snapshot.film.variants.filter(item=>item.entityId===entity.id&&item.outlineId===outlineId&&item.scriptRevision===snapshot.film.scriptRevision);
  const selectedVariant=variants.some(item=>item.id===variantId)?variantId:undefined;
  const candidates = snapshot.film.candidates.filter(item => item.entityId === entity.id && item.outlineId === outlineId && item.scriptRevision === snapshot.film.scriptRevision && item.variantId===selectedVariant);
  const adopted = snapshot.film.adoptions.find(item => item.entityId === entity.id && item.role === "primary" && item.variantId===selectedVariant);
  const available = snapshot.assets.filter(asset => asset.kind === "image" && !candidates.some(item => item.assetId === asset.id));
  const inspect = async (assetId: string) => {
    setImage(undefined);
    setError("");
    try {
      const response = await window.aivoraV4.request({ kind: "reference", projectId: snapshot.project.id, revision: snapshot.revision, assetId });
      if (response.kind === "reference" && acceptsRender(snapshot, response) && response.assetId === assetId) setImage(response);
    } catch (error) { setError(error instanceof Error ? error.message : String(error)); }
  };
  return <article className="shot-card entity-card">
    <div className="shot-label"><strong>{entity.name}</strong><span className="badge">{labels[entity.kind]}</span></div>
    <div className="reference-preview">{image?.revision === snapshot.revision ? <img alt={`${entity.name} 参考图片`} src={image.url} /> : <span>参考图片候选</span>}</div>
    {error && <p className="hint" role="alert">{error}</p>}
    <details><summary>母资产 / 版本</summary><label className="field">参考版本<select aria-label={`${entity.name} 参考版本`} value={selectedVariant??""} onChange={e=>{setVariantId(e.target.value);setSelected("");setImage(undefined);}}><option value="">母资产</option>{variants.map(item=><option key={item.id} value={item.id}>{item.name}</option>)}</select></label><div className="row wrap"><input aria-label={`${entity.name} 新版本名称`} placeholder="例如：雨夜服装" value={variantName} onChange={e=>setVariantName(e.target.value)}/><button disabled={busy||!variantName.trim()} onClick={()=>{edit({type:"addFilmVariant",entityId:entity.id,name:variantName},"新增资产版本");setVariantName("");}}>新增资产版本</button></div><p className="hint">不同版本独立采用；不覆盖母资产，不自动改变既有镜头。</p></details>
    <label className="field">加入候选<select aria-label={`${entity.name} 参考素材`} value={selected} onChange={event => setSelected(event.target.value)}>
      <option value="">选择已导入图片</option>{available.map(asset => <option value={asset.id} key={asset.id}>{asset.name}</option>)}
    </select></label>
    <button disabled={busy || !available.some(asset => asset.id === selected)} onClick={() => { edit({ type: "addAssetCandidate", entityId: entity.id, assetId: selected,variantId:selectedVariant }, "添加参考候选"); setSelected(""); }}>添加参考候选</button>
    {candidates.map(candidate => {
      const asset = snapshot.assets.find(item => item.id === candidate.assetId);
      const used = adopted?.candidateId === candidate.id;
      return <div className="candidate-row" key={candidate.id}><small>{asset?.name ?? "素材缺失"}</small>
        <div className="row wrap"><button onClick={() => void inspect(candidate.assetId)}>查看图片</button><button disabled={busy || used || !asset} className={used ? "" : "primary"} onClick={() => edit({ type: "adoptAssetCandidate", candidateId: candidate.id }, "采用参考")}>{used ? "已采用参考" : "采用参考"}</button></div></div>;
    })}
  </article>;
}
