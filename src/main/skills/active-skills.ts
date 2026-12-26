import { createHash } from "node:crypto";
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

type Stage = Extract<SkillMdStage, "screenplay" | "storyboard">;
// Empty legacy/restored slots mean "reselect". Only an explicit off pin allows template-free work.
const offPin = (stage: Stage) => createHash("sha256").update("disabled:" + stage).digest("hex");
const fieldOf = (stage: Stage) => stage === "screenplay" ? "screenplaySkillId" : "storyboardSkillId";
type SavedSelection = Partial<ActiveProjectSkills> & { pins?: Partial<Record<Stage, string>> };

export class SkillSelectionChanged extends Error {
  constructor(stage: Stage) {
    super(`${stage === "screenplay" ? "编剧" : "分镜"}模板已删除、版本变化或未经确认，请在模板库重新选择后再试。`);
  }
}

function readSelection(projectDir: string): SavedSelection {
  const filePath = path.join(projectDir, ".aivora", "active-skills.json");
  if (!existsSync(filePath)) return DEFAULT_ACTIVE_SKILLS;
  try {
    const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as SavedSelection;
  } catch { /* Let the author reselect instead of silently switching templates. */ }
  return { screenplaySkillId: "", storyboardSkillId: "" };
}

function resolveSelection(projectDir: string) {
  const active = readSelection(projectDir);
  const documents = new SkillMdRegistry(path.join(projectDir, ".aivora", "skills")).listSkills();
  return (stage: Stage) => {
    const field = fieldOf(stage);
    const id = active[field] === undefined ? DEFAULT_ACTIVE_SKILLS[field] : active[field];
    const doc = documents.find((item) => item.id === id && item.stage === stage);
    if (!doc) return null;
    const pin = active.pins?.[stage];
    // Only built-ins are trusted by ID alone. Legacy custom templates require a fresh selection.
    return pin === doc.sha256 || (pin === undefined && doc.isDefault) ? doc : null;
  };
}

export function readActiveSkills(projectDir: string): ActiveProjectSkills {
  const resolve = resolveSelection(projectDir);
  return {
    screenplaySkillId: resolve("screenplay")?.id ?? "",
    storyboardSkillId: resolve("storyboard")?.id ?? "",
  };
}

export function writeActiveSkills(
  projectDir: string,
  next: ActiveProjectSkills,
): ActiveProjectSkills {
  const dir = path.join(projectDir, ".aivora");
  const docs = new SkillMdRegistry(path.join(dir, "skills")).listSkills();
  const pin = (stage: Stage, id: string) => {
    if (!id) return undefined; // An invalidated selection in the other slot stays inactive.
    const doc = docs.find((item) => item.id === id && item.stage === stage);
    if (!doc) throw new SkillSelectionChanged(stage);
    return doc.sha256;
  };
  const pins = {
    screenplay: pin("screenplay", next.screenplaySkillId),
    storyboard: pin("storyboard", next.storyboardSkillId),
  };
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "active-skills.json"), JSON.stringify({ ...next, pins }, null, 2), "utf8");
  return next;
}

// A stale preview must never pin a newer file, nor re-authorize the other slot.
export function applyActiveSkillChoice(projectDir: string, input: {
  screenplaySkillId?: string;
  storyboardSkillId?: string;
  expectedSha256?: string;
  disable?: boolean;
}): ActiveProjectSkills {
  if ((input.screenplaySkillId === undefined) === (input.storyboardSkillId === undefined)) {
    throw new Error("请一次选择一个阶段的模板。");
  }
  const stage: Stage = input.screenplaySkillId !== undefined ? "screenplay" : "storyboard";
  const field = fieldOf(stage);
  const id = input[field];
  const dir = path.join(projectDir, ".aivora");
  const doc = new SkillMdRegistry(path.join(dir, "skills")).listSkills()
    .find((item) => item.stage === stage && item.id === id);
  if (!doc) throw new Error("模板「" + String(id) + "」不存在或阶段不匹配。");
  // Old clients may reassert an already active built-in. This never activates a replacement file.
  if (doc.isDefault && input.expectedSha256 === undefined && input.disable === undefined) {
    const existing = readActiveSkills(projectDir);
    if (existing[field] === id) return existing;
  }
  if (doc.sha256 !== input.expectedSha256 ||
      (input.disable !== undefined && typeof input.disable !== "boolean")) {
    throw new SkillSelectionChanged(stage);
  }
  const previous = readSelection(projectDir);
  if (input.disable && readActiveSkills(projectDir)[field] !== id) throw new SkillSelectionChanged(stage);
  const next: SavedSelection = {
    screenplaySkillId: previous.screenplaySkillId === undefined ? DEFAULT_ACTIVE_SKILLS.screenplaySkillId : previous.screenplaySkillId,
    storyboardSkillId: previous.storyboardSkillId === undefined ? DEFAULT_ACTIVE_SKILLS.storyboardSkillId : previous.storyboardSkillId,
    [field]: input.disable ? "" : id,
    pins: {
      screenplay: previous.pins?.screenplay,
      storyboard: previous.pins?.storyboard,
      [stage]: input.disable ? offPin(stage) : doc.sha256,
    },
  };
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "active-skills.json"), JSON.stringify(next, null, 2), "utf8");
  const active = readActiveSkills(projectDir);
  if (active[field] !== next[field]) throw new SkillSelectionChanged(stage);
  return active;
}

function resolvedForExecution(projectDir: string | null | undefined, stage: Stage) {
  const skill = resolveActiveSkillPromptBlock(projectDir, stage);
  if (!projectDir || skill) return skill;
  const choice = readSelection(projectDir);
  if (choice[fieldOf(stage)] === "" && choice.pins?.[stage] === offPin(stage)) return null;
  throw new SkillSelectionChanged(stage);
}

export function resolveActiveSkillPromptBlock(
  projectDir: string | null | undefined,
  stage: Stage,
): { id: string; name: string; version: string; sha256: string; block: string } | null {
  if (!projectDir) return null;
  const doc = resolveSelection(projectDir)(stage);
  if (!doc) return null;
  return {
    id: doc.id, name: doc.name, version: doc.version, sha256: doc.sha256,
    block: renderSandboxedSkillPromptBlock(doc),
  };
}

/** Revalidate on the final dispatch boundary, including every queued scene. */
export function prepareActiveSkill(projectDir: string | null | undefined, stage: Stage) {
  const skill = resolvedForExecution(projectDir, stage);
  return {
    skill,
    assertCurrent: () => {
      const live = resolvedForExecution(projectDir, stage);
      if (live?.id !== skill?.id || live?.sha256 !== skill?.sha256) throw new SkillSelectionChanged(stage);
    },
  };
}
