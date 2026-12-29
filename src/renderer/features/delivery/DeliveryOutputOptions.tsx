import { useEffect, useState } from "react";
import type { ProjectExportOptionsRecord } from "@shared/types/project-export-options";
import { getDesktopClient } from "../../lib/desktop-client";

export function DeliveryOutputOptions({ projectId }: { projectId: string }) {
  const [record, setRecord] = useState<ProjectExportOptionsRecord | null>(null);
  const [error, setError] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setRecord(null);
    setError(false);
    void getDesktopClient()
      .getProjectExportOptions({ projectId })
      .then((value) => {
        if (!cancelled) setRecord(value);
      })
      .catch(() => {
        if (!cancelled) setError(true);
      });
    return () => {
      cancelled = true;
    };
  }, [projectId]);

  return (
    <div
      className="rounded-xl bg-[var(--bg-inset)] border border-[var(--border-subtle)] p-2.5 flex flex-col gap-1"
      data-testid="delivery-output-options"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="font-medium text-[var(--text-primary)]">将使用的项目输出方案</span>
        {record && (
          <span
            data-testid="delivery-output-options-version"
            className="text-[10px] px-1.5 py-0.5 rounded bg-[var(--bg-surface)] border border-[var(--border-subtle)] text-[var(--text-secondary)] tabular-nums"
          >
            v{record.revision}
            {record.contentSha256 ? ` · ${record.contentSha256.slice(0, 8)}` : ""}
          </span>
        )}
      </div>
      {record ? (
        <div className="text-[11px] text-[var(--text-muted)]">
          AI 标识：
          {record.options.aigcLabeling
            ? `开启（${record.options.aigcLabelText || "AI生成"}）`
            : "关闭"}
          {" · "}环境底噪：{record.options.autoRoomTone ? "开启" : "关闭"}
          {" · "}编码：{record.options.encoderPreference === "auto" ? "自动" : "CPU"}。
          批量各集将继承此方案；在单集导出设置中修改后，续跑将重新渲染且运行中变更会停止后续分集。
        </div>
      ) : (
        <div className="text-[11px] text-[var(--text-muted)]">
          {error ? "无法读取项目输出方案" : "正在读取输出方案…"}
        </div>
      )}
    </div>
  );
}
