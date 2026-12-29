import type { DirectorNormalizationItem } from "../../shared/director-v33-types";
import type { DirectorProposal } from "../../shared/types/jobs";
import type { V33DirectorDesktopApi } from "../../shared/types/v33-director-ipc";

function parsePreviewNormalizations(proposal: DirectorProposal): DirectorNormalizationItem[] {
  const items: DirectorNormalizationItem[] = [];
  let flatShotIndex = 0;
  for (const scene of proposal.scenes) {
    for (const shot of scene.shots) {
      for (const raw of shot.normalizationWarnings ?? []) {
        const match = raw.match(/^([^：:]+)[：:]\s*(.+?)\s*→\s*(.+?)(?:（([^）]+)）)?$/);
        items.push({
          flatShotIndex,
          sceneTitle: scene.title,
          shotTitle: shot.title,
          fieldLabel: match?.[1]?.trim() ?? "镜头参数",
          originalValue: match?.[2]?.trim() ?? "原始建议",
          replacementValue: match?.[3]?.trim() ?? "系统默认值",
          reason: match?.[4]?.trim() ?? raw,
          raw,
        });
      }
      flatShotIndex += 1;
    }
  }
  return items;
}

/** Browser / happy-dom preview stubs for v3.3 Director area methods (desktop-only actions should reject or return safe empty results). */
export function createV33DirectorPreviewApi(): V33DirectorDesktopApi {
  return {
    referenceStudy: async () => ({ state: "error", message: "请在桌面端进行本机拉片。" }),
    directorInspectProposal: async ({ proposal }) => ({
      ok: true,
      scriptChanged: false,
      merge: {
        dependencyChanged: false,
        hasTrustedBaseline: true,
        mergeError: null,
        conflicts: [],
        preservedAuthorEdits: [],
      },
      normalizations: parsePreviewNormalizations(proposal),
      characterIssues: [],
      characterValidationPassed: true,
      characterValidationError: null,
      dialogueStatus: {
        hasWrongSpeaker: false,
        hasAdaptationsNeedingApproval: false,
        hasInvalidatedApprovals: false,
        items: [],
      },
      message: "浏览器预览模式：已完成本地规范化检查",
    }),
    directorApplyProposalV33: async ({ proposal, allowNormalizations }) => {
      const norms = parsePreviewNormalizations(proposal);
      if (norms.length > 0 && !allowNormalizations) {
        return {
          ok: false,
          message: "镜头建议含不支持的参数，请先检查原值和替代值并明确确认。",
        };
      }
      return {
        ok: false,
        message: "请在桌面端采纳拆镜提案（含字段冲突、角色消歧与撤销快照持久化）。",
      };
    },
    directorInspectUndoStatusV33: async () => ({
      status: "none",
      undoToken: null,
      canUndo: false,
      canMigrateToReadOnly: false,
      message: "浏览器预览模式无本地撤销快照。",
      readonlyArchive: null,
    }),
    directorMigrateLegacyUndoV33: async () => ({
      ok: false,
      status: {
        status: "none",
        undoToken: null,
        canUndo: false,
        canMigrateToReadOnly: false,
        message: "请在桌面端迁移旧撤销记录。",
        readonlyArchive: null,
      },
      message: "请在桌面端迁移旧撤销记录。",
    }),
    directorPrepareRepairSheetV33: async () => ({ ok: false, message: "请在桌面端生成返修拼图。" }),
    directorAskShotAssistantV33: async () => ({
      ok: false,
      message: "请在桌面端连接剧本模型后使用镜头问答助手。",
    }),
    directorListShotAssistantTurnsV33: async () => [],
    directorAcceptShotAssistantProposalV33: async () => ({
      ok: false,
      message: "请在桌面端采纳镜头可选提案。",
    }),
    directorListShotAssistantAttemptsV33: async () => [],
    directorAckShotAssistantNoChargeV33: async () => ({
      ok: false,
      message: "请在桌面端登记核对状态。",
    }),
  };
}
