import { isEpisodeFrozen } from "../../shared/rework-impact";
import { sha256FileSyncChunked } from "./cas-file";
import { sanitizeAnnotations } from "./feedback-annotations";
import type { ShotFeedback, ShotFeedbackInput } from "../../shared/types/shot-feedback";
export type { ShotFeedback, ShotFeedbackInput } from "../../shared/types/shot-feedback";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import {
  buildDirectorAssistantHistory as feedbackConversationHistory,
  buildDirectorShotAssistantContext as buildShotFeedbackContext,
  type DirectorFeedbackNote,
  repairTakeFromContext,
} from "../../shared/director-assistant-context";
import { hashConfinedFile } from "../jobs/locked-media-integrity";
import { resolveActiveVisualTake, resolveConfirmedFirstFrameTake, resolvePreviewVisualTake } from "../../shared/media-selection";
import { previewTimelineSnapshotKey } from "../../shared/preview-timeline";
import type { RouteBinding } from "../../shared/types/provider";
import type { ActionPolishProposal } from "../../shared/types/story-pipeline";
import { resolveConfinedMediaPath } from "../media/media-protocol";
import type { ProjectStore } from "./project-store";
import { takeSelectionSnapshot } from "../../shared/take-selection-history";
import type { ProjectWorkspace, Shot } from "../../shared/types/domain";
import { restoreVideoSelectionSnapshot } from "./take-selection-history";
import { readShotByIdFromDb } from "./project-reader";
import { selectTakeInDb, updateShotInDb } from "./shot-mutations";
import { keepApprovedPrefix } from "../skills/repair-prefix";
import { buildRepairDraft, verifyRepairFile, writeRepairDraft } from "./shot-feedback-repair";

export type SimpleShotFeedbackInput = {
  projectId: string;
  episodeId: string;
  shotId: string;
  note: string;
  authorRole?: string;
};

export type ShotFeedbackAiTurn = {
  undoState?: { before: Shot; after: Shot };
  adoptedCandidateId?: string;
  id: string;
  projectId: string;
  shotId: string;
  parentId: string | null;
  feedbackId: string | null;
  question: string;
  approvedContext: string;
  attachedFrame?: { takeId: string; mediaSha256: string; versionNumber: number };
  retainedBeatCount?: number;
  attachedRepairSheet?: import("../../shared/director-v33-types").RepairSheetEvidence;
  approvedConnection: string;
  approvedRoute: RouteBinding;
  proposal: (ActionPolishProposal & { feedbackTurnId?: string }) | null;
  answer?: string;
  rawResponse: string;
  ledgerId: string | null;
  costStatus: "unknown";
  createdAt: string;
  acceptedAt: string | null;
};

export type ShotFeedbackAiAttempt = {
  id: string;
  projectId: string;
  shotId: string;
  status: string;
  turnId: string | null;
  createdAt: string;
  updatedAt: string;
  request: {
    feedback: string;
    approvedConnection: string;
    approvedRoute: RouteBinding;
  };
};

export { feedbackConversationHistory, buildShotFeedbackContext };

