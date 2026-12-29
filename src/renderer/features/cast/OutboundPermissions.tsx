import { useEffect, useState } from "react";
import { ShieldCheck } from "lucide-react";
import type { Asset } from "@shared/types/domain";
import { assetSources, outboundLabels, type AssetSource, type OutboundChange, type OutboundKind, type OutboundPolicy } from "@shared/types/outbound-rights";
import { getDesktopClient } from "../../lib/desktop-client";
import { ModalShell } from "../../components/ui/OverlayShell";

type Props = { projectId: string; assets: Asset[]; selectedId?: string };

export function OutboundPermissions(props: Props) {
  const [open, setOpen] = useState(false);
  return <>
    <button className="btn-secondary px-2" type="button" onClick={() => setOpen(true)} aria-label="外发范围" title="管理作品外发范围和素材来源">
      <ShieldCheck className="h-4 w-4" /><span className="hidden lg:inline">外发范围</span>
    </button>
    {open && <RightsDialog {...props} close={() => setOpen(false)} />}
  </>;
}

function RightsDialog({ projectId, assets, selectedId, close }: Props & { close: () => void }) {
  const [policy, setPolicy] = useState<OutboundPolicy | null>(null);
  const [kinds, setKinds] = useState<OutboundKind[]>([]);
  const [assetId, setAssetId] = useState(selectedId || assets[0]?.id || "");
  const [message, setMessage] = useState("读取中…");
  const [saving, setSaving] = useState(false);
  const asset = assets.find(item => item.id === assetId);
  useEffect(() => {
    let active = true;
    void getDesktopClient().readOutboundPolicy(projectId).then(result => {
      if (!active) return;
      setPolicy(result);
      setKinds(result.kinds);
      setMessage("");
    }).catch(() => { if (active) setMessage("无法读取作品权限，请重开作品。"); });
    return () => { active = false; };
  }, [projectId]);
  async function save(change: OutboundChange["change"]) {
    if (saving || !policy) return;
    setSaving(true);
    try {
      const next = await getDesktopClient().saveOutboundPolicy({ projectId, expectedRevision: policy.revision, change });
      setPolicy(next);
      if ("kinds" in change) setKinds(next.kinds);
      setMessage("已保存。受影响的待发请求需重新确认，已送达的内容无法收回。");
    } catch {
      setMessage("权限未保存。请重开面板，检查作品或素材是否已变化。");
    } finally { setSaving(false); }
  }
  const changed = !!policy && (policy.kinds.length !== kinds.length || kinds.some(k => !policy.kinds.includes(k)));
  return <ModalShell open onClose={close} disableClose={saving} ariaLabel="作品外发范围" className="p-5 text-sm flex flex-col gap-4">
    <h2 className="font-semibold">作品外发范围</h2>
    {policy && <>
      <p>选择可以交给在线模型处理的输入。勾选后仍需按任务确认。此处不控制手动拷贝文件或独立网页操作。</p>
      <fieldset disabled={saving} className="flex flex-wrap gap-3">
        {(Object.keys(outboundLabels) as OutboundKind[]).map(kind =>
          <label key={kind} className="flex gap-1"><input type="checkbox" checked={kinds.includes(kind)}
            onChange={e => setKinds(e.target.checked ? [...kinds, kind] : kinds.filter(item => item !== kind))} />
            {outboundLabels[kind]}</label>)}
      </fieldset>
      <div className="flex flex-wrap gap-2">
        <button type="button" disabled={saving} className="btn-secondary" onClick={() => setKinds(["text"])}>仅文字</button>
        <button type="button" disabled={saving} className="btn-secondary" onClick={() => setKinds([])}>禁止外发</button>
        <button type="button" disabled={saving || !changed} className="btn-primary" onClick={() => void save({ kinds })}>保存作品范围</button>
      </div>
      {assets.length > 0 && <>
        <label className="flex flex-col gap-1">单份素材的来源与限制
          <select className="input" disabled={saving || changed} value={assetId} onChange={e => setAssetId(e.target.value)}>
            {assets.map(a => <option key={a.id} value={a.id}>{a.name} · {a.id.slice(-6)}</option>)}
          </select>
        </label>
        {asset && <AssetRule key={asset.id + ":" + asset.updatedAt + ":" + policy.revision}
          policy={policy} disabled={saving || changed} asset={asset} save={change => void save(change)} />}
      </>}
    </>}
    <div className="flex items-center gap-2 justify-between">
      <p className="text-xs" role="status">{changed ? "作品范围有未保存的修改。" : message}</p>
      <button type="button" className="btn-secondary shrink-0" disabled={saving} onClick={close}>关闭</button>
    </div>
  </ModalShell>;
}

function AssetRule({ asset, policy, save, disabled }: {
  asset: Asset; policy: OutboundPolicy; disabled: boolean; save: (change: OutboundChange["change"]) => void;
}) {
  const rule = policy.rules.find(row => row.id === asset.id);
  const [source, setSource] = useState<AssetSource>(rule?.source ?? "未声明");
  const [localOnly, setLocalOnly] = useState(rule?.localOnly ?? false);
  return <fieldset disabled={disabled} className="flex gap-3 items-center flex-wrap">
    <select aria-label="素材来源" className="input" value={source} onChange={e => setSource(e.target.value as AssetSource)}>
      {assetSources.map(item => <option key={item}>{item}</option>)}
    </select>
    <label className="flex gap-1"><input type="checkbox" checked={localOnly} onChange={e => setLocalOnly(e.target.checked)} />仅限本机</label>
    <button type="button" className="btn-secondary"
      disabled={localOnly === (rule?.localOnly ?? false) && source === (rule?.source ?? "未声明")}
      onClick={() => save({ asset: { id: asset.id, updatedAt: asset.updatedAt, source, localOnly } })}>保存素材限制</button>
  </fieldset>;
}
