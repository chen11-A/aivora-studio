import { dialog, ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from "electron";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  V22_IPC_CHANNELS,
  type ActiveProjectSkills,
  type GridAssignMode,
  type GridLayout,
  type SkillLibrarySnapshot,
} from "../../shared/types/v22-workbench";
import { extractAudioWaveformPeaks } from "../media/audio-waveform";
import {
  buildCharacterTurnaroundPrompt,
  buildGridKeyframePrompt,
  resolveGridAssignPlan,
  selectSameSceneGridTargets,
  splitGridImageIntoCells,
} from "../providers/creative-presets";
import { SkillMdRegistry } from "../skills/skill-md-registry";
import type { ProjectStore } from "../storage/project-store";

const DEFAULT_ACTIVE_SKILLS: ActiveProjectSkills = {
  screenplaySkillId: "screenplay-default",
  storyboardSkillId: "storyboard-default",
};

function readActiveSkills(projectDir: string): ActiveProjectSkills {
  const filePath = path.join(projectDir, ".aivora", "active-skills.json");
  if (!existsSync(filePath)) return { ...DEFAULT_ACTIVE_SKILLS };
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as Partial<ActiveProjectSkills>;
    return {
      screenplaySkillId: parsed.screenplaySkillId?.trim() || DEFAULT_ACTIVE_SKILLS.screenplaySkillId,
      storyboardSkillId: parsed.storyboardSkillId?.trim() || DEFAULT_ACTIVE_SKILLS.storyboardSkillId,
    };
  } catch {
    return { ...DEFAULT_ACTIVE_SKILLS };
  }
}

function writeActiveSkills(projectDir: string, next: ActiveProjectSkills): ActiveProjectSkills {
  const dir = path.join(projectDir, ".aivora");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "active-skills.json"), JSON.stringify(next, null, 2), "utf8");
  return next;
}

function buildSkillSnapshot(projectDir: string): SkillLibrarySnapshot {
  const registry = new SkillMdRegistry(path.join(projectDir, ".aivora", "skills"));
  return {
    skills: registry.listSkills(),
    active: readActiveSkills(projectDir),
  };
}