export async function saveShotFeedback(
  projects: ProjectStore,
  input: ShotFeedbackInput | SimpleShotFeedbackInput,
): Promise<ShotFeedback> {
  const isStrict = "expectedEpisodeDigest" in input;
  const rawText = isStrict ? input.text : input.note;
  const text = rawText?.trim();
  if (!text || text.length > 4000) {
    throw new Error("请输入不超过 4000 字的镜头意见。");
  }
  const episodeTimeSec = isStrict ? input.episodeTimeSec : null;
  const sourceTimeSec = isStrict ? input.sourceTimeSec : null;
  for (const time of [episodeTimeSec, sourceTimeSec]) {
    if (time !== null && (!Number.isFinite(time) || time < 0)) {
      throw new Error("意见时间无效。");
    }
  }

  const workspace = projects.openProject(input.projectId);
  const shot = workspace.shots.find((s) => s.id === input.shotId);
  if (!shot) {
    throw new Error("镜头不存在。");
  }
  if (shot.locked || isEpisodeFrozen(workspace, shot.episodeId)) throw new Error("镜头或分集已冻结，批注仅供查看。");
  if (!isStrict && input.episodeId && shot.episodeId !== input.episodeId) {
    throw new Error("镜头不属于指定分集。");
  }

  const shots = workspace.shots
    .filter((s) => s.episodeId === shot.episodeId)
    .sort((a, b) => a.orderIndex - b.orderIndex);
  const index = shots.findIndex((s) => s.id === shot.id);
  const take = resolvePreviewVisualTake(shot, workspace.takes);
  const episodeDigest = previewTimelineSnapshotKey(workspace, shot.episodeId);

  if (
    isStrict &&
    (input.expectedEpisodeDigest !== episodeDigest || input.expectedTakeId !== (take?.id ?? null))
  ) {
    throw new Error("镜头或分集版本已变化，请重新定位并填写意见。");
  }

  let actualMediaSha256: string | null = null;
  if (take) {
    const mediaPath = resolveConfinedMediaPath(workspace.dirPath, take.mediaPath);
    if (mediaPath) {
      try {
        const hash = createHash("sha256");
        for await (const chunk of createReadStream(mediaPath)) hash.update(chunk);
        actualMediaSha256 = hash.digest("hex");
      } catch {
        // missing or unreadable source remains unknown
      }
    }
  }

  if (isStrict && take?.mediaSha256 && actualMediaSha256 !== take.mediaSha256) {
    throw new Error("画面素材已变化或不可读取，请重新检查后记录意见。");
  }

  const latest = projects.openProject(input.projectId);
  if (latest.dirPath !== workspace.dirPath || isEpisodeFrozen(latest, shot.episodeId) ||
      previewTimelineSnapshotKey(latest, shot.episodeId) !== episodeDigest) {
    throw new Error("镜头或分集版本已变化，请重新定位并填写意见。");
  }

  const record: ShotFeedback = {
    status: "open", annotations: isStrict ? sanitizeAnnotations(input.annotations) : undefined,
    expectedEpisodeDigest: isStrict ? input.expectedEpisodeDigest : episodeDigest,
    expectedTakeId: isStrict ? input.expectedTakeId : (take?.id ?? null),
    projectId: input.projectId,
    shotId: shot.id,
    text,
    episodeTimeSec,
    sourceTimeSec,
    id: `feedback_${randomUUID()}`,
    episodeId: shot.episodeId,
    takeId: take?.id ?? null,
    mediaSha256: actualMediaSha256,
    previousShotId: shots[index - 1]?.id ?? null,
    nextShotId: shots[index + 1]?.id ?? null,
    episodeDigest,
    createdAt: new Date().toISOString(),
    ...(!isStrict && input.authorRole ? { authorRole: input.authorRole } : {}),
  };

  projects.withProjectDb(input.projectId, (db) =>
    db.run(
      `INSERT INTO shot_feedback (id, project_id, shot_id, episode_id, record_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      record.id,
      record.projectId,
      record.shotId,
      record.episodeId,
      JSON.stringify(record),
      record.createdAt,
    ),
  );
  return record;
}

export function listShotFeedback(
  projects: ProjectStore,
  projectId: string,
  shotId: string,
): ShotFeedback[] {
  return projects.withProjectDb(projectId, (db) =>
    db
      .all<{ record_json: string }>(
        "SELECT record_json FROM shot_feedback WHERE project_id = ? AND shot_id = ? ORDER BY created_at, id",
        projectId,
        shotId,
      )
      .map((row) => ({
        ...(JSON.parse(row.record_json) as ShotFeedback),
        projectId,
      })),
  );
}

/** Re-read the one selected record for preview, dispatch, comparison and adoption. */
export function linkedShotFeedbackContext(
  projects: ProjectStore,
  workspace: ProjectWorkspace,
  shotId: string,
  { feedbackId, question, candidateTakeId }: {
    feedbackId?: string | null; question?: string; candidateTakeId?: string;
  },
) {
  const target = workspace.shots.find(s => s.id === shotId);
  if (!target) throw new Error("镜头不存在");
  const ordered = workspace.shots.filter(s => s.episodeId === target.episodeId).sort((a, b) => a.orderIndex - b.orderIndex);
  const index = ordered.findIndex(s => s.id === shotId);
  for (const shot of ordered.slice(Math.max(0, index - 1), index + 2)) {
    const selected = resolveActiveVisualTake(shot, workspace.takes);
    if (selected?.mediaSha256 && hashConfinedFile(workspace.dirPath, selected.mediaPath) !== selected.mediaSha256) {
      throw new Error("镜头或相邻镜已选素材与记录摘要不一致，请重新核对后确认。");
    }
  }
  if (!feedbackId) return buildShotFeedbackContext(workspace, shotId, candidateTakeId);
  const note = listShotFeedback(projects, workspace.project.id, shotId).find(item => item.id === feedbackId);
  const take = resolvePreviewVisualTake(target, workspace.takes);
  if (!note || note.shotId !== shotId || note.episodeId !== target.episodeId ||
      (question !== undefined && note.text !== question) || note.takeId !== (take?.id ?? null)) {
    throw new Error("批注或目标镜头已变化，请重新选择。");
  }
  if (candidateTakeId !== undefined && candidateTakeId !== note.takeId)
    throw new Error("请在原版本使用这条批注。");
  if (note.annotations?.length || note.episodeTimeSec != null || note.sourceTimeSec != null) {
    const source = take?.mediaPath && resolveConfinedMediaPath(workspace.dirPath, take.mediaPath);
    if (note.projectId !== workspace.project.id || note.expectedEpisodeDigest !== note.episodeDigest ||
        note.episodeDigest !== previewTimelineSnapshotKey(workspace, target.episodeId) ||
        note.expectedTakeId !== note.takeId || (!take && note.annotations?.length) ||
        (take && (!take.mediaSha256 || note.mediaSha256 !== take.mediaSha256 ||
          !source || sha256FileSyncChunked(source) !== take.mediaSha256))) {
      throw new Error("圈注与当前画面版本不一致，请重新选择。");
    }
    for (const time of [note.sourceTimeSec, note.episodeTimeSec]) {
      if (time !== null && (!Number.isFinite(time) || time < 0)) throw new Error("圈注时间无效。");
    }
    // Validate, but compare the exact stored values. Re-rounding could hide a change after approval.
    sanitizeAnnotations(note.annotations);
  }
  return buildShotFeedbackContext(workspace, shotId, candidateTakeId, note);
}

export function listShotFeedbackAiTurns(
  projects: ProjectStore,
  projectId: string,
  shotId: string,
): ShotFeedbackAiTurn[] {
  return projects.withProjectDb(projectId, (db) =>
    db
      .all<{ record_json: string; accepted_at: string | null }>(
        "SELECT record_json, accepted_at FROM shot_feedback_ai_turns WHERE project_id = ? AND shot_id = ? ORDER BY created_at, id",
        projectId,
        shotId,
      )
      .map((row) => ({
        ...(JSON.parse(row.record_json) as ShotFeedbackAiTurn),
        acceptedAt: row.accepted_at,
      })),
  );
}

export function saveShotFeedbackAiTurn(
  projects: ProjectStore,
  input: Omit<ShotFeedbackAiTurn, "id" | "createdAt" | "acceptedAt">,
): ShotFeedbackAiTurn {
  const turn: ShotFeedbackAiTurn = {
    ...input,
    id: `feedback_ai_${randomUUID()}`,
    createdAt: new Date().toISOString(),
    acceptedAt: null,
  };
  if (turn.proposal) turn.proposal.feedbackTurnId = turn.id;
  projects.withProjectDb(input.projectId, (db) =>
    db.transaction(() => {
      if (input.feedbackId) {
        const found = db.get<{ record_json: string }>(
          "SELECT record_json FROM shot_feedback WHERE id = ? AND project_id = ? AND shot_id = ?",
          input.feedbackId,
          input.projectId,
          input.shotId,
        );
        if (!found || (JSON.parse(found.record_json) as { text?: string }).text !== input.question) {
          throw new Error("所选意见已变化，请重新选择。");
        }
      }
      if (input.parentId) {
        feedbackConversationHistory(
          listShotFeedbackAiTurns(projects, input.projectId, input.shotId),
          input.parentId,
        );
      }
      db.run(
        `INSERT INTO shot_feedback_ai_turns (id, project_id, shot_id, parent_id, feedback_id, record_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        turn.id,
        turn.projectId,
        turn.shotId,
        turn.parentId,
        turn.feedbackId,
        JSON.stringify(turn),
        turn.createdAt,
      );
    }),
  );
  return turn;
}

