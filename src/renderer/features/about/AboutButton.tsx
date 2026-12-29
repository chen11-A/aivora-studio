import { useState } from "react";
import { createPortal } from "react-dom";
import { Copy, Info, ShieldCheck, X } from "lucide-react";
import { ModalShell } from "../../components/ui/OverlayShell";
import {
  aboutBuild, completeReport, failureKinds, maxSteps, previewReport, stages, stepsFor, type ReportDraft,
} from "./issue-report";

const fieldClass = "block w-full min-w-0 rounded-md border border-[var(--border-strong)] bg-[var(--bg-inset)] px-2 py-1.5 text-[13px] text-[var(--text-primary)]";

export function AboutButton({ appVersion, crash = false }: { appVersion?: string; crash?: boolean }) {
  const [open, setOpen] = useState(false);
  const build = aboutBuild(appVersion);
  const label = crash ? "匿名问题报告" : "关于与反馈";
  return <>
    <button type="button" aria-haspopup="dialog" aria-label={label}
      data-testid={crash ? "error-boundary-copy" : "open-about"}
      className={crash ? "btn-secondary" : "aivora-pressable inline-flex items-center gap-1 px-1.5 py-0.5 rounded hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer"}
      onClick={() => setOpen(true)}>
      <Info className="w-3.5 h-3.5" />{label}
      {!crash && build.version && <span className="hidden md:inline tabular-nums">v{build.version}</span>}
    </button>
    {open && createPortal(
      <AboutDialog build={build} crash={crash} close={() => setOpen(false)} />,
      document.body,
    )}
  </>;
}

