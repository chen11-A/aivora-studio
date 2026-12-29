import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { ProjectStore } from "../storage/project-store";
import { applyDirectorProposalToDb } from "./director-apply";
import { parseDirectorProposalJson } from "./director-prompt";
import { stampDirectorProposalSnapshot } from "./proposal-snapshot";
import { reviewProposalAgainstScript } from "./script-reviewer";

it.each(["phantom", "collision"])("拆镜角色身份在 %s 情况下不能误建或误绑", (kind) => {
  const root = mkdtempSync(path.join(tmpdir(), "director-identity-"));
  const projects = new ProjectStore(root);
  try {
    const ws = projects.createProject({ name: "身份", aspectRatio: "16:9", initialScript: "林晚独自站在海边。" });
    const projectId = ws.project.id;
    const episodeId = ws.episodes[0]!.id;
    if (kind === "collision") projects.createAsset({ projectId, kind: "prop", name: "林晚" });
    const before = projects.openProject(projectId);
    const proposal = stampDirectorProposalSnapshot(
      before,
      episodeId,
      parseDirectorProposalJson(
        JSON.stringify({
          assets: kind === "phantom" ? [{ kind: "character", name: "韩冬", description: "" }] : [],
          scenes: [
            {
              title: "海边",
              summary: "海边",
              shots: [
                {
                  title: "海边",
                  scale: "近景",
                  cameraMove: "固定",
                  durationSec: 3,
                  visualPrompt: "海边",
                  dialogue: "",
                  speaker: "",
                  subtitle: "",
                  characters: kind === "phantom" ? ["林晚", "韩冬"] : ["林晚"],
                },
              ],
            },
          ],
        }),
        "测试",
      ),
    );
    if (kind === "phantom") {
      const report = reviewProposalAgainstScript({
        proposal,
        scriptText: before.episodes[0]!.scriptText,
        existingAssets: before.assets,
      });
      expect(
        report.issues.some((issue) => issue.category === "unregistered_character" && issue.message.includes("韩冬")),
      ).toBe(true);
    }
    const result = applyDirectorProposalToDb(projects, { projectId, episodeId, proposal });
    expect(result.ok).toBe(false);
    const after = projects.openProject(projectId);
    expect(after.assets.some((a) => a.name === "韩冬")).toBe(false);
    expect(
      after.shots.every((s) =>
        s.characterAssetIds.every((id) => after.assets.some((a) => a.id === id && a.kind === "character")),
      ),
    ).toBe(true);
  } finally {
    projects.closeAll();
    rmSync(root, { recursive: true, force: true });
  }
});
