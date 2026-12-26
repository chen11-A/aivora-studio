import { computePerformanceSheetDependencyDigest } from "../../shared/performance-sheet";
import { resolveVisualFocus } from "../../shared/shot-focus";
import type { ProjectWorkspace, Shot } from "../../shared/types/domain";
import {
  MOTION_AMPLITUDE_LABELS,
  PERFORMANCE_PROFILE_META,
  recommendPerformanceProfile,
  ShotPerformanceSheetSchema,
  type MotionAmplitude,
  type PerformanceProfile,
  type ShotPerformanceBeat,
  type ShotPerformanceSheet,
} from "../../shared/types/performance-sheet";

export const PERFORMANCE_SHEET_SYSTEM_PROMPT = `你是 AIVORA Studio 的单镜表演导演：根据单个镜头的剧本、画面描述、时长、景别、在场角色与场景光影，输出一份「可拍、可看见物理变化」的单镜表演单，只返回严格 JSON，不输出多余解释。

核心原则（针对 AI 视频模型特性）：
1. 图定空间，文定时间：首帧/尾帧/参考图负责「长什么样、在画框百分之几、背景长什么样」；表演单只写「怎么动、谁先动、停多久、谁后动、最后停在哪」。严禁写 15%/24% 这类像素坐标或 0.04 秒帧级时间戳。
2. 粗拍不细帧：单镜严格控制在 2–4 拍（每拍约 1.0–2.5 秒）；4 秒镜头也可以只演 1 个静止留白加 1 次清晰转折，绝不硬凑拍数，严禁套用无关的眨眼/转头模板。
3. 物理因果先后（Lead-Lag）与次级惯性：明确写清启动顺序——只有画面明确可见时才可考虑眼神、呼吸、头部或发丝；应依输入选取可见主体和道具，明确触发、接触及余势。以上均为条件示例，禁止作为固定动作模板。被声音、外力或物体触发时先拍触发，再拍受影响对象的反应，不要把它排成角色自己先动。
4. 显式安排静止留白（Hold）：防止 AI 前 1 秒演完所有动作后僵住，在起幅、触发反应或收势时明确给出 0.4–1.5 秒的稳定停顿。
5. 防漂移守恒：只写正向可守恒关系（机位固定、背景不随主体平移、对焦保持在已明确的主体上、人物确实入画且无台词时才约束闭口、主光方向与色温连续），少用空泛形容词（「自然、电影感、有张力」）。
6. 严格忠实于给定输入：绝不擅改或编造台词；绝不补充新人物；绝不把画外音角色写进画面内可见动作；绝不虚构未给定的外貌细节（如未提及的痣、饰品）。
7. 不改动当前景别、运镜或时长；仅当现有参数明显拍不下或冲突时，在 suggestions 中提出温和建议并写明原因。收镜要能看清结果落在哪个人或物件上，不以光效本身代替结果；如果关键对象在首帧参考里不可辨认，在建议中指出，不假定视频模型会自动补齐。

只返回一个合法 JSON 对象：
{
  "profile": "standard | micro_closeup | action_sequence | hand_object_contact",
  "amplitude": "restrained | moderate | expressive",
  "intent": "本镜表演意图（观众通过可见动作感受到什么心理或事件推进）",
  "openingState": "开拍瞬间的静止/起始状态（人物姿态、朝向、手部与道具位置）",
  "beats": [
    { "order": 1, "timeRange": "0.0-1.5s", "action": "具体可见动作、先后因果与停顿留白" }
  ],
  "keepConstraints": [
    "动作过程中必须守住的空间/光学/口型防漂移关系（每条一句）"
  ],
  "endingState": "本镜最后一瞬间的姿态、视线或道具落点（可直接用于生成首尾帧桥接的目标尾帧）",
  "suggestions": {
    "scale": "可选，仅确需调整时填写：远景/全景/中景/近景/特写",
    "cameraMove": "可选，仅确需调整时填写：固定/缓推/缓拉/横摇/跟拍/微摇",
    "durationSec": 5,
    "note": "可选，说明为何建议调整"
  }
}`;

