import type { AuxiliaryActionPreview } from "@shared/types/auxiliary-approval";

export function AuxiliaryApprovalCard({
  preview,
  onConfirm,
  onCancel,
  disabled,
}: {
  preview: AuxiliaryActionPreview;
  onConfirm: () => void;
  onCancel: () => void;
  disabled?: boolean;
}) {
  return (
    <div
      className="rounded-lg border border-[var(--accent-primary-border)] bg-[var(--bg-surface)] p-2.5 text-[11px] space-y-2 text-[var(--text-secondary)]"
      data-testid="auxiliary-approval"
    >
      <p className="text-[var(--text-primary)]">
        将发送至 {preview.provider} · {preview.modelId} · {preview.endpoint}。目录配置不代表服务能力已验证。
      </p>
      <p>{preview.media}</p>
      <p>
        {preview.billingSource === "membership" ? "会员额度 · " : `预占估算 $${(preview.quotedCents / 100).toFixed(2)}。`}{preview.costNote}
      </p>
      <details open>
        <summary className="cursor-pointer font-medium text-[var(--text-primary)]">
          本次发送的完整文字
        </summary>
        <pre className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap break-all rounded bg-[var(--bg-inset)] p-2 text-[10px]">
          {preview.content}
        </pre>
      </details>
      <div className="flex items-center justify-end gap-2">
        <button type="button" className="btn-secondary !py-1 !px-2.5" onClick={onCancel}>
          取消
        </button>
        <button
          type="button"
          className="btn-primary !py-1 !px-2.5"
          disabled={disabled}
          onClick={onConfirm}
        >
          确认发送
        </button>
      </div>
    </div>
  );
}
