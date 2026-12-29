import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { safeDiagnostic } from "./private-diagnostics";
import path from "node:path";
import { DEFAULT_ACTIVE_SKILLS } from "../skills/active-skills";
import { DEFAULT_SKILL_DOCUMENTS, parseAndValidateSkillMd } from "../skills/skill-md-registry";

type SkillEntry = { file: string; id: string; name: string | null; version: string | null; stage: string | null; sha256: string | null; dependencies: string[]; error: string | null };

function portableText(file: string): string {
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 4 * 1024 * 1024) throw new Error("模板文件大小或类型不受支持");
  const raw = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(readFileSync(file));
  if (safeDiagnostic(raw) !== raw || /(?:密码|密钥|令牌|api[ _-]?token|secret|token)["']?\s*[:=]\s*["']?[^\s"',}]{4,}/i.test(raw))
    throw new Error("模板或启用配置疑含凭据，请移除敏感内容后再操作。");
  return raw;
}

function buildManifest(projectDir: string) {
  const base = path.join(projectDir, ".aivora");
  const skillsDir = path.join(base, "skills");
  const activePath = path.join(base, "active-skills.json");
  if (!existsSync(skillsDir) && !existsSync(activePath)) return null;
  const skills: SkillEntry[] = [];
  if (existsSync(skillsDir)) for (const file of readdirSync(skillsDir).sort()) {
    if (!file.endsWith(".md")) throw new Error("技能目录中存在非模板文件，请移出后重试。");
    const id = file.slice(0, -3);
    const raw = portableText(path.join(skillsDir, file));
    const bytes = Buffer.from(raw);
    const declared = /^dependencies\s*:\s*(.+)$/im.exec(raw.split(/^---\s*$/m)[1] ?? "")?.[1] ?? "";
    const dependencies = declared.replace(/^\[/, "").replace(/\]$/, "").split(",").map((part) => part.trim().replace(/^['"]|['"]$/g, "")).filter(Boolean);
    try {
      const doc = parseAndValidateSkillMd(id, raw);
      if (id !== doc.id) throw new Error("模板文件名与规范标识不一致");
      skills.push({ file, id, name: doc.name, version: doc.version, stage: doc.stage, sha256: doc.sha256, dependencies, error: null });
    } catch (error) { skills.push({ file, id, name: null, version: null, stage: null, sha256: createHash("sha256").update(bytes).digest("hex"), dependencies, error: String(error) }); }
  }
  let active: unknown = DEFAULT_ACTIVE_SKILLS;
  const activeError = null;
  if (existsSync(activePath)) {
    const raw = portableText(activePath);
    try { active = JSON.parse(raw); } catch { throw new Error("激活配置不是有效 JSON"); }
    if (!active || typeof active !== "object" || Array.isArray(active) ||
        Object.keys(active).some(k => !["screenplaySkillId", "storyboardSkillId", "pins"].includes(k))) throw new Error("模板启用配置包含未知字段。");
    const config = active as Record<string, unknown>;
    for (const field of ["screenplaySkillId", "storyboardSkillId"]) {
      const value = config[field];
      if (value !== undefined && (typeof value !== "string" || !/^[a-zA-Z0-9_-]{0,48}$/.test(value))) throw new Error("模板启用槽无效。");
    }
    if (config.pins !== undefined && (!config.pins || typeof config.pins !== "object" || Array.isArray(config.pins) ||
        Object.entries(config.pins).some(([k,v]) => !["screenplay","storyboard"].includes(k) || typeof v !== "string" || !/^[a-f0-9]{64}$/i.test(v))))
      throw new Error("模板版本摘要无效。");
  }
  return { format: 1, skills, active, activeError };
}

export function writeArchiveSkillManifest(projectDir: string): void {
  const manifest = buildManifest(projectDir);
  if (manifest) writeFileSync(path.join(projectDir, ".aivora", "skill-manifest.json"), JSON.stringify(manifest, null, 2));
}

export function validateArchiveSkillManifest(projectDir: string): string[] {
  const manifest = buildManifest(projectDir);
  const file = path.join(projectDir, ".aivora", "skill-manifest.json");
  if (!manifest) {
    if (existsSync(file)) throw new Error("技能清单存在，但缺少模板与启用配置。");
    return [];
  }
  if (existsSync(file)) {
    let saved: unknown;
    try { saved = JSON.parse(portableText(file)); } catch { throw new Error("技能清单损坏或疑含凭据，无法恢复"); }
    if (JSON.stringify(saved) !== JSON.stringify(manifest)) throw new Error("技能清单与模板内容不一致，无法恢复");
  }
  const invalid = manifest.skills.find((skill) => skill.error);
  if (invalid) throw new Error(`技能模板 ${invalid.file} 无效，原备份已保留：${invalid.error}`);
  const ids = manifest.skills.map((skill) => skill.id.toLowerCase());
  if (new Set(ids).size !== ids.length) throw new Error("技能模板标识重复，无法安全恢复");
  if (manifest.activeError || !manifest.active || typeof manifest.active !== "object") throw new Error("技能激活配置无效，原备份已保留");
  const available = new Set([...Object.keys(DEFAULT_SKILL_DOCUMENTS), ...manifest.skills.map((skill) => skill.id)]);
  const unresolved = manifest.skills.flatMap((skill) => skill.dependencies.filter((id) => !available.has(id)).map((id) => `${skill.id} → ${id}`));
  if (unresolved.length) throw new Error(`技能依赖未找到：${unresolved.join("、")}`);
  const summary = manifest.skills.map(s => `${s.id} v${s.version}（${s.stage}）${s.dependencies.length ? " 依赖 " + s.dependencies.join("、") : ""}`);
  for (const [field, stage] of [["screenplaySkillId", "screenplay"], ["storyboardSkillId", "storyboard"]] as const) {
    const value = (manifest.active as Record<string, unknown>)[field];
    if (value === "") { summary.push(`${stage} 未启用`); continue; }
    const id = value === undefined ? DEFAULT_ACTIVE_SKILLS[field] : value;
    if (typeof id !== "string" || !available.has(id)) throw new Error(`激活技能 ${field} 缺失或无效`);
    const custom = manifest.skills.find((skill) => skill.id === id);
    const actualStage = custom?.stage ?? parseAndValidateSkillMd(id, DEFAULT_SKILL_DOCUMENTS[id]!, true).stage;
    if (actualStage !== stage) throw new Error(`激活技能 ${id} 不属于 ${stage} 阶段`);
    summary.push(`${stage} 原选 ${id}，恢复后需重新选择`);
  }
  return summary;
}

export function deactivateRestoredSkills(dir: string) {
  const base = path.join(dir, ".aivora");
  const active = path.join(base, "active-skills.json");
  if (!existsSync(active) && !existsSync(path.join(base, "skills"))) return;
  writeFileSync(active, JSON.stringify({ screenplaySkillId: "", storyboardSkillId: "" }));
  writeArchiveSkillManifest(dir);
}