type TurnKey = { projectId: string; shotId: string; turnId: string };

function undoProposal(projects: ProjectStore, input: TurnKey, turn: ShotFeedbackAiTurn) {
  const state = turn.undoState;
  if (!state) throw new Error("此记录没有可恢复的快照。");
  const { before, after } = state;
  projects.withProjectDb(input.projectId, db => {
    const current = readShotByIdFromDb(db, input.shotId);
    if (!current || before.id !== input.shotId || JSON.stringify(current) !== JSON.stringify(after))
      throw new Error("采纳后镜头已变化，无法覆盖后续编辑。");
    if (repairTakeFromContext(turn.approvedContext)) {
      writeRepairDraft(db, input.projectId, current, before);
    } else {
      if (turn.adoptedCandidateId) restoreVideoSelectionSnapshot(projects, {
        projectId: input.projectId, shotId: input.shotId,
        expected: takeSelectionSnapshot(after), target: takeSelectionSnapshot(before),
      });
      const { visualPrompt, scale, cameraMove, durationSec, trimInSec, trimOutSec, keyBeat, keyBeatReason,
        speechOffsetSec, speechTrimEndSec, subtitleAlignmentStatus } = before;
      updateShotInDb(db, { projectId: input.projectId, shotId: input.shotId, visualPrompt, scale, cameraMove,
        durationSec, trimInSec, trimOutSec, keyBeat, keyBeatReason, speechOffsetSec, speechTrimEndSec,
        subtitleAlignmentStatus: subtitleAlignmentStatus ?? "aligned", dialogueCues: before.dialogueCues ?? [],
        actionSfxCues: before.actionSfxCues ?? [], overlayCard: before.overlayCard ?? null });
    }
    delete turn.undoState;
    delete turn.adoptedCandidateId;
    db.run("UPDATE shot_feedback_ai_turns SET accepted_at = NULL, record_json = ? WHERE id = ?", JSON.stringify(turn), input.turnId);
  });
}

