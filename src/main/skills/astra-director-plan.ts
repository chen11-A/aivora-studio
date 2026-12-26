import { parseAstraLocalTools } from "../../shared/types/astra-local-tools";
export const localPlanPrompt = `你是本地素材试排助手。只读文字，不声称看过画面。仅返回严格 JSON，形如
{"answer":"说明建议、限制和预期差异","proposal":null,"localTools":[]}
localTools 最多8项，独立操作，不累计执行。可选 {"kind":"preview_cut","trimInSec":0,"trimOutSec":2}（0至60秒、至少半秒且在素材范围内）、
{"kind":"adjust_speed","playbackRate":0.75}（0.5至2倍，最多两位小数）、{"kind":"add_subtitle","subtitle":"字幕内容"}（最多400字）、
{"kind":"render_preview","scope":"shot"}。缺依据时留空，严禁命令、脚本、网址、文件路径或声称已执行。`;
export function directorTools(raw: string) {
  const tools = parseAstraLocalTools(raw);
  return tools.every(tool => ["preview_cut", "adjust_speed", "add_subtitle", "render_preview"].includes(tool.kind)) ? tools : [];
}
export function localPlanMessage(raw: string) {
  return directorTools(raw).length
    ? "已收到本地工具建议，请到本镜 Astra 本地工具逐项试排。"
    : "未得到有效的本地工具建议，已保留文字回答。";
}
