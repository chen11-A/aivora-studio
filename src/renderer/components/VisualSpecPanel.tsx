import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { VisualSpecContent, VisualSpecScope, VisualSpecVersion } from "../../shared/types/visual-spec";
import { getDesktopClient } from "../lib/desktop-client";
import { useStudioStore } from "../store/useStudioStore";

const empty: VisualSpecContent = { palette: "", materials: "", lighting: "", composition: "", exceptions: "", referenceAssetIds: [] };
const fields = [["palette", "色彩"], ["materials", "材质与线条"], ["lighting", "光线与色温"], ["composition", "构图与机位"], ["exceptions", "例外与原因"]] as const;

export function VisualSpecPanel({ onClose }: { onClose: () => void }) {
  const workspace = useStudioStore((state) => state.workspace);
  const activeShotId = useStudioStore((state) => state.activeShotId);
  const activeEpisodeId = useStudioStore((state) => state.activeEpisodeId);
  const [scope, setScope] = useState<VisualSpecScope>("project");
  const [versions, setVersions] = useState<VisualSpecVersion[]>([]);
  const [content, setContent] = useState<VisualSpecContent>(empty);
  const [referenceText, setReferenceText] = useState("");
  const [reason, setReason] = useState("");
  const [message, setMessage] = useState("");
  const [loading, setLoading] = useState(false);
  const shot = workspace?.shots.find((item) => item.id === activeShotId && item.episodeId === activeEpisodeId);
  const sceneId = shot?.sceneId ?? workspace?.scenes.find((scene) => scene.episodeId === activeEpisodeId)?.id;
  const projectId = workspace?.project.id ?? "";
  const scopeId = scope === "project" ? projectId : scope === "scene" ? sceneId : shot?.id;
  const session = `${projectId}:${scope}:${scopeId ?? ""}`;
  const sessionRef = useRef(session);
  sessionRef.current = session;
  const latest = versions[0];
  const affectedShots = useMemo(() => (workspace?.shots ?? []).filter((item) => scope === "project" || (scope === "scene" ? item.sceneId === scopeId : item.id === scopeId)), [workspace?.shots, scope, scopeId]);
  const referenceIds = useMemo(() => referenceText.split(",").map((item) => item.trim()).filter(Boolean), [referenceText]);
  const dirty = useMemo(() => JSON.stringify({ ...content, referenceAssetIds: referenceIds }) !== JSON.stringify(latest?.content ?? empty) || Boolean(reason.trim()), [content, latest, reason, referenceIds]);

  useEffect(() => {
    let active = true;
    setVersions([]); setContent(empty); setReferenceText(""); setReason(""); setMessage("");
    if (!projectId || !scopeId) return () => { active = false; };
    setLoading(true);
    void getDesktopClient().listVisualSpecVersions({ projectId, scope, scopeId }).then((items) => {
      if (active) { setVersions(items); setContent(items[0]?.content ?? empty); setReferenceText(items[0]?.content.referenceAssetIds.join(", ") ?? ""); }
    }).catch((error: unknown) => { if (active) setMessage(String(error)); }).finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [projectId, scope, scopeId]);

  const switchScope = (next: VisualSpecScope) => {
    if (dirty && !window.confirm("当前视觉规范有未保存修改，切换范围会丢弃这些修改。继续吗？")) return;
    setScope(next);
  };
  const close = () => {
    if (dirty && !window.confirm("当前视觉规范有未保存修改，关闭会丢弃这些修改。继续吗？")) return;
    onClose();
  };
  const save = async () => {
    if (!projectId || !scopeId || loading || workspace?.readOnlyReason) return;
    setLoading(true); setMessage("");
    try {
      const saved = await getDesktopClient().saveVisualSpecVersion({ projectId, scope, scopeId, expectedRevision: latest?.revision ?? 0, content: { ...content, referenceAssetIds: referenceIds }, reason });
      useStudioStore.setState((state) => {
        const current = state.workspace;
        if (!current || current.project.id !== projectId || (current.visualSpecs?.find((item) => item.scope === scope && item.scopeId === scopeId)?.revision ?? 0) >= saved.revision) return {};
        return { workspace: { ...current, visualSpecs: [...(current.visualSpecs ?? []).filter((item) => !(item.scope === scope && item.scopeId === scopeId)), saved] } };
      });
      if (sessionRef.current === session) { setVersions((current) => [saved, ...current]); setContent(saved.content); setReferenceText(saved.content.referenceAssetIds.join(", ")); setReason(""); setMessage(`已保存第 ${saved.revision} 版。`); }
    } catch (error) { if (sessionRef.current === session) setMessage(String(error)); } finally { if (sessionRef.current === session) setLoading(false); }
  };
  return createPortal(<div role="dialog" aria-label="视觉规范" className="fixed inset-0 z-[100] bg-black/70 flex items-center justify-center p-4">
    <div className="bg-[var(--bg-surface)] rounded-xl p-4 w-full max-w-3xl max-h-[90vh] overflow-auto text-[var(--text-primary)]">
      <div className="flex justify-between items-center"><h2>视觉规范与版本</h2><button type="button" className="btn-secondary" onClick={close}>关闭</button></div>
      <p>记录作品基准、场次和镜头例外：更具体范围的非空字段覆盖上层，例外与参考累加。生成使用文字规范并核对参考是否实际发送；审片使用文字规范，参考样张仍需人工比较。</p>
      <div className="flex gap-2 my-2">{(["project", "scene", "shot"] as const).map((value) => <button key={value} type="button" className="btn-secondary" disabled={loading} aria-pressed={scope === value} onClick={() => switchScope(value)}>{value === "project" ? "作品" : value === "scene" ? "当前场次" : "当前镜头"}</button>)}</div>
      {!scopeId ? <p>当前没有可用的场次或镜头。</p> : <>
        <details><summary>此范围可能影响 {affectedShots.length} 个镜头；已有素材保留，请逐镜复审</summary><ul>{affectedShots.map((item) => <li key={item.id}>{item.title} · {item.id}</li>)}</ul></details>
        <p>当前版本：{latest?.revision ?? "尚未创建"}。选择旧版可载入，再保存为新版本。</p>
        <select aria-label="查看历史版本" className="w-full" value="" onChange={(event) => {
          const selected = versions.find((item) => item.revision === Number(event.target.value));
          if (selected && (!dirty || window.confirm("载入历史版本会替换未保存修改，继续吗？"))) { setContent(selected.content); setReferenceText(selected.content.referenceAssetIds.join(", ")); }
        }}><option value="">选择历史版本</option>{versions.map((item) => <option key={item.revision} value={item.revision}>第 {item.revision} 版 · {item.createdAt} · {item.reason || "无变更说明"}</option>)}</select>
        {fields.map(([key, label]) => <label key={key} className="block my-2">{label}<textarea className="w-full" rows={2} value={content[key]} onChange={(event) => setContent({ ...content, [key]: event.target.value })} /></label>)}
        <label className="block my-2">参考素材 ID（逗号分隔）<input className="w-full" value={referenceText} onChange={(event) => setReferenceText(event.target.value)} /></label>
        <details><summary>查看作品素材 ID</summary><ul>{workspace?.assets.map((asset) => <li key={asset.id}>{asset.name} · {asset.id}</li>)}</ul></details>
        <label className="block my-2">本次变更说明<input className="w-full" value={reason} onChange={(event) => setReason(event.target.value)} /></label>
        <button type="button" className="btn-primary" disabled={loading || Boolean(workspace?.readOnlyReason)} onClick={() => void save()}>保存新版本</button>
      </>}
      {message && <p role="status">{message}</p>}
    </div>
  </div>, document.body);
}