export function acceptShotFeedbackAiTurn(
  projects: ProjectStore,
  input: TurnKey,
  action?: "undo" | { takeId: string; verifiedDurationSec: number; preserved: Shot["preservedNativeAudio"]; digest: string },
) {
  projects.withProjectDb(input.projectId, (db) =>
    db.transaction(() => {
      const workspace = projects.openProject(input.projectId);
      const target = workspace.shots.find(s => s.id === input.shotId);
      if (!target || target.locked || isEpisodeFrozen(workspace, target.episodeId))
        throw new Error("本镜或分集已冻结，无法更改或撤销提案。");
      const row = db.get<{ record_json: string; accepted_at: string | null }>(
        "SELECT record_json, accepted_at FROM shot_feedback_ai_turns WHERE id = ? AND project_id = ? AND shot_id = ?",
        input.turnId,
        input.projectId,
        input.shotId,
      );
      if (action === "undo" && row?.accepted_at) {
        return undoProposal(projects, input, JSON.parse(row.record_json) as ShotFeedbackAiTurn);
      }
      if (!row || row.accepted_at || action === "undo") {
        throw new Error("提案不存在或已采纳。");
      }
      const turn = JSON.parse(row.record_json) as ShotFeedbackAiTurn;
      if (turn.attachedFrame) {
        const shot = workspace.shots.find((s) => s.id === input.shotId);
        const frame = shot && resolveConfirmedFirstFrameTake(shot, workspace.takes);
        if (!frame || frame.rejected || frame.id !== turn.attachedFrame.takeId || frame.mediaSha256 !== turn.attachedFrame.mediaSha256) {
          throw new Error("问答使用的首帧已变化，请基于当前画面重新提问。");
        }
      }
      const repairTakeId = repairTakeFromContext(turn.approvedContext);
      if (repairTakeId && action) throw new Error("局部返修只修改文字和表演单，不能同时换片。");
      if (linkedShotFeedbackContext(projects, workspace, input.shotId, {
        feedbackId: turn.feedbackId, question: turn.question, candidateTakeId: repairTakeId ?? undefined,
      }) !== turn.approvedContext) {
        throw new Error("镜头、选版或相邻镜已变化，请重新生成提案。");
      }
      const before = readShotByIdFromDb(db, input.shotId);
      if (!before) throw new Error("镜头不存在");
      if (action && previewTimelineSnapshotKey(workspace, before.episodeId) !== action.digest)
        throw new Error("预览后分集已变化，请重新对比。");
      const proposal = turn.proposal;
      if (!proposal) {
        throw new Error("此回答没有可采纳的提案。");
      }
      if (repairTakeId) {
        if (turn.retainedBeatCount !== undefined) {
          const beats = before.performanceSheet?.beats ?? [];
          const locked = keepApprovedPrefix(beats, proposal.actionBeats);
          if (!locked || beats.length !== turn.retainedBeatCount + 2 ||
              locked.some((beat, i) => proposal.actionBeats[i] !== beat)) {
            throw new Error("已锁定的动作或时间点改变，请重新核对返修提案。");
          }
        }
        const draft = buildRepairDraft(workspace, before, proposal);
        verifyRepairFile(workspace, input.shotId, repairTakeId);
        writeRepairDraft(db, input.projectId, before, draft);
      } else {
        updateShotInDb(db, {
          projectId: input.projectId,
          shotId: input.shotId,
          visualPrompt: proposal.refinedVisualPrompt,
          scale: proposal.suggestedScale,
          cameraMove: proposal.suggestedCameraMove,
          ...(action ? { nativeAudioEnabled: false, preservedNativeAudio: action.preserved ?? null }
            : { durationSec: proposal.suggestedDurationSec }),
          keyBeat: proposal.keyBeat,
          keyBeatReason: proposal.keyBeatReason,
        });
        if (action) {
          selectTakeInDb(db, { projectId: input.projectId, shotId: input.shotId, kind: "video",
            takeId: action.takeId, verifiedDurationSec: action.verifiedDurationSec }, "preserved");
          turn.adoptedCandidateId = action.takeId;
        }
      }
      const after = readShotByIdFromDb(db, input.shotId)!;
      if (action && (before.durationSec !== after.durationSec || before.trimOutSec !== after.trimOutSec))
        throw new Error("候选改变了裁点，已取消采用。");
      turn.undoState = { before, after };
      db.run(
        "UPDATE shot_feedback_ai_turns SET accepted_at = ?, record_json = ? WHERE id = ?",
        new Date().toISOString(), JSON.stringify(turn),
        input.turnId,
      );
    }),
  );
  return projects.openProject(input.projectId);
}

