import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { ProjectStore } from "../storage/project-store";
import { applyDirectorProposalToDb, undoDirectorApplyInDb } from "./director-apply";
import { parseDirectorProposalJson } from "./director-prompt";
import { saveDirectorProposalBaseline } from "./director-proposal-baseline";
import { stampDirectorProposalSnapshot } from "./proposal-snapshot";

it.each(["keep", "proposal"] as const)(
  "可信基线中镜头字段冲突由作者选择 %s，重启可撤销",
  (choice) => {
    const root = mkdtempSync(path.join(tmpdir(), "proposal-merge-"));
    const projects = new ProjectStore(root);
    try {
      const ws = projects.createProject({ name: "冲突", aspectRatio: "16:9", initialScript: "海边浪声。" });
      const projectId = ws.project.id;
      const episodeId = ws.episodes[0]!.id;
      const shot = ws.shots[0]!;
      const proposal = stampDirectorProposalSnapshot(
        ws,
        episodeId,
        parseDirectorProposalJson(
          JSON.stringify({
            scenes: [
              {
                title: "海边",
                summary: "海边",
                shots: [
                  {
                    existingShotId: shot.id,
                    title: shot.title,
                    scale: shot.scale,
                    cameraMove: shot.cameraMove,
                    durationSec: shot.durationSec,
                    visualPrompt: "提案画面",
                    dialogue: "",
                    speaker: "",
                    subtitle: "",
                    characters: [],
                  },
                ],
              },
            ],
          }),
          "测试",
        ),
      );
      saveDirectorProposalBaseline(projects, ws, proposal);
      projects.updateShot({ projectId, shotId: shot.id, visualPrompt: "作者画面", scale: "特写" });
      const blocked = applyDirectorProposalToDb(projects, { projectId, episodeId, proposal });
      expect(blocked.ok).toBe(false);
      expect(projects.openProject(projectId).shots[0]?.visualPrompt).toBe("作者画面");
      const forged = structuredClone(proposal);
      forged.scenes[0]!.shots[0]!.visualPrompt = "篡改的提案";
      expect(
        applyDirectorProposalToDb(projects, {
          projectId,
          episodeId,
          proposal: forged,
          shotFieldChoices: { [`${shot.id}:visualPrompt`]: "proposal" },
        }).ok,
      ).toBe(false);
      const result = applyDirectorProposalToDb(projects, {
        projectId,
        episodeId,
        proposal,
        shotFieldChoices: { [`${shot.id}:visualPrompt`]: choice },
      });
      expect(result.ok, result.message).toBe(true);
      expect(result.workspace?.shots.find((s) => s.id === shot.id)?.visualPrompt).toBe(
        choice === "keep" ? "作者画面" : "提案画面",
      );
      expect(result.workspace?.shots.find((s) => s.id === shot.id)?.scale).toBe("特写");
      projects.closeAll();
      expect(undoDirectorApplyInDb(projects, { projectId, undoToken: result.undoToken! }).ok).toBe(true);
      expect(projects.openProject(projectId).shots.find((s) => s.id === shot.id)?.visualPrompt).toBe(
        "作者画面",
      );
    } finally {
      projects.closeAll();
      rmSync(root, { recursive: true, force: true });
    }
  },
);

it("does not overwrite edits made after applying a director proposal", () => {
  const root = mkdtempSync(path.join(tmpdir(), "proposal-undo-new-work-"));
  const projects = new ProjectStore(root);
  try {
    const ws = projects.createProject({ name: "后续编辑", aspectRatio: "16:9", initialScript: "雨后的街道。" });
    const projectId = ws.project.id;
    const episodeId = ws.episodes[0]!.id;
    const shot = ws.shots[0]!;
    const proposal = stampDirectorProposalSnapshot(
      ws,
      episodeId,
      parseDirectorProposalJson(
        JSON.stringify({
          scenes: [
            {
              title: "街道",
              shots: [
                {
                  existingShotId: shot.id,
                  title: shot.title,
                  scale: shot.scale,
                  cameraMove: shot.cameraMove,
                  durationSec: shot.durationSec,
                  visualPrompt: "拆镜提案画面",
                  dialogue: "",
                  speaker: "",
                  subtitle: "",
                  characters: [],
                },
              ],
            },
          ],
        }),
        "测试",
      ),
    );
    saveDirectorProposalBaseline(projects, ws, proposal);
    const result = applyDirectorProposalToDb(projects, { projectId, episodeId, proposal });
    expect(result.ok, result.message).toBe(true);
    const current = projects.openProject(projectId).shots[0]!;
    projects.updateShot({ projectId, shotId: current.id, visualPrompt: "作者在拆镜之后的新修改" });
    projects.closeAll();
    const undone = undoDirectorApplyInDb(projects, { projectId, undoToken: result.undoToken! });
    expect(undone.ok).toBe(false);
    expect(projects.openProject(projectId).shots[0]!.visualPrompt).toBe("作者在拆镜之后的新修改");
  } finally {
    projects.closeAll();
    rmSync(root, { recursive: true, force: true });
  }
});
