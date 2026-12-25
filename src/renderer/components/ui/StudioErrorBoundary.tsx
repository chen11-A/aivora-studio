import { Component, type ErrorInfo, type ReactNode } from "react";
import { AlertTriangle, Check, Copy, Home, RotateCcw } from "lucide-react";
import { useStudioStore } from "../../store/useStudioStore";

type State = {
  error: Error | null;
  copied: boolean;
  recoveryError: string | null;
};

/**
 * Top-level desktop safety boundary: prevents an unexpected renderer exception from
 * white-screening the Electron window and provides 1-click recovery while local SQLite
 * project data remains untouched.
 */
export class StudioErrorBoundary extends Component<{ children: ReactNode }, State> {
  override state: State = { error: null, copied: false, recoveryError: null };

  static getDerivedStateFromError(error: Error): Partial<State> {
    return { error, copied: false };
  }

  override componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("[StudioErrorBoundary]", error, info.componentStack);
  }

  private handleRetry = () => {
    this.setState({ error: null, copied: false });
  };

  private handleReturnHome = async () => {
    try {
      if (!(await useStudioStore.getState().returnHome())) {
        this.setState({ recoveryError: useStudioStore.getState().saveError ?? "仍有未保存的修改，请重试当前界面并恢复草稿。" });
        return;
      }
      this.setState({ error: null, copied: false, recoveryError: null });
    } catch (err) {
      this.setState({ recoveryError: err instanceof Error ? err.message : "无法返回作品库" });
    }
  };

  private handleCopyError = () => {
    const err = this.state.error;
    if (!err) return;
    const text = [err.name, err.message, err.stack].filter(Boolean).join("\n");
    void navigator.clipboard?.writeText(text).then(
      () => this.setState({ copied: true }),
      () => undefined,
    );
  };

  override render() {
    if (!this.state.error) return this.props.children;
    const { error, copied } = this.state;
    return (
      <div
        data-testid="studio-error-boundary"
        className="w-screen h-screen bg-[var(--bg-canvas)] text-[var(--text-primary)] flex items-center justify-center p-6"
      >
        <div className="w-full max-w-[460px] rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-strong)] p-6 shadow-2xl flex flex-col gap-4">
          <div className="flex items-start gap-3">
            <div className="w-9 h-9 rounded-xl bg-[var(--accent-danger-soft)] border border-[var(--accent-danger-border)] text-[var(--accent-danger-text)] flex items-center justify-center shrink-0">
              <AlertTriangle className="w-5 h-5" />
            </div>
            <div className="min-w-0">
              <h1 className="text-[15px] font-semibold text-[var(--text-primary)]">
                界面遇到意外异常
              </h1>
              <p className="text-[12px] text-[var(--text-secondary)] mt-1 leading-relaxed">
                请重试当前页面。未完成保存的修改可能仍在内存中；返回作品库前会先检查保存状态。
              </p>
            </div>
          </div>

          {this.state.recoveryError && <p role="alert">{this.state.recoveryError}</p>}

          <div className="rounded-xl bg-[var(--bg-inset)] border border-[var(--border-subtle)] px-3 py-2.5 text-[11px] text-[var(--text-muted)] break-words max-h-28 overflow-y-auto">
            {error.message || "未知渲染异常"}
          </div>

          <div className="flex flex-wrap items-center gap-2 pt-1">
            <button
              type="button"
              data-testid="error-boundary-retry"
              onClick={this.handleRetry}
              className="btn-primary flex-1"
            >
              <RotateCcw className="w-3.5 h-3.5" />
              <span>重试当前界面</span>
            </button>
            <button
              type="button"
              data-testid="error-boundary-home"
              onClick={this.handleReturnHome}
              className="btn-secondary"
            >
              <Home className="w-3.5 h-3.5" />
              <span>返回作品库</span>
            </button>
            <button
              type="button"
              data-testid="error-boundary-copy"
              onClick={this.handleCopyError}
              className="btn-secondary px-2.5"
              title="复制错误详情用于反馈排查"
            >
              {copied ? <Check className="w-3.5 h-3.5 text-[var(--accent-success-text)]" /> : <Copy className="w-3.5 h-3.5" />}
              <span>{copied ? "已复制" : "复制详情"}</span>
            </button>
          </div>
        </div>
      </div>
    );
  }
}