export function buildProfileDirective(profile: PerformanceProfile, shot: Shot): string {
  const meta = PERFORMANCE_PROFILE_META[profile];
  const defaultAmp = MOTION_AMPLITUDE_LABELS[meta.defaultAmplitude];
  if (profile === "hand_object_contact") {
    return [
      `表演档位：${meta.label}（建议幅度：${defaultAmp}）`,
      "档位要求：按 4 阶段手物物理接触法则编排：① 建立物体明确来源且未接触前严格保持原位静止（禁止物体提前移动或悬空）→ ② 指尖/手掌接近并建立真实接触与遮挡、短暂停顿确认受力 → ③ 夹稳/握紧后物体严格随手同步移动（手指不穿模变形）→ ④ 停稳定格并留出阅读/情绪时间。",
    ].join("\n");
  }
  if (resolveVisualFocus(shot.visualPrompt) === "hand") return `表演档位：${meta.label}。只根据镜头描述整理手与道具的接触、遮挡、动作顺序和收镜，不加入画外面部或肩颈表演。`;
  if (resolveVisualFocus(shot.visualPrompt) !== "face" && profile === "micro_closeup") return `表演档位：${meta.label}。仅安排画面明确可见的主体、接触和时序；主体不明确时标待确认，不补写人脸或肢体。`;
  if (profile === "micro_closeup") {
    return [
      `表演档位：${meta.label}（建议幅度：${defaultAmp}）`,
      `档位要求：本镜为 ${shot.scale}/${shot.durationSec}s 情绪微表演。严禁夸张摇头或大动作；先给开场留白，再按「视线/眼睑/呼吸微变 → 头部小角度缓随 → 发丝与肩领稍晚惯性跟随 → 回稳定格」编排 2–4 拍；并在守恒约束中锁定眼睛对焦与自然肤质不抽动。`,
    ].join("\n");
  }
  if (profile === "action_sequence") {
    return [
      `表演档位：${meta.label}（建议幅度：${defaultAmp}）`,
      "档位要求：本镜以明确道具操作或肢体走位为核心。按真实发力顺序拆清「起势 → 接触/落点受力与短暂落稳 → 收手或反作用惯性」，绝不遗漏前序手部或道具阶段，严禁生硬套用眨眼特写模板。",
    ].join("\n");
  }
  return [
    `表演档位：${meta.label}（建议幅度：${defaultAmp}）`,
    "档位要求：用 2–3 个清晰大拍推进本镜核心戏剧变化，保留起落停顿，动作因果连贯不过载。",
  ].join("\n");
}

function fmtSec(n: number): string {
  return Number(n.toFixed(1)).toFixed(1);
}

/**
 * Generates a grounded 4-stage Hand-Object Contact Choreography draft (v3.2 P1-1):
 * Source anchored -> Contact established -> Linked displacement -> Hold & read.
 */
export function buildHandObjectContactOfflineDraft(input: {
  shot: Shot;
  dur: number;
  keepConstraints: string[];
}): {
  profile: PerformanceProfile;
  amplitude: MotionAmplitude;
  intent: string;
  openingState: string;
  beats: ShotPerformanceBeat[];
  keepConstraints: string[];
  endingState: string;
} {
  const { shot, dur } = input;
  const q1 = fmtSec(dur * 0.25);
  const q2 = fmtSec(dur * 0.5);
  const q3 = fmtSec(dur * 0.78);
  const q4 = fmtSec(dur);
  const cue = (shot.visualPrompt.trim() || shot.title).slice(0, 40);
  const keepConstraints = [
    ...input.keepConstraints,
    "手未接触物体前，物体严格保持在原位静止，绝不提前滑动或凭空悬浮",
    "指尖与物体接触面建立清晰遮挡与受力关系，移动期间手指数量与形态稳定不穿模",
  ];
  return {
    profile: "hand_object_contact",
    amplitude: "restrained",
    intent: `围绕「${cue}」清晰呈现手与物体的物理接触因果，避免物体悬空或瞬移`,
    openingState: `物体位于明确物理支撑或来源位置保持静止，手部处于起势准备位（${shot.scale} · ${shot.cameraMove}）`,
    beats: [
      { order: 1, timeRange: `0.0-${q1}s`, action: `起势建立来源：手部向目标靠近，物体仍稳定留在原位不动（核验：物体有明确来源且未提前位移）` },
      { order: 2, timeRange: `${q1}-${q2}s`, action: `建立真实接触：指尖/手掌贴合接触物体表面并短暂停顿受力，建立清晰前后遮挡` },
      { order: 3, timeRange: `${q2}-${q3}s`, action: `手物联动位移：夹稳或握紧后按「${cue}」方向平稳移动，物体严格随手同步运动` },
      { order: 4, timeRange: `${q3}-${q4}s`, action: `收势定格留白：手与物体减速停稳在落点，保留清晰阅读与情绪呼吸时间` },
    ],
    keepConstraints: Array.from(new Set(keepConstraints)),
    endingState: `手与物体在「${cue}」完成落点处平稳定格，接触关系清晰可复核`,
  };
}

