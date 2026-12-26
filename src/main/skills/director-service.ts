import { proposeDirectorSplit } from "./director-split";
import type { ScreenplayDraftInput } from "../../shared/screenplay-writing";
import { isCreativeBriefOnly } from "../../shared/story-intake";
import type {
  DirectorCharacterResolution,
  DirectorProposalInspectionResult,
  DirectorShotAssistantReply,
  DirectorShotAssistantRequest,
  DirectorUndoRecordStatus,
} from "../../shared/director-v33-types";
import type { DirectorSplitInput, DirectorSplitResult } from "../../shared/director-web-handoff";
import type { ProjectWorkspace } from "../../shared/types/domain";
import type { DirectorProposal } from "../../shared/types/jobs";
import type { ActionPolishProposal, ScreenwriterOutlineProposal, ScriptReviewReport } from "../../shared/types/story-pipeline";
import type { OAuthManager } from "../auth/auth-manager";
import { runBudgetedTextModelCall, type BudgetedTextCallResult } from "../jobs/paid-text-service";
import type { GlobalConfigStore } from "../storage/global-store";
import { getLatestDirectorUndoToken } from "../storage/project-maintenance";
import type { ProjectStore } from "../storage/project-store";
import { runActionPolishProposal } from "./action-polish";

import {
  applyDirectorProposalToDb,
  applyScreenwriterOutlineToDb,
  inspectDirectorUndoStatus,
  migrateLegacyDirectorUndoToReadOnly,
  undoDirectorApplyInDb,
  type ApplyDirectorResult,
} from "./director-apply";
import { runDirectorShotFeedbackAssist } from "./director-feedback-assist";
import { inspectDirectorProposalInDb } from "./director-inspect-proposal";

import { runPerformanceSheetProposal } from "./performance-sheet";

import { runScreenplayDraft } from "./screenplay-draft-service";
import { buildScreenwriterOutline } from "./screenwriter-outline";
import { reviewWorkspaceEpisode } from "./script-reviewer";

import { AntigravityDirector } from "./antigravity-director";
import { DirectorWebHandoff } from "./director-web-handoff";

export class DirectorService {
  private readonly webHandoff = new DirectorWebHandoff();
  private readonly antigravity = new AntigravityDirector();
  private readonly activeSceneRuns = new Set<string>();

  isSceneRunActive(projectId: string, episodeId: string): boolean {
    return this.activeSceneRuns.has(`${projectId}:${episodeId}`);
  }
  constructor(
    private readonly projects: ProjectStore,
    private readonly globalConfig: GlobalConfigStore,
    private readonly oauth: OAuthManager,
    private readonly fetcher: typeof fetch = fetch,
  ) {}

  getLatestUndoToken(projectId: string, episodeId: string): string | null {
    return this.projects.withProjectDb(projectId, (db) =>
      getLatestDirectorUndoToken(db, episodeId),
    );
  }

  /**
   * Step 1 (`screenwriter-outline@1.0.0`): Pre-splits a long novel or episode text
   * into ordered episodes & scenes with exact paragraph spans and canonical cast/scene bible.
   */
  proposeScreenwriterOutline(input: {
    projectId: string;
    rawText: string;
    defaultTitle?: string;
    episodeId?: string;
  }): { ok: boolean; outline?: ScreenwriterOutlineProposal; message: string } {
    const ws = this.projects.openProject(input.projectId);
    if (!input.rawText.trim()) {
      return { ok: false, message: "请先粘贴小说原文或剧本正文" };
    }
    const ep = ws.episodes.find(
      (item) => item.id === input.episodeId && item.scriptText === input.rawText,
    );
    if (ep?.contentMode === "idea" || (ep?.contentMode !== "script" && isCreativeBriefOnly(input.rawText))) {
      return { ok: false, message: "这是创意要求，请先在「从创意写剧本」里生成正文。" };
    }
    const outline = buildScreenwriterOutline({
      rawText: input.rawText,
      defaultTitle: input.defaultTitle,
      existingAssets: ws.assets,
    });
    return {
      ok: true,
      outline,
      message: `编剧预分场已就绪：${outline.skillTrace.outputSummary}`,
    };
  }

  applyScreenwriterOutline(input: {
    projectId: string;
    outline: ScreenwriterOutlineProposal;
    replaceEmptyFirstEpisode?: boolean;
    replaceEpisodeId?: string | null;
    expectedScriptText?: string;
  }): { ok: boolean; workspace?: ProjectWorkspace; createdEpisodeIds: string[]; message: string } {
    return applyScreenwriterOutlineToDb(this.projects, input);
  }

