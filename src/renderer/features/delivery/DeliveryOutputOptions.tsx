import { useEffect, useState } from "react";
import type { ProjectExportOptionsRecord } from "@shared/types/project-export-options";
import { getDesktopClient } from "../../lib/desktop-client";

export function DeliveryOutputOptions({ projectId }: { projectId: string }) {
  const [record, setRecord] = useState<ProjectExportOptionsRecord | null>(null);
  const [error, setError] = useState(false);
  useEffect(() => {
    let cancelled = false;
    setRecord(null); setError(false);
    void getDesktopClient().readProjectExportOptions(projectId).then((value) => {
      if (!cancelled) setRecord(value);
    }).catch(() => { if (!cancelled) setError(true); });
    return () => { cancelled = true; };
  }, [projectId]);
  return <div className="rounded-xl bg-[var(--bg-inset)] border border-[var(--border-subtle)] p-2.5" data-testid="delivery-output-options">
    <div className="font-medium text-[var(--text-primary)]">项目输出方案</div>
    {record ? <div className="text-[11px] text-[var(--text-muted)]">AI 标识：{record.options.aigcLabeling ? "开启" : "关闭"} · 环境底噪：{record.options.autoRoomTone ? "开启" : "关闭"} · 编码：{record.options.encoderPreference === "auto" ? "自动" : "CPU"}。在单集导出设置中修改；批量启动时读取当前方案，方案变化后续跑会重新渲染。</div> : <div>{error ? "无法读取项目输出方案" : "正在读取输出方案…"}</div>}
  </div>;
}
