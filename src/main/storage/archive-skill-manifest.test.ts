import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { validateArchiveSkillManifest, writeArchiveSkillManifest } from "./archive-skill-manifest";

it("validates a custom override of a built-in ID, missing dependencies, and changed files", () => {
  const root = mkdtempSync(path.join(tmpdir(), "aivora-skill-manifest-"));
  try {
    const skills = path.join(root, ".aivora", "skills");
    mkdirSync(skills, { recursive: true });
    const file = path.join(skills, "storyboard-default.md");
    const template = "---\nname: Custom override\nversion: 1.2\nstage: storyboard\ndependencies: screenplay-default\n---\nBody\n";
    writeFileSync(file, template);
    writeFileSync(path.join(root, ".aivora", "active-skills.json"), JSON.stringify({ screenplaySkillId: "screenplay-default", storyboardSkillId: "storyboard-default" }));
    writeArchiveSkillManifest(root);
    expect(() => validateArchiveSkillManifest(root)).not.toThrow();
    writeFileSync(file, template.replace("Body", "Changed"));
    expect(() => validateArchiveSkillManifest(root)).toThrow("清单与模板内容不一致");
    writeFileSync(file, template.replace("screenplay-default\n---", "missing-skill\n---"));
    writeArchiveSkillManifest(root);
    expect(() => validateArchiveSkillManifest(root)).toThrow("技能依赖未找到");
  } finally { rmSync(root, { recursive: true, force: true }); }
});
