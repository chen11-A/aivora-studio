import { useState } from "react";
import type { ProjectWorkspace, Shot } from "@shared/types/domain";
import { ModalShell } from "../../components/ui/OverlayShell";
import { getDesktopClient } from "../../lib/desktop-client";
import { flushPendingSaves, useStudioStore } from "../../store/useStudioStore";
import { isCurrentStudioSession, studioSessionToken } from "../../store/studio-session";

export function SpatialSceneBinding({ open, workspace, shot, onClose, onBound }: { open: boolean; workspace: ProjectWorkspace; shot: Shot; onClose: () => void; onBound: () => void }) {
  const [name, setName] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  async function bind(assetId?: string) {
    if (busy || (!assetId && !name.trim())) return;
    setBusy(true); setError("");
    const session = studioSessionToken();
    try {
      if (!(await flushPendingSaves())) throw new Error("还有未保存的修改，请先处理。");
      const client = getDesktopClient();
      if (!isCurrentStudioSession(session, workspace.project.id) || useStudioStore.getState().workspace?.project.id !== workspace.project.id) throw new Error("作品已切换，请重新操作。");
      const asset = assetId ? workspace.assets.find((a) => a.id === assetId && a.kind === "scene") : await client.createAsset({ projectId: workspace.project.id, kind: "scene", name: name.trim() });
      if (!asset) throw new Error("场景不存在，请重新选择。");
      const latest = await client.openProject(workspace.project.id);
      const current = latest.shots.find((s) => s.id === shot.id && s.episodeId === shot.episodeId);
      if (!current || !isCurrentStudioSession(session, workspace.project.id) || useStudioStore.getState().workspace?.project.id !== workspace.project.id) throw new Error("镜头或作品已改变，请重新操作。");
      await client.updateShot({ projectId: workspace.project.id, shotId: shot.id, characterAssetIds: [...new Set([...current.characterAssetIds, asset.id])] });
      const refreshed = await client.openProject(workspace.project.id);
      if (!isCurrentStudioSession(session, workspace.project.id) || useStudioStore.getState().workspace?.project.id !== workspace.project.id) throw new Error("作品已切换，未覆盖当前界面。");
      useStudioStore.getState().applyIncomingWorkspace(refreshed);
      onBound();
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(false); }
  }
  return <ModalShell open={open} onClose={onClose} ariaLabel="为镜头选择场景" testId="spatial-scene-binding">
    <div className="p-4 flex flex-col gap-3 bg-[var(--bg-surface)] text-[var(--text-primary)]">
      <strong>为本镜选择场景</strong><p className="text-xs">先选择或新建本地场景，再导入 3D 文件。该关联只影响本镜；本地导入无需云账号。</p>
      {workspace.assets.filter((a) => a.kind === "scene").map((asset) => <button key={asset.id} type="button" className="btn-secondary" disabled={busy} onClick={() => void bind(asset.id)}>{asset.name}</button>)}
      <label>新场景名称 <input aria-label="新场景名称" value={name} onChange={(e) => setName(e.target.value)} /></label>
      <button type="button" className="btn-primary" disabled={busy || !name.trim()} onClick={() => void bind()}>新建并关联本镜</button>
      {error && <p role="alert">{error}</p>}<button type="button" className="btn-secondary" onClick={onClose} disabled={busy}>取消</button>
    </div>
  </ModalShell>;
}