export function registerV22WorkbenchIpc(deps: {
  projects: ProjectStore;
  getWindow: () => BrowserWindow | null;
  assertAuthorized: (event: IpcMainInvokeEvent) => void;
}): void {
  const handle = <Args extends unknown[], Result>(
    channel: string,
    fn: (...args: Args) => Result | Promise<Result>,
  ) => {
    ipcMain.removeHandler(channel);
    ipcMain.handle(channel, (event, ...args) => {
      deps.assertAuthorized(event);
      return fn(...(args as Args));
    });
  };

  handle(
    V22_IPC_CHANNELS.CREATIVE_TURNAROUND_PROMPT,
    (input: { projectId: string; assetId: string }) => {
      try {
        const ws = deps.projects.openProject(input.projectId);
        const asset = ws.assets.find((a) => a.id === input.assetId);
        if (!asset) return { ok: false, message: "角色/场景资产不存在。" };
        const prompt = buildCharacterTurnaroundPrompt({
          asset,
          stylePreset: ws.project.stylePreset,
        });
        return {
          ok: true,
          assetId: asset.id,
          prompt,
          message: `已生成「${asset.name}」正/侧/背三视图提示词`,
        };
      } catch (err) {
        return {
          ok: false,
          message: `生成三视图提示词失败：${err instanceof Error ? err.message : String(err)}`,
        };
      }
    },
  );

  handle(
    V22_IPC_CHANNELS.CREATIVE_GRID_PROMPT,
    (input: {
      projectId: string;
      episodeId: string;
      startShotId: string;
      layout: GridLayout;
      mode: GridAssignMode;
    }) => {
      const ws = deps.projects.openProject(input.projectId);
      const epShots = ws.shots
        .filter((s) => s.episodeId === input.episodeId)
        .sort((a, b) => a.orderIndex - b.orderIndex);
      const plan = selectSameSceneGridTargets({
        epShots,
        startShotId: input.startShotId,
        layout: input.layout,
        mode: input.mode,
      });
      if (!plan.startShot) {
        return {
          ok: false,
          layout: input.layout,
          cellCount: plan.cellCount,
          prompt: "",
          targetShotIds: [],
          targetLabels: [],
          message: "当前分集暂无镜头。",
        };
      }
      const startShot = plan.startShot;
      const sceneTitle = ws.scenes.find((sc) => sc.id === startShot.sceneId)?.title ?? "";
      const cellNotes =
        input.mode === "multi_shot"
          ? plan.targets.map(
              (t) =>
                `镜${String(t.episodeShotNumber).padStart(2, "0")} ${t.shot.scale}/${t.shot.cameraMove} ${t.shot.visualPrompt.trim() || t.shot.title}`,
            )
          : Array.from({ length: plan.cellCount }, (_, idx) =>
              idx === 0
                ? `${startShot.scale}标准构图`
                : idx === 1
                  ? "微仰/情绪特写构图"
                  : idx === 2
                    ? "过肩/空间纵深构图"
                    : `备选视角构图 #${idx + 1}`,
            );
      const startNum = String(plan.startEpisodeNumber).padStart(2, "0");
      const cleanStartTitle = startShot.title.replace(/^镜\s*\d+\s*[·:：\-—]?\s*/u, "").trim() || startShot.title;
      const built = buildGridKeyframePrompt({
        aspectRatio: ws.project.aspectRatio,
        layout: input.layout,
        shotTitle:
          input.mode === "multi_shot"
            ? `${sceneTitle ? `${sceneTitle} · ` : ""}镜${startNum} 等同场 ${plan.targets.length} 镜`
            : `镜${startNum} · ${cleanStartTitle}`,
        basePrompt: `${ws.project.stylePreset ? `画风：${ws.project.stylePreset}。` : ""}${startShot.visualPrompt.trim() || startShot.title}`,
        cellNotes,
      });
      return {
        ok: true,
        layout: built.layout,
        cellCount: built.cellCount,
        prompt: built.prompt,
        targetShotIds: plan.targetShotIds,
        targetLabels: plan.targetLabels,
        sceneTitle,
        message: `已锁定同场 ${plan.targets.length} 镜并生成 ${built.layout} 宫格提示词`,
      };
    },
  );

  handle(
    V22_IPC_CHANNELS.CREATIVE_SPLIT_GRID_AND_ASSIGN,
    async (input: {
      projectId: string;
      episodeId: string;
      startShotId: string;
      layout: GridLayout;
      mode: GridAssignMode;
      targetShotIds?: string[];
      sourceFilePath?: string;
    }) => {
      let tmpDir: string | null = null;
      try {
        let gridPath = input.sourceFilePath?.trim() || "";
        if (!gridPath) {
          const win = deps.getWindow();
          if (!win) return { ok: false, message: "窗口不可用" };
          const chosen = await dialog.showOpenDialog(win, {
            title: `选择 ${input.layout} 宫格原图（自动切分并分配首帧）`,
            properties: ["openFile"],
            filters: [{ name: "宫格图片", extensions: ["png", "jpg", "jpeg", "webp"] }],
          });
          if (chosen.canceled || !chosen.filePaths[0]) {
            return { ok: false, message: "已取消选择宫格原图" };
          }
          gridPath = chosen.filePaths[0];
        }

        const ws = deps.projects.openProject(input.projectId);
        const epShots = ws.shots
          .filter((s) => s.episodeId === input.episodeId)
          .sort((a, b) => a.orderIndex - b.orderIndex);
        if (epShots.length === 0) return { ok: false, message: "当前分集暂无镜头" };

        tmpDir = mkdtempSync(path.join(tmpdir(), "aivora-grid-split-"));
        const cells = await splitGridImageIntoCells({
          gridImageAbsPath: gridPath,
          layout: input.layout,
          outputDir: tmpDir,
        });

        const plan = resolveGridAssignPlan({
          epShots,
          startShotId: input.startShotId,
          layout: input.layout,
          mode: input.mode,
          cellCount: cells.length,
          lockedTargetShotIds: input.targetShotIds,
        });
        if (plan.assignments.length === 0) {
          return { ok: false, message: "锁定的目标镜头均已不存在，请重新生成宫格提示词后再导入" };
        }

        const assignedShotIds: string[] = [];
        for (const entry of plan.assignments) {
          const cellFile = cells[entry.cellIndex]!;
          deps.projects.importShotTakeFromPath({
            projectId: input.projectId,
            shotId: entry.shot.id,
            kind: "image",
            sourceFilePath: cellFile,
          });
          if (!assignedShotIds.includes(entry.shot.id)) assignedShotIds.push(entry.shot.id);
        }
        const missingNote =
          plan.missingShotIds.length > 0 ? `（跳过已删除的 ${plan.missingShotIds.length} 镜）` : "";

        return {
          ok: true,
          layout: input.layout,
          assignedCount: plan.assignments.length,
          assignedShotIds,
          workspace: deps.projects.openProject(input.projectId),
          message:
            input.mode === "multi_shot"
              ? `已将 ${input.layout} 宫格按锁定镜头 ID 无损切分并分配给同场 ${assignedShotIds.length} 镜${missingNote}`
              : `已将 ${input.layout} 宫格切分为 ${plan.assignments.length} 个候选首帧归入「${plan.assignments[0]!.shot.title}」`,
        };
      } catch (err) {
        return {
          ok: false,
          message: `宫格切分分配失败：${err instanceof Error ? err.message : String(err)}`,
        };
      } finally {
        if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
      }
    },
  );

  handle(V22_IPC_CHANNELS.SKILLS_LIST, (projectId: string) => {
    const projectDir = deps.projects.resolveProjectDir(projectId);
    if (!projectDir) {
      return { skills: [], active: { ...DEFAULT_ACTIVE_SKILLS } };
    }
    return buildSkillSnapshot(projectDir);
  });

  handle(
    V22_IPC_CHANNELS.SKILLS_SAVE,
    (input: { projectId: string; id: string; rawMarkdown: string }) => {
      try {
        const projectDir = deps.projects.resolveProjectDir(input.projectId);
        if (!projectDir) return { ok: false, message: "作品目录不存在" };
        const registry = new SkillMdRegistry(path.join(projectDir, ".aivora", "skills"));
        const saved = registry.saveSkill(input.id, input.rawMarkdown);
        return {
          ok: true,
          skill: saved,
          snapshot: buildSkillSnapshot(projectDir),
          message: `已安全校验并保存创作模板「${saved.name}」`,
        };
      } catch (err) {
        return {
          ok: false,
          message: err instanceof Error ? err.message : String(err),
        };
      }
    },
  );

  handle(
    V22_IPC_CHANNELS.SKILLS_SET_ACTIVE,
    (input: { projectId: string; screenplaySkillId?: string; storyboardSkillId?: string }) => {
      try {
        const projectDir = deps.projects.resolveProjectDir(input.projectId);
        if (!projectDir) return { ok: false, message: "作品目录不存在" };
        const registry = new SkillMdRegistry(path.join(projectDir, ".aivora", "skills"));
        const knownIds = new Set(registry.listSkills().map((s) => s.id));
        const reqScreenplay = input.screenplaySkillId?.trim();
        const reqStoryboard = input.storyboardSkillId?.trim();
        if (reqScreenplay && !knownIds.has(reqScreenplay)) {
          return { ok: false, message: `找不到编剧创作模板「${reqScreenplay}」，请先保存有效模板后再切换` };
        }
        if (reqStoryboard && !knownIds.has(reqStoryboard)) {
          return { ok: false, message: `找不到分镜创作模板「${reqStoryboard}」，请先保存有效模板后再切换` };
        }
        const prev = readActiveSkills(projectDir);
        const next = writeActiveSkills(projectDir, {
          screenplaySkillId: reqScreenplay || prev.screenplaySkillId,
          storyboardSkillId: reqStoryboard || prev.storyboardSkillId,
        });
        return { ok: true, active: next, message: "已切换当前作品默认导演创作模板" };
      } catch (err) {
        return {
          ok: false,
          message: `切换模板失败：${err instanceof Error ? err.message : String(err)}`,
        };
      }
    },
  );

  handle(
    V22_IPC_CHANNELS.MEDIA_AUDIO_WAVEFORM,
    async (input: { projectId: string; mediaPath: string; bins?: number }) => {
      const projectDir = deps.projects.resolveProjectDir(input.projectId);
      if (!projectDir) return { ok: false, peaks: [], durationSec: 0, message: "作品目录不存在" };
      return extractAudioWaveformPeaks({
        projectDir,
        mediaPath: input.mediaPath,
        bins: input.bins,
      });
    },
  );
}
