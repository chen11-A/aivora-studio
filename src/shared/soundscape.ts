import type {
  ActionSfxKind,
  AmbiencePreset,
  OverlayPreset,
  ShotOverlayCard,
} from "./types/domain";

export const AMBIENCE_PRESETS: ReadonlyArray<{
  id: AmbiencePreset;
  label: string;
  shortLabel: string;
  hint: string;
}> = [
  { id: "none", label: "无环境底噪", shortLabel: "关闭", hint: "仅保留对白、配乐与音效" },
  { id: "rain_night", label: "雨夜细雨", shortLabel: "雨夜", hint: "绵密雨幕 + 远空湿润空气感" },
  { id: "night_wind", label: "夜风呼啸", shortLabel: "夜风", hint: "荒郊/天台/古刹低缓风声" },
  { id: "ancient_street", label: "古街夜虫", shortLabel: "古街", hint: "静谧街巷底噪 + 夜间虫鸣" },
  { id: "indoor_room", label: "室内暖房", shortLabel: "室内", hint: "极轻房间空气底噪，消除纯静音断层" },
  { id: "tension_drone", label: "悬疑暗涌", shortLabel: "暗涌", hint: "55Hz 低频压迫感长音，适合反转对峙" },
];

export const ACTION_SFX_OPTIONS: ReadonlyArray<{
  id: ActionSfxKind;
  label: string;
  shortLabel: string;
  durationSec: number;
}> = [
  { id: "door", label: "推门 / 关门", shortLabel: "推门", durationSec: 0.65 },
  { id: "thunder", label: "远雷轰鸣", shortLabel: "雷鸣", durationSec: 1.45 },
  { id: "sword", label: "拔剑清鸣", shortLabel: "拔剑", durationSec: 0.85 },
  { id: "footstep", label: "急促脚步", shortLabel: "脚步", durationSec: 0.9 },
  { id: "heartbeat", label: "紧张心跳", shortLabel: "心跳", durationSec: 1.1 },
  { id: "impact", label: "重击 / 拍桌", shortLabel: "重击", durationSec: 0.6 },
];

export const OVERLAY_PRESETS: ReadonlyArray<{
  id: OverlayPreset;
  label: string;
  badge: string;
  defaultAccent: string;
  defaultTitle: string;
  defaultSubtitle: string;
  hint: string;
}> = [
  {
    id: "system_panel",
    label: "系统觉醒弹窗",
    badge: "SYSTEM // 系统提示",
    defaultAccent: "#38bdf8",
    defaultTitle: "【系统提示】任务已触发",
    defaultSubtitle: "好感度 +99 · 隐藏线索已解锁",
    hint: "漫剧爽文系统面板，右上/中上赛博描边悬浮",
  },
  {
    id: "character_card",
    label: "角色出场名牌",
    badge: "CHARACTER",
    defaultAccent: "#f59e0b",
    defaultTitle: "林晚",
    defaultSubtitle: "晚照书店掌柜 · 神秘插画师",
    hint: "人物首次亮相左下角竖条高辨识名牌",
  },
  {
    id: "chapter_title",
    label: "集数 / 场次片头卡",
    badge: "EPISODE TITLE",
    defaultAccent: "#fbbf24",
    defaultTitle: "第 1 集 · 雨夜重逢",
    defaultSubtitle: "三年前的那本书，终于等来了主人",
    hint: "开场居中电影级半透明横幅片头",
  },
  {
    id: "cliffhanger_outro",
    label: "反转定格 / 下集预告",
    badge: "NEXT EPISODE",
    defaultAccent: "#ef4444",
    defaultTitle: "未完待续 · 真相揭晓",
    defaultSubtitle: "下集预告：门后站着的人究竟是谁？",
    hint: "集尾高燃红金悬念卡，提升追更留存",
  },
];

export function buildDefaultOverlayCard(
  preset: OverlayPreset,
  overrides?: Partial<Pick<ShotOverlayCard, "title" | "subtitle" | "durationSec">>,
): ShotOverlayCard {
  const meta = OVERLAY_PRESETS.find((p) => p.id === preset) ?? OVERLAY_PRESETS[0]!;
  return {
    preset,
    title: overrides?.title?.trim() || meta.defaultTitle,
    subtitle: overrides?.subtitle !== undefined ? overrides.subtitle : meta.defaultSubtitle,
    accentColor: meta.defaultAccent,
    startSec: 0.2,
    durationSec: overrides?.durationSec ?? 2.4,
  };
}