/**
 * Generates a grounded, restrained micro-acting close-up offline draft
 * (used ONLY when `profile === "micro_closeup"` and no prop/action sequence dominates).
 */
export function buildMicroCloseupOfflineDraft(input: {
  shot: Shot;
  subject: string;
  dur: number;
  silentShot: boolean;
  forbidHeadTurn: boolean;
  eyesOnly: boolean;
  keepConstraints: string[];
}): {
  profile: PerformanceProfile;
  amplitude: MotionAmplitude;
  intent: string;
  openingState: string;
  beats: ShotPerformanceBeat[];
  keepConstraints: string[];
  endingState: string;
} {
  const { shot, subject, dur, silentShot, forbidHeadTurn, eyesOnly } = input;
  const keepConstraints = [...input.keepConstraints];
  if (!keepConstraints.some((k) => k.includes("对焦"))) {
    keepConstraints.push("对焦稳定锁定眼睛与近侧面部肌理，焦平面不呼吸抽动，曝光与主光方向全程连续");
  }
  const t1 = Math.min(dur * 0.28, 1.8);
  const t2 = Math.min(dur * 0.68, Math.max(t1 + 1.0, dur - 1.4));
  const hold1 = fmtSec(Math.max(0.5, t1 * 0.7));
  const holdEnd = fmtSec(Math.max(0.5, dur - t2));
  const promptCue = (shot.visualPrompt.trim() || shot.title).slice(0, 28);
  const mouthEnd = silentShot ? "双唇自然闭合不说话" : "口唇随台词自然收束";

  const intent = `以极克制微幅表演呈现「${promptCue}」，通过开场留白、眼神先动与细微呼吸节奏传达${subject}的内心波澜`;
  const openingState = `${shot.scale}固定起幅，${subject}面朝原方向静止，目光稳定，肩颈与呼吸平稳，${mouthEnd}`;

  const beats: ShotPerformanceBeat[] = [
    {
      order: 1,
      timeRange: `0.0-${fmtSec(t1)}s`,
      action: `保持约 ${hold1} 秒近乎静止的开场留白，仅保留细微呼吸起伏与自然眼神聚焦，不抢先做大动作`,
    },
    {
      order: 2,
      timeRange: `${fmtSec(t1)}-${fmtSec(t2)}s`,
      action:
        forbidHeadTurn || eyesOnly
          ? `围绕「${promptCue}」先由视线轻微偏转并伴随短暂舒缓眨眼，头部与颈部保持原朝向不动，嘴角与下颌仅做极轻收敛`
          : `围绕「${promptCue}」视线先行移动，呼吸轻顿后头部再小角度缓慢跟进，额发与颊侧发丝稍晚半拍随惯性轻滑，动作幅度全程克制`,
    },
    {
      order: 3,
      timeRange: `${fmtSec(t2)}-${fmtSec(dur)}s`,
      action: `动作减速落稳，视线回到收镜焦点并保持约 ${holdEnd} 秒静默余韵，发梢与肩颈惯性自然归静`,
    },
  ];

  const endingState = `${subject}在「${promptCue}」余势里平稳定格，视线落点清晰，${mouthEnd}，面部受光与构图与首帧保持连贯`;

  return {
    profile: "micro_closeup",
    amplitude: "restrained",
    intent,
    openingState,
    beats,
    keepConstraints,
    endingState,
  };
}

