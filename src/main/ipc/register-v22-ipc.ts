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
      const startIdx = Math.max(0, epShots.findIndex((s) => s.id === input.startShotId));
      const cellCount = input.layout === "3x3" ? 9 : 4;
      const startShot = epShots[startIdx] ?? epShots[0];
      if (!startShot) {
        return {
          ok: false,
          layout: input.layout,
          cellCount,
          prompt: "",
          targetShotIds: [],
          message: "当前分集暂无镜头。",
        };
      }
      const targets =
        input.mode === "multi_shot"
          ? epShots.slice(startIdx, startIdx + cellCount)
          : [startShot];
      const cellNotes =
        input.mode === "multi_shot"
          ? targets.map((s) => `${s.scale}/${s.cameraMove} ${s.visualPrompt.trim() || s.title}`)
          : Array.from({ length: cellCount }, (_, idx) =>
              idx === 0
                ? `${startShot.scale}标准构图`
                : idx === 1
                  ? "微仰/情绪特写构图"
                  : idx === 2
                    ? "过肩/空间纵深构图"
                    : `备选视角构图 #${idx + 1}`,
            );
      const built = buildGridKeyframePrompt({
        aspectRatio: ws.project.aspectRatio,
        layout: input.layout,
        shotTitle:
          input.mode === "multi_shot"
            ? `${startShot.title} 等 ${targets.length} 镜`
            : startShot.title,
        basePrompt: `${ws.project.stylePreset ? `画风：${ws.project.stylePreset}。` : ""}${startShot.visualPrompt.trim() || startShot.title}`,
        cellNotes,
      });
      return {
        ok: true,
        layout: built.layout,
        cellCount: built.cellCount,
        prompt: built.prompt,
        targetShotIds: targets.map((s) => s.id),
        message: `已生成 ${built.layout} 宫格提示词`,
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
        const startIdx = Math.max(0, epShots.findIndex((s) => s.id === input.startShotId));
        const startShot = epShots[startIdx] ?? epShots[0];
        if (!startShot) return { ok: false, message: "当前分集暂无镜头" };

        tmpDir = mkdtempSync(path.join(tmpdir(), "aivora-grid-split-"));
        const cells = await splitGridImageIntoCells({
          gridImageAbsPath: gridPath,
          layout: input.layout,
          outputDir: tmpDir,
        });

        const assignedShotIds: string[] = [];
        if (input.mode === "multi_shot") {
          const targets = epShots.slice(startIdx, startIdx + cells.length);
          for (let i = 0; i < targets.length; i += 1) {
            const shot = targets[i]!;
            const cellFile = cells[i]!;
            deps.projects.importShotTakeFromPath({
              projectId: input.projectId,
              shotId: shot.id,
              kind: "image",
              sourceFilePath: cellFile,
            });
            assignedShotIds.push(shot.id);
          }
        } else {
          for (const cellFile of cells) {
            deps.projects.importShotTakeFromPath({
              projectId: input.projectId,
              shotId: startShot.id,
              kind: "image",
              sourceFilePath: cellFile,
            });
          }
          assignedShotIds.push(startShot.id);
        }

        return {
          ok: true,
          layout: input.layout,
          assignedCount: input.mode === "multi_shot" ? assignedShotIds.length : cells.length,
          assignedShotIds,
          workspace: deps.projects.openProject(input.projectId),
          message:
            input.mode === "multi_shot"
              ? `已将 ${input.layout} 宫格自动无损切分并分配给连续 ${assignedShotIds.length} 个镜头作为首帧`
              : `已将 ${input.layout} 宫格切分为 ${cells.length} 个候选首帧归入「${startShot.title}」`,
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
        const prev = readActiveSkills(projectDir);
        const next = writeActiveSkills(projectDir, {
          screenplaySkillId: input.screenplaySkillId?.trim() || prev.screenplaySkillId,
          storyboardSkillId: input.storyboardSkillId?.trim() || prev.storyboardSkillId,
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
