import { assertOutboundRights } from "../storage/outbound-rights";
import path from "node:path";
import { z } from "zod";
import { evaluateEpisodePreGenQc } from "../../shared/pregen-qc";
import {
  AmbiencePresetSchema,
  SeamSfxKindSchema,
  ShotActionSfxSchema,
  ShotOverlayCardSchema,
  ShotSeamTypeSchema,
} from "../../shared/types/domain";
import { SkillMdRegistry } from "../skills/skill-md-registry";
import type { ProjectStore } from "../storage/project-store";
import { proposeMcpChange } from "./mcp-change-review";
import { listMcpSharedAssets, proposeMcpSharedImport } from "./mcp-shared-review";

export type McpToolDefinition = {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
};

export const MCP_TOOL_DEFINITIONS: ReadonlyArray<McpToolDefinition> = [
  {
    name: "list_projects",
    description: "List the one project authorized for this session.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "get_project_summary",
    description: "Inspect a project's episodes, scenes, shots, assets, ambience, and overlays.",
    inputSchema: {
      type: "object",
      properties: { projectId: { type: "string" } },
      required: ["projectId"],
      additionalProperties: false,
    },
  },
  {
    name: "run_pregen_qc",
    description: "Run deterministic 0-token Pre-Gen Anti-Crash QC on an episode.",
    inputSchema: {
      type: "object",
      properties: { projectId: { type: "string" }, episodeId: { type: "string" } },
      required: ["projectId"],
      additionalProperties: false,
    },
  },
  {
    name: "update_shot_edit",
    description:
      "Propose a non-destructive shot edit (trim, seam transition, J/L-cut, seam SFX, action SFX, subtitle, or 2D overlay card) for desktop review.",
    inputSchema: {
      type: "object",
      properties: {
        projectId: { type: "string" },
        shotId: { type: "string" },
        trimInSec: { type: "number" },
        trimOutSec: { type: "number" },
        seamTransitionType: { type: "string", enum: ["cut", "tail_match", "dissolve", "dip_to_black"] },
        seamTransitionSec: { type: "number" },
        audioJcutSec: { type: "number" },
        seamSfxType: { type: "string", enum: ["none", "whoosh", "hit", "riser", "chime"] },
        subtitle: { type: "string" },
        actionSfxCues: { type: "array" },
        overlayCard: { type: ["object", "null"] },
      },
      required: ["projectId", "shotId"],
      additionalProperties: false,
    },
  },
  {
    name: "update_episode_soundscape",
    description:
      "Propose an episode ambient bed preset (rain_night, night_wind, ancient_street, indoor_room, tension_drone, none) and volume for review.",
    inputSchema: {
      type: "object",
      properties: {
        projectId: { type: "string" },
        episodeId: { type: "string" },
        ambiencePreset: { type: "string" },
        ambienceVolumeDb: { type: "number" },
      },
      required: ["projectId", "episodeId", "ambiencePreset"],
      additionalProperties: false,
    },
  },
  {
    name: "list_shared_assets",
    description: "List locked character/scene/prop assets in the cross-project workspace shared library when authorized.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "import_shared_asset_to_project",
    description: "Propose pulling a shared character/scene/prop asset from the workspace library into a target project.",
    inputSchema: {
      type: "object",
      properties: {
        projectId: { type: "string" },
        sharedAssetId: { type: "string" },
        targetName: { type: "string" },
      },
      required: ["projectId", "sharedAssetId"],
      additionalProperties: false,
    },
  },
  {
    name: "list_skill_templates",
    description: "List built-in short-drama track SKILL.md director templates and project custom templates.",
    inputSchema: {
      type: "object",
      properties: { projectId: { type: "string" } },
      required: ["projectId"],
      additionalProperties: false,
    },
  },
];

export function isMcpLibraryTool(name: string): boolean {
  return name === "list_shared_assets" || name === "import_shared_asset_to_project";
}