  private async runConfiguredTextModel(input: {
    projectId: string;
    shotId?: string | null;
    purpose: string;
    systemPrompt: string;
    userPrompt: string;
    maxOutputTokens?: number;
    beforeDispatch?: () => void;
    onReserved?: (ledgerId: string) => void;
  }): Promise<BudgetedTextCallResult> {
    return runBudgetedTextModelCall(
      {
        projects: this.projects,
        globalConfig: this.globalConfig,
        oauth: this.oauth,
        fetcher: this.fetcher,
      },
      input,
    );
  }

  proposeScreenplayDraft(input: ScreenplayDraftInput) {
    return runScreenplayDraft(this.projects, (request) => this.runConfiguredTextModel(request), input);
  }

  /**
   * 3-Step Lightweight Chain (`分集编剧 → 导演分镜 → 原文审片`):
   * Runs per-scene generation for long episodes so 40-shot single-scene failures never wipe out a chapter.
   */
  async proposeSplit(input: DirectorSplitInput): Promise<DirectorSplitResult> {
    return proposeDirectorSplit({
      antigravity: this.antigravity, projects: this.projects, webHandoff: this.webHandoff,
      globalConfig: this.globalConfig, activeSceneRuns: this.activeSceneRuns,
      runConfiguredTextModel: (request) => this.runConfiguredTextModel(request),
    }, input);
  }

  inspectProposal(input: {
    projectId: string;
    episodeId: string;
    proposal: DirectorProposal;
    characterResolutions?: Record<string, DirectorCharacterResolution>;
  }): DirectorProposalInspectionResult {
    return inspectDirectorProposalInDb(this.projects, input);
  }

  inspectUndoStatus(projectId: string, episodeId: string): DirectorUndoRecordStatus {
    return inspectDirectorUndoStatus(this.projects, projectId, episodeId);
  }

  migrateLegacyUndo(input: {
    projectId: string;
    episodeId: string;
    undoToken?: string | null;
  }): { ok: boolean; status: DirectorUndoRecordStatus; message: string } {
    return migrateLegacyDirectorUndoToReadOnly(this.projects, input);
  }

  applyProposal(input: {
    projectId: string;
    episodeId: string;
    proposal: DirectorProposal;
    allowIncompleteEnding?: boolean;
    allowDialogueAdaptation?: boolean;
    allowNormalizations?: boolean;
    shotFieldChoices?: Record<string, "keep" | "proposal">;
    characterResolutions?: Record<string, DirectorCharacterResolution>;
  }): ApplyDirectorResult {
    return applyDirectorProposalToDb(this.projects, input);
  }

  async runShotFeedbackAssist(
    input: DirectorShotAssistantRequest,
  ): Promise<DirectorShotAssistantReply> {
    return runDirectorShotFeedbackAssist(input, {
      projects: this.projects,
      globalConfig: this.globalConfig,
      oauth: this.oauth,
      fetcher: this.fetcher,
      runTextModel: (req) => this.runConfiguredTextModel(req),
    });
  }

  undoApply(input: {
    projectId: string;
    undoToken: string;
  }): { ok: boolean; workspace?: ProjectWorkspace; message: string } {
    return undoDirectorApplyInDb(this.projects, input);
  }

  reviewEpisode(input: {
    projectId: string;
    episodeId: string;
    softTargetShotsPerScene?: number;
  }): { ok: boolean; report?: ScriptReviewReport; message: string } {
    try {
      const ws = this.projects.openProject(input.projectId);
      const report = reviewWorkspaceEpisode({
        workspace: ws,
        episodeId: input.episodeId,
        softTargetShotsPerScene: input.softTargetShotsPerScene,
      });
      return { ok: true, report, message: report.summary };
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : "原文审片失败" };
    }
  }

  /**
   * On-demand single-shot action refinement (proposal-only, never mutates shot without confirmation).
   */
  async proposeActionPolish(input: {
    projectId: string;
    shotId: string;
  }): Promise<{ ok: boolean; proposal?: ActionPolishProposal; message: string }> {
    return runActionPolishProposal({
      workspace: this.projects.openProject(input.projectId),
      shotId: input.shotId,
      modelCenter: this.globalConfig.getSnapshot(),
      runTextModel: (req) => this.runConfiguredTextModel(req),
    });
  }

  async proposePerformanceSheet(input: {
    projectId: string;
    shotId: string;
    profile?: import("../../shared/types/performance-sheet").PerformanceProfile;
  }) {
    const workspace = this.projects.openProject(input.projectId);
    return runPerformanceSheetProposal({
      currentWorkspace: () => this.projects.openProject(input.projectId),
      workspace,
      shotId: input.shotId,
      profile: input.profile,
      hasScriptRouting: Boolean(this.globalConfig.getSnapshot().routing.script),
      runTextModel: (req) => this.runConfiguredTextModel(req),
    });
  }
}