function AboutDialog({ build, crash, close }: {
  build: ReturnType<typeof aboutBuild>; crash: boolean; close: () => void;
}) {
  const [draft, setDraft] = useState<ReportDraft>({
    stage: "", category: crash ? "界面异常或闪退" : "", steps: [""],
  });
  const [preview, setPreview] = useState("");
  const [message, setMessage] = useState("");
  const [copying, setCopying] = useState(false);
  const stepChoices = stepsFor(draft.stage);

  async function copy() {
    if (copying || !preview) return;
    setCopying(true);
    try {
      await navigator.clipboard.writeText(preview);
      setMessage("已复制预览全文。是否分享由你决定。");
    } catch {
      setMessage("无法写入剪贴板。可以选中预览全文手动复制。");
    } finally {
      setCopying(false);
    }
  }

  return <ModalShell open ariaLabel="关于 AIVORA Studio 与匿名问题报告" onClose={close}
    testId="about-dialog" maxWidthClass="max-w-[560px]"
    className="max-h-[90vh] flex flex-col text-[13px] text-[var(--text-primary)]">
    <header className="flex shrink-0 items-center justify-between gap-3 border-b border-[var(--border-subtle)] px-5 py-3">
      <h2 className="text-[15px] font-semibold">{preview ? "匿名报告预览" : "关于 AIVORA Studio"}</h2>
      <button type="button" aria-label="关闭关于与反馈" className="btn-secondary px-2" onClick={close}>
        <X className="w-4 h-4" />
      </button>
    </header>
    <div key={preview ? "preview" : "draft"} className="panel-scroll px-5 py-4 space-y-3">
      {preview ? <>
        <p>仅复制下方五项。匿名代号为本次预览随机生成，与实际任务和账号无关。</p>
        <pre data-testid="issue-preview" tabIndex={0}
          className="whitespace-pre-wrap break-words rounded-lg px-3 py-2 font-mono text-[12px] leading-relaxed bg-[var(--bg-inset)] select-text">{preview}</pre>
        <p className="text-[12px] text-[var(--text-secondary)]">应用不会上传报告。若设备开启剪贴板同步，系统可能会同步已复制的内容。</p>
      </> : <>
        <div className="rounded-lg bg-[var(--bg-inset)] p-3 space-y-1 text-[12px]">
          <div className="flex items-baseline gap-x-3 gap-y-1 flex-wrap">
            <strong data-testid="about-version" className="text-[15px] tabular-nums select-text">{build.version ? `v${build.version}` : "版本未标记"}</strong>
            <span className="text-[var(--accent-primary-text)]">{build.channel}</span>
            <span className="text-[var(--text-secondary)]">{build.target}</span>
          </div>
          <p className="text-[var(--text-secondary)]">源码提交 <code data-testid="about-commit" className="break-all select-text">{build.commit || "未记录"}</code></p>
        </div>
        <div>
          <h3 className="font-semibold flex items-center gap-1"><ShieldCheck className="w-4 h-4" />匿名问题报告</h3>
          <p className="mt-1 text-[12px] leading-relaxed text-[var(--text-secondary)]">
            只使用版本号和你选择的内容，在本机生成可预览的报告。不收集作品、账号、密钥、路径、日志、服务响应或媒体。
          </p>
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <label className="space-y-1"><span>发生阶段</span>
            <select data-testid="issue-stage" className={fieldClass} value={draft.stage}
              onChange={e => setDraft({ ...draft, stage: e.target.value, steps: [""] })}>
              <option value="">选择阶段</option>
              {stages.map(s => <option key={s.label} value={s.label}>{s.label}</option>)}
            </select>
          </label>
          <label className="space-y-1"><span>错误类别</span>
            <select data-testid="issue-category" className={fieldClass} value={draft.category}
              onChange={e => setDraft({ ...draft, category: e.target.value })}>
              <option value="">选择最接近的问题</option>
              {failureKinds.map(kind => <option key={kind} value={kind}>{kind}</option>)}
            </select>
          </label>
        </div>
        <fieldset className="space-y-2">
          <legend>复现步骤 <span className="text-[12px] text-[var(--text-muted)]">按操作顺序选择，最多 {maxSteps} 步</span></legend>
          {draft.steps.map((step, i) => <div className="flex items-center gap-2" key={i}>
            <span className="tabular-nums">{i + 1}</span>
            <select aria-label={`第 ${i + 1} 步`} className={fieldClass} disabled={!draft.stage}
              data-testid={`issue-step-${i}`} value={step}
              onChange={e => setDraft({ ...draft, steps: draft.steps.map((v, n) => n === i ? e.target.value : v) })}>
              <option value="">{draft.stage ? "选择操作" : "请先选择发生阶段"}</option>
              {stepChoices.map(action => <option key={action} value={action}>{action}</option>)}
            </select>
            {draft.steps.length > 1 && <button type="button" className="btn-secondary shrink-0"
              aria-label={`移除第 ${i + 1} 步`}
              onClick={() => setDraft({ ...draft, steps: draft.steps.filter((_, n) => i !== n) })}>移除</button>}
          </div>)}
          <button type="button" data-testid="issue-add" className="btn-secondary"
            disabled={draft.steps.length >= maxSteps || draft.steps.includes("")}
            onClick={() => setDraft({ ...draft, steps: [...draft.steps, ""] })}>添加一步</button>
        </fieldset>
        <details className="text-[12px] text-[var(--text-secondary)]">
          <summary tabIndex={0} className="cursor-pointer">在本机查看任务和协作日志</summary>
          <p className="mt-1">打开作品，在右上角“任务”查看生成记录和失败提示。协作记录请到“MCP”查看实时调用审计日志。请勿分享原始日志。</p>
        </details>
      </>}
    </div>
    {message && <p role="status" className="px-5 pb-2">{message}</p>}
    <footer className="flex shrink-0 flex-wrap items-center justify-end gap-2 px-5 py-3 border-t border-[var(--border-subtle)]">
      <button type="button" className="btn-secondary" data-testid="issue-cancel" onClick={close}>关闭</button>
      {preview ? <>
        <button type="button" className="btn-secondary" data-testid="issue-edit" disabled={copying}
          onClick={() => { setPreview(""); setMessage(""); }}>返回修改</button>
        <button type="button" className="btn-primary" data-testid="issue-copy" disabled={copying}
          onClick={() => void copy()}><Copy className="w-3.5 h-3.5" />确认复制到剪贴板</button>
      </> : <button type="button" className="btn-primary" data-testid="issue-preview-button"
        disabled={!completeReport(draft)} onClick={() => {
          try { setPreview(previewReport(build.version, draft)); setMessage(""); }
          catch { setMessage("无法生成匿名代号，请重新打开后再试。"); }
        }}>预览匿名报告</button>}
    </footer>
  </ModalShell>;
}
