type BuildStamp = {
  version: string;
  commit: string;
  platform: string;
  arch: string;
  channel: string;
};

declare global {
  const __AIVORA_RELEASE__: BuildStamp;
}

const validVersion = (value: unknown): value is string =>
  typeof value === "string" && /^\d{1,4}\.\d{1,4}\.\d{1,4}(?:-(?:rc|alpha|beta)\.\d{1,4})?$/.test(value);

export function aboutBuild(appVersion?: string, stamp: BuildStamp | undefined =
  typeof __AIVORA_RELEASE__ === "undefined" ? undefined : __AIVORA_RELEASE__) {
  const version = stamp && validVersion(stamp.version) ? stamp.version : validVersion(appVersion) ? appVersion : "";
  const commit = stamp && /^[a-f\d]{40}$/i.test(stamp.commit) ? stamp.commit : "";
  const mismatch = Boolean(appVersion && appVersion !== version);
  const candidate = stamp?.channel === "internal-rc" && validVersion(stamp.version) && commit && !mismatch;
  const platform = stamp?.platform === "win32" ? "Windows" : stamp?.platform === "linux" ? "Linux"
    : stamp?.platform === "darwin" ? "macOS" : "";
  const arch = stamp?.arch === "x64" || stamp?.arch === "arm64" ? stamp.arch : "";
  return {
    version, commit, target: [platform, arch].filter(Boolean).join(" "),
    channel: mismatch ? "版本不一致 · 非冻结" : candidate ? "内测候选版" : "开发版 · 非冻结",
  };
}

export const stages = [
  { label: "启动与作品库", actions: ["启动应用", "创建作品", "打开作品", "导入备份", "导出备份", "找回作品"] },
  { label: "模型中心", actions: ["打开模型中心", "保存连接", "刷新模型目录", "指定用途", "查看预算"] },
  { label: "剧本", actions: ["编辑剧本", "切换分集", "预览拆镜", "采用拆镜", "查看导演提案"] },
  { label: "角色场景", actions: ["打开素材库", "导入素材", "编辑角色", "编辑场景", "查看预演"] },
  { label: "分镜", actions: ["选择镜头", "预览动作", "准备生成", "导入回片", "对比候选", "采用候选"] },
  { label: "后台任务", actions: ["查看任务", "停止等待", "查单找回", "查看费用"] },
  { label: "剪辑", actions: ["定位时间轴", "播放预览", "调整裁点", "编辑字幕", "调整声音", "导出试片"] },
  { label: "交付", actions: ["查看预检", "确认审片", "导出成片", "导出剪辑包", "导出字幕"] },
];
export const failureKinds = [
  "界面异常或闪退", "操作无响应", "无法保存或重开", "无法连接", "任务状态异常", "费用显示异常",
  "画面或声音异常", "字幕异常", "内容与预期不符", "导入或导出失败", "其他问题",
];

export const maxSteps = 6;

export function stepsFor(stage: string) {
  const selected = stages.find((s) => s.label === stage);
  if (!selected) return [];
  return [...selected.actions, "修改选项", "确认操作", "取消操作", "等待完成", "切换页面再返回", "退出并重开"];
}

export type ReportDraft = { stage: string; category: string; steps: string[] };

export function completeReport({ stage, category, steps }: ReportDraft) {
  const options = stepsFor(stage);
  return failureKinds.includes(category) && steps.length > 0 && steps.length <= maxSteps &&
    Array.from(steps).every((step) => options.includes(step));
}

// Rebuild the five allowed fields. Never serialize state, exceptions or request objects.
export function previewReport(version: string, { stage, category, steps }: ReportDraft) {
  const selected = Array.from(steps);
  if (!completeReport({ stage, category, steps: selected })) return "";
  const nonce = crypto.getRandomValues(new Uint32Array(1))[0]!;
  return JSON.stringify({
    版本: validVersion(version) ? version : "未标记",
    阶段: stage,
    匿名任务代号: `R-${nonce.toString(16).toUpperCase().padStart(8, "0")}`,
    错误类别: category,
    复现步骤: selected,
  }, null, 2);
}
