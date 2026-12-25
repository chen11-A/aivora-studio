import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { DEFAULT_ACTIVE_SKILLS } from "../skills/active-skills";
import { DEFAULT_SKILL_DOCUMENTS, parseAndValidateSkillMd } from "../skills/skill-md-registry";

type SkillEntry = { file: string; id: string; name: string | null; version: string | null; stage: string | null; sha256: string | null; dependencies: string[]; error: string | null };

function buildManifest(projectDir: string) {
  const base = path.join(projectDir, ".aivora");
  const skillsDir = path.join(base, "skills");
  const activePath = path.join(base, "active-skills.json");
  if (!existsSync(skillsDir) && !existsSync(activePath)) return null;
  const skills: SkillEntry[] = [];
  if (existsSync(skillsDir)) for (const file of readdirSync(skillsDir).sort()) {
    if (!file.endsWith(".md")) continue;
    const id = file.slice(0, -3);
    const bytes = readFileSync(path.join(skillsDir, file));
    const raw = bytes.toString("utf8");
    const declared = /^dependencies\s*:\s*(.+)$/im.exec(raw.split(/^---\s*$/m)[1] ?? "")?.[1] ?? "";
    const dependencies = declared.replace(/^\[/, "").replace(/\]$/, "").split(",").map((part) => part.trim().replace(/^['"]|['"]$/g, "")).filter(Boolean);
    try {
      new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      const doc = parseAndValidateSkillMd(id, raw);
      if (id !== doc.id) throw new Error("模板文件名与规范标识不一致");
      skills.push({ file, id, name: doc.name, version: doc.version, stage: doc.stage, sha256: doc.sha256, dependencies, error: null });
    } catch (error) { skills.push({ file, id, name: null, version: null, stage: null, sha256: createHash("sha256").update(bytes).digest("hex"), dependencies, error: String(error) }); }
  }
  let active: unknown = DEFAULT_ACTIVE_SKILLS;
  let activeError: string | null = null;
  if (existsSync(activePath)) {
    try { active = JSON.parse(readFileSync(activePath, "utf8")); } catch { active = null; activeError = "激活配置不是有效 JSON"; }
  }
  return { format: 1, skills, active, activeError };
}

export function writeArchiveSkillManifest(projectDir: string): void {
  const manifest = buildManifest(projectDir);
  if (manifest) writeFileSync(path.join(projectDir, ".aivora", "skill-manifest.json"), JSON.stringify(manifest, null, 2));
}

export function validateArchiveSkillManifest(projectDir: string): void {
  const manifest = buildManifest(projectDir);
  if (!manifest) return;
  const file = path.join(projectDir, ".aivora", "skill-manifest.json");
  if (existsSync(file)) {
    let saved: unknown;
    try { saved = JSON.parse(readFileSync(file, "utf8")); } catch { throw new Error("技能清单损坏，无法恢复"); }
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
  for (const [field, stage] of [["screenplaySkillId", "screenplay"], ["storyboardSkillId", "storyboard"]] as const) {
    const value = (manifest.active as Record<string, unknown>)[field];
    const id = value === undefined || value === "" ? DEFAULT_ACTIVE_SKILLS[field] : value;
    if (typeof id !== "string" || !available.has(id)) throw new Error(`激活技能 ${field} 缺失或无效`);
    const custom = manifest.skills.find((skill) => skill.id === id);
    const actualStage = custom?.stage ?? parseAndValidateSkillMd(id, DEFAULT_SKILL_DOCUMENTS[id]!, true).stage;
    if (actualStage !== stage) throw new Error(`激活技能 ${id} 不属于 ${stage} 阶段`);
  }
}