export function parsePerformanceSheetJson(
  rawText: string,
  workspace: ProjectWorkspace,
  shot: Shot,
  providerSummary: string,
  requestedProfile?: PerformanceProfile,
): ShotPerformanceSheet {
  const fallbackProfile = requestedProfile ?? recommendPerformanceProfile(shot);
  const trimmed = rawText.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i)?.[1] ?? trimmed;
  const start = fenced.indexOf("{");
  const end = fenced.lastIndexOf("}");
  if (start < 0 || end <= start) {
    throw new Error("表演单模型返回内容未包含合法 JSON");
  }
  const parsed = JSON.parse(fenced.slice(start, end + 1)) as Record<string, unknown>;
  const validProfiles = new Set<PerformanceProfile>(["standard", "micro_closeup", "action_sequence", "hand_object_contact"]);
  const validAmps = new Set<MotionAmplitude>(["restrained", "moderate", "expressive"]);
  const parsedProfile: PerformanceProfile =
    typeof parsed.profile === "string" && validProfiles.has(parsed.profile as PerformanceProfile)
      ? (parsed.profile as PerformanceProfile)
      : fallbackProfile;
  const parsedAmplitude: MotionAmplitude =
    typeof parsed.amplitude === "string" && validAmps.has(parsed.amplitude as MotionAmplitude)
      ? (parsed.amplitude as MotionAmplitude)
      : PERFORMANCE_PROFILE_META[parsedProfile].defaultAmplitude;

  const rawBeats = Array.isArray(parsed.beats) ? parsed.beats : [];
  const beats: ShotPerformanceBeat[] = rawBeats
    .map((item, idx) => {
      if (typeof item === "string" && item.trim()) {
        return { order: idx + 1, timeRange: "", action: item.trim() };
      }
      if (item && typeof item === "object") {
        const obj = item as Record<string, unknown>;
        const action = typeof obj.action === "string" ? obj.action.trim() : "";
        if (!action) return null;
        return {
          order: idx + 1,
          timeRange: typeof obj.timeRange === "string" ? obj.timeRange.trim() : "",
          action,
        };
      }
      return null;
    })
    .filter((b): b is ShotPerformanceBeat => Boolean(b));

  const safeBeats =
    beats.length > 0
      ? beats
      : [{ order: 1, timeRange: `0.0-${fmtSec(shot.durationSec)}s`, action: shot.visualPrompt.trim() || shot.title }];

  const keepConstraints = Array.isArray(parsed.keepConstraints)
    ? parsed.keepConstraints.map((x) => String(x).trim()).filter(Boolean)
    : [];

  const rawSug =
    parsed.suggestions && typeof parsed.suggestions === "object"
      ? (parsed.suggestions as Record<string, unknown>)
      : null;
  const validScales = new Set(["远景", "全景", "中景", "近景", "特写"]);
  const validMoves = new Set(["固定", "缓推", "缓拉", "横摇", "跟拍", "微摇"]);
  const suggestions = rawSug
    ? {
        ...(typeof rawSug.scale === "string" && validScales.has(rawSug.scale) && rawSug.scale !== shot.scale
          ? { scale: rawSug.scale as Shot["scale"] }
          : {}),
        ...(typeof rawSug.cameraMove === "string" &&
        validMoves.has(rawSug.cameraMove) &&
        rawSug.cameraMove !== shot.cameraMove
          ? { cameraMove: rawSug.cameraMove as Shot["cameraMove"] }
          : {}),
        ...(typeof rawSug.durationSec === "number" &&
        Number.isFinite(rawSug.durationSec) &&
        rawSug.durationSec >= 0.5 &&
        rawSug.durationSec <= 30 &&
        Math.abs(rawSug.durationSec - shot.durationSec) >= 0.5
          ? { durationSec: Number(rawSug.durationSec.toFixed(1)) }
          : {}),
        ...(typeof rawSug.note === "string" && rawSug.note.trim() ? { note: rawSug.note.trim() } : {}),
      }
    : undefined;
  const hasAnySuggestion = Boolean(
    suggestions &&
      (suggestions.scale || suggestions.cameraMove || suggestions.durationSec !== undefined || suggestions.note),
  );

  return ShotPerformanceSheetSchema.parse({
    profile: parsedProfile,
    amplitude: parsedAmplitude,
    intent: typeof parsed.intent === "string" ? parsed.intent.trim() : "",
    openingState: typeof parsed.openingState === "string" ? parsed.openingState.trim() : "",
    beats: safeBeats,
    keepConstraints,
    endingState: typeof parsed.endingState === "string" ? parsed.endingState.trim() : "",
    ...(hasAnySuggestion ? { suggestions } : {}),
    sourceMode: "ai",
    providerSummary,
    dependencyDigest: computePerformanceSheetDependencyDigest(workspace, shot),
    updatedAt: new Date().toISOString(),
  });
}