const McpUpdateShotSchema = z
  .object({
    projectId: z.string().min(1),
    shotId: z.string().min(1),
    trimInSec: z.number().min(0).max(60).optional(),
    trimOutSec: z.number().min(0).max(60).optional(),
    seamTransitionType: ShotSeamTypeSchema.optional(),
    seamTransitionSec: z.number().min(0.3).max(0.8).optional(),
    audioJcutSec: z.number().min(-0.8).max(0.8).optional(),
    seamSfxType: SeamSfxKindSchema.optional(),
    subtitle: z.string().max(400).optional(),
    actionSfxCues: z.array(ShotActionSfxSchema.strict()).max(8).optional(),
    overlayCard: ShotOverlayCardSchema.strict().nullable().optional(),
  })
  .strict();

const McpSoundscapeSchema = z
  .object({
    projectId: z.string().min(1),
    episodeId: z.string().min(1),
    ambiencePreset: AmbiencePresetSchema,
    ambienceVolumeDb: z.number().min(-42).max(-6).default(-26),
  })
  .strict();

export type JsonRpcRequest = {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
};

export type JsonRpcResponse = {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string };
};

export function executeMcpToolCall(deps: {
  projects: ProjectStore;
  authorizedProjectId: string;
  sessionId: string;
  allowSharedLibrary?: boolean;
  toolName: string;
  args: Record<string, unknown>;
}): { ok: boolean; payload: unknown; summary: string } {
  const { projects, authorizedProjectId, sessionId, allowSharedLibrary, toolName, args } = deps;
  if (!authorizedProjectId || !sessionId) {
    throw new Error("请先选择作品并授权本次 MCP 会话。");
  }
  if (isMcpLibraryTool(toolName) && allowSharedLibrary !== true) {
    throw new Error("作者尚未允许本会话读取共享素材库。");
  }
  if (toolName !== "list_projects" && toolName !== "list_shared_assets" && args.projectId !== authorizedProjectId) {
    throw new Error("本次 MCP 会话只允许访问启动时选定的作品。");
  }

  if ((toolName === "list_projects" || toolName === "list_shared_assets") && Object.keys(args).length)
    throw new Error("本次 MCP 会话只允许访问启动时选定的作品。");
  projects.withProjectDb(authorizedProjectId, db => assertOutboundRights(db, authorizedProjectId, {
    kinds: toolName === "list_skill_templates" ? ["text", "template"] : ["text"],
  }));
  if (toolName === "list_projects") {
    const list = projects
      .listProjects()
      .filter((p) => p.id === authorizedProjectId)
      .map((p) => ({
        id: p.id,
        name: p.name,
        aspectRatio: p.aspectRatio,
        stylePreset: p.stylePreset,
        episodeCount: p.episodeCount,
        shotCount: p.shotCount,
        updatedAt: p.updatedAt,
      }));
    return { ok: true, payload: { projects: list }, summary: `列出 ${list.length} 个作品` };
  }

  if (toolName === "get_project_summary") {
    const projectId = z.string().min(1).parse(args.projectId);
    const ws = projects.openProject(projectId);
    projects.withProjectDb(projectId, db => assertOutboundRights(db, projectId, {
      kinds: ["text"], assetIds: ws.assets.map(asset => asset.id),
    }));
    const summary = {
      project: {
        id: ws.project.id,
        name: ws.project.name,
        aspectRatio: ws.project.aspectRatio,
        stylePreset: ws.project.stylePreset,
        subtitleStyle: ws.project.subtitleStyle,
      },
      episodes: ws.episodes.map((e) => ({
        id: e.id,
        title: e.title,
        ambiencePreset: e.ambiencePreset ?? "none",
        ambienceVolumeDb: e.ambienceVolumeDb ?? -26,
        bgmCueCount: e.bgmCues?.length ?? 0,
      })),
      assets: ws.assets.map((a) => ({
        id: a.id,
        kind: a.kind,
        name: a.name,
        lockedRef: a.lockedRef,
        hasVoice: Boolean(a.voiceId),
      })),
      shots: ws.shots.map((s) => ({
        id: s.id,
        episodeId: s.episodeId,
        orderIndex: s.orderIndex,
        title: s.title,
        scale: s.scale,
        cameraMove: s.cameraMove,
        durationSec: s.durationSec,
        trimInSec: s.trimInSec,
        trimOutSec: s.trimOutSec,
        seamTransitionType: s.seamTransitionType ?? "cut",
        seamSfxType: s.seamSfxType ?? "none",
        actionSfxCount: s.actionSfxCues?.length ?? 0,
        overlayPreset: s.overlayCard?.preset ?? null,
        subtitle: s.subtitle,
      })),
    };
    return { ok: true, payload: summary, summary: `读取授权作品（${ws.shots.length} 镜）` };
  }

  if (toolName === "run_pregen_qc") {
    const projectId = z.string().min(1).parse(args.projectId);
    const episodeId = typeof args.episodeId === "string" ? args.episodeId : null;
    const ws = projects.openProject(projectId);
    const target = episodeId ?? ws.episodes[0]?.id;
    if (!target || !ws.episodes.some(e => e.id === target)) throw Error("分集不属于当前作品。");
    // QC can name references matched in shot titles and visual prompts.
    const texts = ws.shots.filter(s => s.episodeId === target).map(s => s.title + " " + s.visualPrompt);
    const assetIds = ws.assets.filter(a => a.name.trim().length >= 2 &&
      texts.some(text => text.includes(a.name.trim()))).map(a => a.id);
    projects.withProjectDb(projectId, db => assertOutboundRights(db, projectId, { kinds: ["text"], assetIds }));
    const report = evaluateEpisodePreGenQc(ws, target);
    return { ok: true, payload: report, summary: `体检完成：${report.warnCount} 预警 / ${report.infoCount} 建议` };
  }

  if (toolName === "update_shot_edit") {
    const parsed = McpUpdateShotSchema.parse(args);
    const proposal = proposeMcpChange(projects, parsed.projectId, sessionId, "shot", parsed);
    return {
      ok: true,
      payload: proposal,
      summary: "已提交镜头变更预览，等待作品作者确认",
    };
  }

  if (toolName === "update_episode_soundscape") {
    const parsed = McpSoundscapeSchema.parse(args);
    const proposal = proposeMcpChange(projects, parsed.projectId, sessionId, "soundscape", parsed);
    return {
      ok: true,
      payload: proposal,
      summary: "已提交环境声变更预览，等待作品作者确认",
    };
  }

  if (toolName === "list_shared_assets") {
    return {
      ok: true,
      payload: { items: listMcpSharedAssets(projects) },
      summary: "读取作者授权的共享库名称和摘要",
    };
  }

  if (toolName === "import_shared_asset_to_project") {
    const parsed = z
      .object({
        projectId: z.string().min(1),
        sharedAssetId: z.string().min(1),
        targetName: z.string().trim().min(1).max(80).optional(),
      })
      .strict()
      .parse(args);
    const proposal = proposeMcpSharedImport(
      projects,
      parsed.projectId,
      sessionId,
      parsed.sharedAssetId,
      parsed.targetName,
    );
    return {
      ok: true,
      payload: { id: proposal.id, status: proposal.status, kind: proposal.kind },
      summary: "已提交共享素材导入预览，等待作品作者确认",
    };
  }

  if (toolName === "list_skill_templates") {
    const projectId = z.string().min(1).parse(args.projectId);
    const projectDir = projects.resolveProjectDir(projectId);
    if (!projectDir) throw new Error("找不到指定作品目录");
    const reg = new SkillMdRegistry(path.join(projectDir, ".aivora", "skills"));
    const skills = reg.listSkills().map((s) => ({
      id: s.id,
      name: s.name,
      stage: s.stage,
      version: s.version,
      isDefault: s.isDefault,
    }));
    return { ok: true, payload: { skills }, summary: `列出 ${skills.length} 套 SKILL 模板` };
  }

  throw new Error(`工具「${toolName}」不在受控白名单内`);
}
