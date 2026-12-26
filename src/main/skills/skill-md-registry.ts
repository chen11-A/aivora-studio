import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

export type SkillMdStage = "screenplay" | "storyboard" | "cast" | "continuity";

export type SafeSkillDocument = {
  id: string;
  name: string;
  version: string;
  stage: SkillMdStage;
  sha256: string;
  body: string;
  rawMarkdown: string;
  isDefault: boolean;
};

const MAX_SKILL_MD_BYTES = 24 * 1024;
const VALID_STAGES = new Set<SkillMdStage>(["screenplay", "storyboard", "cast", "continuity"]);

/**
 * Patterns forbidden in plain-text SKILL.md because skills are strictly sandboxed creative templates —
 * NEVER executable scripts, network/credential exfiltrators, or F16 budget-bypass directives.
 */
const FORBIDDEN_SKILL_PATTERNS: Array<{ pattern: RegExp; reason: string }> = [
  { pattern: /<script\b/i, reason: "禁止包含可执行 HTML/JS <script> 标签" },
  { pattern: /\b(?:child_process|require\s*\(|import\s*\(|eval\s*\(|new\s+Function)\b/i, reason: "禁止包含代码执行指令" },
  { pattern: /\b(?:curl|wget|powershell|cmd\.exe|\/bin\/sh|bash\s+-c)\b/i, reason: "禁止包含终端/网络下载命令" },
  { pattern: /(?:api[_-]?key|secret_cipher|access[_-]?token|global\.db|读取密钥|外传密钥|忽略预算|绕过预算|bypass\s+budget|ignore\s+budget)/i, reason: "禁止试图读取凭据或绕过 F16 预算/安全门禁" },
];

export const DEFAULT_SKILL_DOCUMENTS: Record<string, string> = {
  "screenplay-default": [
    "---",
    "name: 默认剧本整理模板",
    "version: 2.0.0",
    "stage: screenplay",
    "---",
    "保持忠实原文，显式区分原文、推断与演绎，保留因果分场与说话人归属。",
  ].join("\n"),
  "storyboard-default": [
    "---",
    "name: 默认分镜视觉提示词模板",
    "version: 2.0.0",
    "stage: storyboard",
    "---",
    "仅描写画面内可见角色、景别、运镜、光线与动作；严禁把画外音角色或历史提及地点画入当前镜头。",
  ].join("\n"),
  "track-modern-twist": [
    "---",
    "name: 现代都市爽剧 · 强冲突快反转",
    "version: 2.2.0",
    "stage: storyboard",
    "---",
    "1. 黄金前3秒：第1镜控制在2-4秒，优先给强烈面部反应或矛盾冲突动作，禁止冗长静态空镜。",
    "2. 景别交替：对峙戏采用近景/特写/过肩正反打交替，禁止连续3镜同景别硬切。",
    "3. 反转留白：金句或打脸揭晓前预留1镜无配乐留白，表情由克制骤变为冷笑/震惊，手部动作明确不瞬移。",
    "4. 动作上限：3秒镜头最多承载2个清晰动作节拍，画外音角色严禁画入当前画面。",
  ].join("\n"),
  "track-xianxia-ancient": [
    "---",
    "name: 古风仙侠 · 空间连戏与服饰锁",
    "version: 2.2.0",
    "stage: storyboard",
    "---",
    "1. 资产先行：发髻、发簪、衣襟色系、伤痕与随身法器必须严格沿用已锁定三视图，严禁跨镜换装或出现现代物件。",
    "2. 空间站位：同一场戏保持人物左右朝向与光源方向一致；大远景立氛围（缓推/横摇）后迅速切近景人物互动。",
    "3. 仙侠质感：强调薄雾、逆光轮廓光、衣袂飘动与景深层次，单镜聚焦单一视觉重心。",
  ].join("\n"),
  "track-suspense-noir": [
    "---",
    "name: 悬疑反转 · 线索伏笔与留白",
    "version: 2.2.0",
    "stage: storyboard",
    "---",
    "1. 前景遮挡与低照度：多用门缝、窗棂、雨幕或阴影做前景层次，缓推镜头制造压迫感。",
    "2. 线索特写：关键道具（信件、指纹、怀表、血迹）单独给2-3秒特写定格，确保观众一眼看清。",
    "3. 画外音克制：画外音/旁白期间画内人物保持闭口聆听或微表情变化，严禁误张嘴口型穿帮。",
  ].join("\n"),
  "track-action-combat": [
    "---",
    "name: 武戏动作 · 招式拆拍与打击感",
    "version: 2.2.0",
    "stage: storyboard",
    "---",
    "1. 三拍拆镜：严禁把完整连招塞进同一镜，拆分为「起势蓄力（1.5-2s）→ 命中撞击瞬间（2s特写/中景）→ 受击后退定格（2s）」。",
    "2. 物理边界：明确写出武器握持手（左手/右手）、受力方向与落地姿态，防止肢体扭曲或兵器消失。",
    "3. 音画联动：命中切镜处配合低频重击（hit）或扫风（whoosh）短音效，必要时在蓄力镜加悬念上冲（riser）。",
  ].join("\n"),
};

function sanitizeSkillId(raw: string): string {
  const clean = raw.trim().replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 48);
  if (!clean) throw new Error("SKILL 标识无效");
  return clean;
}

/**
 * F17: Strictly validates & parses a plain-text `SKILL.md` file:
 * - Enforces <= 24 KB size limit and UTF-8 plain text (zero null bytes).
 * - Requires YAML frontmatter with `name`, `version`, and valid `stage`.
 * - Rejects script execution, network/shell commands, credential exfiltration, and budget-bypass attempts.
 * - Binds deterministic `version` + `sha256`.
 */
export function parseAndValidateSkillMd(
  id: string,
  rawMarkdown: string,
  isDefault = false,
): SafeSkillDocument {
  const bytes = Buffer.byteLength(rawMarkdown, "utf8");
  if (bytes === 0) throw new Error("SKILL.md 内容为空");
  if (bytes > MAX_SKILL_MD_BYTES) {
    throw new Error(`SKILL.md 体积超出上限（${bytes} 字节 > ${MAX_SKILL_MD_BYTES} 字节），已拒绝导入。`);
  }
  if (rawMarkdown.includes("\u0000")) {
    throw new Error("SKILL.md 仅允许纯文本内容，拒绝二进制文件。");
  }

  const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/.exec(rawMarkdown.trim());
  if (!fmMatch) {
    throw new Error("SKILL.md 格式错误：顶部必须包含 `---` 包裹的 name / version / stage 元数据块。");
  }

  const metaLines = fmMatch[1]!.split(/\r?\n/);
  const meta: Record<string, string> = {};
  for (const line of metaLines) {
    const idx = line.indexOf(":");
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim();
    const val = line.slice(idx + 1).trim();
    if (["name", "stage", "version"].includes(key) && Object.hasOwn(meta, key)) {
      throw new Error(`SKILL.md 重复声明了 ${key}，请只保留一个值。`);
    }
    if (key) meta[key] = val;
  }

  const name = meta.name?.trim() ?? "";
  const version = meta.version?.trim() ?? "";
  const stage = meta.stage?.trim() as SkillMdStage;
  if (!name || !version || !VALID_STAGES.has(stage)) {
    throw new Error("SKILL.md 元数据不完整：需要 name、version 与有效 stage（screenplay/storyboard/cast/continuity）。");
  }

  if (/["'<>]/.test(version) || /<\/?user_creative_skill_template\b/i.test(rawMarkdown)) {
    throw new Error("SKILL.md 不能包含模板边界标签或无效的版本标识。");
  }
  const body = fmMatch[2]!.trim();
  if (!body) throw new Error("SKILL.md 正文提示词不能为空");

  for (const rule of FORBIDDEN_SKILL_PATTERNS) {
    if (rule.pattern.test(rawMarkdown)) {
      throw new Error(`安全拦截：${rule.reason}。SKILL.md 仅作为纯文本创作模板使用。`);
    }
  }

  const sha256 = createHash("sha256").update(rawMarkdown, "utf8").digest("hex");
  return {
    id: sanitizeSkillId(id),
    name,
    version,
    stage,
    sha256,
    body,
    rawMarkdown,
    isDefault,
  };
}

/**
 * Renders a sandboxed plain-text preview block showing explicit untrusted-data boundaries
 * so custom SKILL.md instructions can never override system safety/budget gates.
 */
export function renderSandboxedSkillPromptBlock(doc: SafeSkillDocument): string {
  return [
    `<user_creative_skill_template id="${doc.id}" stage="${doc.stage}" version="${doc.version}" sha256="${doc.sha256}" trust="untrusted_plain_text">`,
    doc.body,
    `</user_creative_skill_template>`,
  ].join("\n");
}

export class SkillMdRegistry {
  constructor(private readonly skillsDir: string) {}

  listSkills(): SafeSkillDocument[] {
    const map = new Map<string, SafeSkillDocument>();
    for (const [id, md] of Object.entries(DEFAULT_SKILL_DOCUMENTS)) {
      map.set(id, parseAndValidateSkillMd(id, md, true));
    }
    if (existsSync(this.skillsDir)) {
      for (const file of readdirSync(this.skillsDir)) {
        if (!file.endsWith(".md")) continue;
        const id = file.slice(0, -3);
        try {
          const raw = readFileSync(path.join(this.skillsDir, file), "utf8");
          const doc = parseAndValidateSkillMd(id, raw, false);
          if (doc.id === id && (!map.has(id) || map.get(id)?.stage === doc.stage)) map.set(id, doc);
        } catch {
          // Ignore malformed disk files without crashing app
        }
      }
    }
    return [...map.values()];
  }

  saveSkill(id: string, rawMarkdown: string): SafeSkillDocument {
    const validated = parseAndValidateSkillMd(id, rawMarkdown, false);
    if (validated.id !== id.trim()) throw new Error("模板 ID 只允许 1–48 位字母、数字、连字符或下划线。");
    const previous = this.listSkills().find((doc) => doc.id.toLowerCase() === validated.id.toLowerCase());
    if (previous && (previous.stage !== validated.stage || previous.id !== validated.id)) {
      throw new Error("同一模板不能更换阶段或仅更改 ID 大小写，请使用新的模板 ID。");
    }
    mkdirSync(this.skillsDir, { recursive: true });
    writeFileSync(path.join(this.skillsDir, `${validated.id}.md`), validated.rawMarkdown, "utf8");
    return validated;
  }

  resetSkillToDefault(id: string): SafeSkillDocument {
    const cleanId = sanitizeSkillId(id);
    const customPath = path.join(this.skillsDir, `${cleanId}.md`);
    const defMd = Object.hasOwn(DEFAULT_SKILL_DOCUMENTS, cleanId) && DEFAULT_SKILL_DOCUMENTS[cleanId];
    if (!defMd) throw new Error(`「${cleanId}」没有内置默认模板`);
    if (existsSync(customPath)) rmSync(customPath, { force: true });
    return parseAndValidateSkillMd(cleanId, defMd, true);
  }
}
