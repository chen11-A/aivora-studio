export function buildVisionPrompt(params: {
  shotTitle: string;
  visualPrompt: string;
  dialogue: string;
  speaker: string;
  isVideo: boolean;
  trimRangeLabel?: string;
  localIssues?: string[];
}): string {
  const modeHint = params.isVideo
    ? `这是一张按时间顺序抽取并烧录时间码的裁后视频九宫格缩略图（Contact Sheet${params.trimRangeLabel ? `，区间 ${params.trimRangeLabel}` : ""}）。`
    : "这是本镜头的首帧/关键帧静态画面。";
  return [
    `你是专业的 AI 短剧视觉质检师。${modeHint}`,
    `镜头标题：${params.shotTitle}`,
    `预期画面：${params.visualPrompt || "（未填）"}`,
    `台词：${params.dialogue || "（无对白）"} / 说话人：${params.speaker || "（无）"}`,
    params.localIssues && params.localIssues.length > 0
      ? `本地感知哈希初筛警报：${params.localIssues.join("；")}`
      : "",
    "请严格依据你实际看到的画面检查以下问题（禁止凭空编造）：",
    "1. 人脸/五官畸变或跨帧变脸；2. 手指/肢体多指残缺或兵器穿模；",
    "3. 服装/伤痕/道具穿帮或消失；4. 人物左右站位跳轴或眼神死盯镜头；",
    "5. 画面字幕/文字乱码污染；6. 若有明确台词或无台词，嘴部开合状态是否合理。",
    '请仅返回严格 JSON：{"score": 0到100整数, "issues": ["发现的问题1"], "summary": "一句话结论与重拍建议"}',
  ]
    .filter(Boolean)
    .join("\n");
}
