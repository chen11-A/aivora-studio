import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { ActiveProjectSkills } from "../../shared/types/v22-workbench";
import {
  SkillMdRegistry,
  renderSandboxedSkillPromptBlock,
  type SkillMdStage,
} from "./skill-md-registry";

export const DEFAULT_ACTIVE_SKILLS: ActiveProjectSkills = {
  screenplaySkillId: "screenplay-default",
  storyboardSkillId: "storyboard-default",
};

export function readActiveSkills(projectDir: string): ActiveProjectSkills {
  const filePath = path.join(projectDir, ".aivora", "active-skills.json");
  if (!existsSync(filePath)) return { ...DEFAULT_ACTIVE_SKILLS };
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as Partial<ActiveProjectSkills>;
    return {
      screenplaySkillId:
        parsed.screenplaySkillId?.trim() || DEFAULT_ACTIVE_SKILLS.screenplaySkillId,
      storyboardSkillId:
        parsed.storyboardSkillId?.trim() || DEFAULT_ACTIVE_SKILLS.storyboardSkillId,
    };
  } catch {
    return { ...DEFAULT_ACTIVE_SKILLS };
  }
}

export function writeActiveSkills(
  projectDir: string,
  next: ActiveProjectSkills,
): ActiveProjectSkills {
  const dir = path.join(projectDir, ".aivora");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "active-skills.json"), JSON.stringify(next, null, 2), "utf8");
  return next;
}

/**
 * Loads the project's currently active sandboxed plain-text `SKILL.md` block for a given stage.
 * Returns `null` if the default empty-overhead skill is selected or the file cannot be validated.
 */
export function resolveActiveSkillPromptBlock(
  projectDir: string | null | undefined,
  stage: Extract<SkillMdStage, "screenplay" | "storyboard">,
): { id: string; name: string; version: string; sha256: string; block: string } | null {
  if (!projectDir) return null;
  try {
    const active = readActiveSkills(projectDir);
    const skillId = stage === "screenplay" ? active.screenplaySkillId : active.storyboardSkillId;
    if (!skillId) return null;
    const registry = new SkillMdRegistry(path.join(projectDir, ".aivora", "skills"));
    const doc = registry.listSkills().find((s) => s.id === skillId);
    if (!doc || doc.stage !== stage) return null;
    return {
      id: doc.id,
      name: doc.name,
      version: doc.version,
      sha256: doc.sha256,
      block: renderSandboxedSkillPromptBlock(doc),
    };
  } catch {
    return null;
  }
}
