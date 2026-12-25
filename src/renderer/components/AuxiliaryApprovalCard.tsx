import type { AuxiliaryActionPreview } from "@shared/types/auxiliary-approval";

export function AuxiliaryApprovalCard({ preview, onConfirm, onCancel, disabled }: { preview: AuxiliaryActionPreview; onConfirm: () => void; onCancel: () => void; disabled?: boolean }) {
  return <div className="rounded-lg border border-[var(--accent-primary-border)] p-2 text-xs space-y-2" data-testid="auxiliary-approval">
    <p>将发送至 {preview.provider} · {preview.modelId} · {preview.endpoint}。目录配置不代表服务能力已验证。</p>
    <p>{preview.media}</p>
    <p>预占估算 ${ (preview.quotedCents / 100).toFixed(2) }。{preview.costNote}</p>
    <details open><summary>本次发送的完整文字</summary><pre className="max-h-48 overflow-auto whitespace-pre-wrap break-all">{preview.content}</pre></details>
    <div className="flex gap-2"><button type="button" className="btn-secondary" onClick={onCancel}>取消</button><button type="button" className="btn-primary" disabled={disabled} onClick={onConfirm}>确认发送</button></div>
  </div>;
}