export * from "./feedback-attempts";

export function listShotFeedbackBundle(
  projects: ProjectStore,
  projectId: string,
  shotId: string,
): {
  items: Array<DirectorFeedbackNote & { shotId: string; createdAt: string; authorRole?: string }>;
  aiTurns: Array<{
    id: string;
    feedbackId: string | null;
    status: string;
    suggestion: string;
    acceptedAt: string | null;
    createdAt: string;
  }>;
} {
  const feedbackItems = listShotFeedback(projects, projectId, shotId).map((item) => ({
    id: item.id,
    shotId: item.shotId,
    createdAt: item.createdAt,
    note: item.text, episodeTimeSec: item.episodeTimeSec, sourceTimeSec: item.sourceTimeSec,
    episodeId: item.episodeId, takeId: item.takeId, episodeDigest: item.episodeDigest,
    ...(item.annotations?.length ? { annotations: item.annotations } : {}),
    ...(item.authorRole ? { authorRole: item.authorRole } : {}),
  }));
  const aiTurns = listShotFeedbackAiTurns(projects, projectId, shotId).map((turn) => ({
    id: turn.id,
    feedbackId: turn.feedbackId,
    status: turn.acceptedAt ? "accepted" : "pending",
    suggestion:
      turn.proposal?.refinedVisualPrompt ??
      turn.answer ??
      turn.rawResponse ??
      "",
    acceptedAt: turn.acceptedAt,
    createdAt: turn.createdAt,
  }));
  return { items: feedbackItems, aiTurns };
}
