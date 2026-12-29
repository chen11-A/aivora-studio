import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { ProjectStore } from "../storage/project-store";
import { applyDirectorProposalToDb } from "./director-apply";
import { parseDirectorProposalJson } from "./director-prompt";
import { stampDirectorProposalSnapshot } from "./proposal-snapshot";

it("identifies unsupported visual direction and duration instead of silently changing them", () => {
  const proposal = parseDirectorProposalJson(
    JSON.stringify({
      scenes: [
        {
          title: "scene",
          shots: [{ title: "detail", scale: "微距", cameraMove: "环绕", durationSec: 2.5, visualPrompt: "手上的信" }],
        },
      ],
    }),
    "test",
  );
  const shot = proposal.scenes[0]!.shots[0]!;
  expect(shot.normalizationWarnings).toEqual([
    "景别：微距 → 中景（不支持原值）",
    "运镜：环绕 → 固定（不支持原值）",
    "时长：2.5 → 4 秒（超出支持范围）",
  ]);
});

it("blocks applying a fallback proposal until the creator explicitly confirms it", () => {
  const root = mkdtempSync(path.join(tmpdir(), "aivora-normalization-"));
  const projects = new ProjectStore(path.join(root, "projects"));
  try {
    const ws = projects.createProject({ name: "proposal", aspectRatio: "16:9" });
    const proposal = parseDirectorProposalJson(
      JSON.stringify({
        scenes: [
          {
            title: "scene",
            shots: [{ title: "detail", scale: "微距", cameraMove: "环绕", durationSec: 3, visualPrompt: "信" }],
          },
        ],
      }),
      "test",
    );
    const result = applyDirectorProposalToDb(projects, {
      projectId: ws.project.id,
      episodeId: ws.episodes[0]!.id,
      proposal,
    });
    expect(result.ok).toBe(false);
    expect(result.message).toContain("原值和替代值");
  } finally {
    projects.closeAll();
    rmSync(root, { recursive: true, force: true });
  }
});

it("persists the explicitly accepted normalized proposal", () => {
  const root = mkdtempSync(path.join(tmpdir(), "aivora-normalization-apply-"));
  const projects = new ProjectStore(path.join(root, "projects"));
  try {
    const ws = projects.createProject({ name: "proposal", aspectRatio: "16:9" });
    const ep = ws.episodes[0]!;
    const raw = parseDirectorProposalJson(
      JSON.stringify({
        scenes: [
          {
            title: "scene",
            shots: [{ title: "detail", scale: "微距", cameraMove: "环绕", durationSec: 5, visualPrompt: "信" }],
          },
        ],
      }),
      "test",
    );
    const proposal = stampDirectorProposalSnapshot(ws, ep.id, raw);
    const applied = applyDirectorProposalToDb(projects, {
      projectId: ws.project.id,
      episodeId: ep.id,
      proposal,
      allowNormalizations: true,
      allowIncompleteEnding: true,
    });
    expect(applied.ok, applied.message).toBe(true);
    expect(projects.openProject(ws.project.id).shots.find((s) => s.title === "detail")?.durationSec).toBe(5);
  } finally {
    projects.closeAll();
    rmSync(root, { recursive: true, force: true });
  }
});
