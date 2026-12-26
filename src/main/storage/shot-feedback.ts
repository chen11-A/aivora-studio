import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import {
  buildDirectorAssistantHistory as feedbackConversationHistory,
  buildDirectorShotAssistantContext as buildShotFeedbackContext,
} from "../../shared/director-assistant-context";
import { resolveConfirmedFirstFrameTake, resolvePreviewVisualTake } from "../../shared/media-selection";
import { previewTimelineSnapshotKey } from "../../shared/preview-timeline";
import type { RouteBinding } from "../../shared/types/provider";
import type { ActionPolishProposal } from "../../shared/types/story-pipeline";
import { resolveConfinedMediaPath } from "../media/media-protocol";
import type { ProjectStore } from "./project-store";
import { takeSelectionSnapshot } from "../../shared/take-selection-history";
import type { Shot } from "../../shared/types/domain";
import { restoreVideoSelectionSnapshot } from "./take-selection-history";
import { readShotByIdFromDb } from "./project-reader";
import { selectTakeInDb, updateShotInDb } from "./shot-mutations";

export type ShotFeedbackInput = {
  projectId: string;
  shotId: string;
  text: string;
  episodeTimeSec: number | null;
  sourceTimeSec: number | null;
  expectedEpisodeDigest: string;
  expectedTakeId: string | null;
};

export type SimpleShotFeedbackInput = {
  projectId: string;
  episodeId: string;
  shotId: string;
  note: string;
  authorRole?: string;
};

export type ShotFeedback = ShotFeedbackInput & {
  id: string;
  episodeId: string;
  takeId: string | null;
  mediaSha256: string | null;
  previousShotId: string | null;
  nextShotId: string | null;
  episodeDigest: string;
  createdAt: string;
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
  if (previewTimelineSnapshotKey(latest, shot.episodeId) !== episodeDigest) {
    throw new Error("镜头或分集版本已变化，请重新定位并填写意见。");
  }

  const record: ShotFeedback = {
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
    if (before.id !== input.shotId || JSON.stringify(current) !== JSON.stringify(after))
      throw new Error("采纳后镜头已变化，无法覆盖后续编辑。");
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
      const workspace = projects.openProject(input.projectId);
      if (turn.attachedFrame) {
        const shot = workspace.shots.find((s) => s.id === input.shotId);
        const frame = shot && resolveConfirmedFirstFrameTake(shot, workspace.takes);
        if (!frame || frame.rejected || frame.id !== turn.attachedFrame.takeId || frame.mediaSha256 !== turn.attachedFrame.mediaSha256) {
          throw new Error("问答使用的首帧已变化，请基于当前画面重新提问。");
        }
      }
      if (buildShotFeedbackContext(workspace, input.shotId) !== turn.approvedContext) {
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
          takeId: action.takeId, verifiedDurationSec: action.verifiedDurationSec });
        turn.adoptedCandidateId = action.takeId;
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

const activeAttempts = new Set<string>();

export function beginFeedbackAttempt(
  projects: ProjectStore,
  projectId: string,
  shotId: string,
  request: unknown,
): string {
  const inputHash = createHash("sha256").update(JSON.stringify(request)).digest("hex");
  const id = `feedback_attempt_${randomUUID()}`;
  const now = new Date().toISOString();
  projects.withProjectDb(projectId, (db) =>
    db.transaction(() => {
      const rows = db.all<{ id: string; status: string }>(
        `SELECT id, status FROM shot_feedback_ai_attempts
         WHERE project_id = ? AND shot_id = ? AND input_hash = ? AND status IN ('prepared', 'dispatched', 'unknown')`,
        projectId,
        shotId,
        inputHash,
      );
      for (const row of rows) {
        if (row.status === "prepared" && !activeAttempts.has(row.id)) {
          db.run(
            "UPDATE shot_feedback_ai_attempts SET status = 'not_sent', updated_at = ? WHERE id = ?",
            now,
            row.id,
          );
        } else {
          throw new Error("同一反馈请求正在处理或费用未知；请先核对后再处理，系统不会自动重发。");
        }
      }
      db.run(
        `INSERT INTO shot_feedback_ai_attempts (id, project_id, shot_id, input_hash, request_json, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'prepared', ?, ?)`,
        id,
        projectId,
        shotId,
        inputHash,
        JSON.stringify(request),
        now,
        now,
      );
    }),
  );
  activeAttempts.add(id);
  return id;
}

export function markFeedbackAttemptDispatched(
  projects: ProjectStore,
  projectId: string,
  id: string,
): void {
  projects.withProjectDb(projectId, (db) =>
    db.run(
      "UPDATE shot_feedback_ai_attempts SET status = 'dispatched', updated_at = ? WHERE id = ? AND status = 'prepared'",
      new Date().toISOString(),
      id,
    ),
  );
}

export function finishFeedbackAttempt(
  projects: ProjectStore,
  projectId: string,
  id: string,
  turnId: string | null,
): void {
  try {
    projects.withProjectDb(projectId, (db) =>
      db.run(
        `UPDATE shot_feedback_ai_attempts
         SET status = CASE WHEN ? IS NOT NULL THEN 'succeeded' WHEN status = 'prepared' THEN 'not_sent' ELSE 'unknown' END,
             turn_id = ?, updated_at = ?
         WHERE id = ?`,
        turnId,
        turnId,
        new Date().toISOString(),
        id,
      ),
    );
  } finally {
    activeAttempts.delete(id);
  }
}

export function listFeedbackAttempts(
  projects: ProjectStore,
  projectId: string,
  shotId: string,
): ShotFeedbackAiAttempt[] {
  return projects.withProjectDb(projectId, (db) =>
    db
      .all<{
        id: string;
        status: string;
        request_json: string;
        turn_id: string | null;
        created_at: string;
        updated_at: string;
      }>(
        "SELECT id, status, request_json, turn_id, created_at, updated_at FROM shot_feedback_ai_attempts WHERE project_id = ? AND shot_id = ? ORDER BY created_at, id",
        projectId,
        shotId,
      )
      .map((row) => ({
        id: row.id,
        projectId,
        shotId,
        status: row.status,
        request: JSON.parse(row.request_json) as ShotFeedbackAiAttempt["request"],
        turnId: row.turn_id,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      })),
  );
}

export function acknowledgeFeedbackAttemptNoCharge(
  projects: ProjectStore,
  input: { projectId: string; shotId: string; attemptId: string },
): void {
  if (activeAttempts.has(input.attemptId)) {
    throw new Error("请求仍在处理，请等待结果。");
  }
  projects.withProjectDb(input.projectId, (db) =>
    db.transaction(() => {
      const row = db.get<{ status: string }>(
        "SELECT status FROM shot_feedback_ai_attempts WHERE id = ? AND project_id = ? AND shot_id = ?",
        input.attemptId,
        input.projectId,
        input.shotId,
      );
      if (!row || !["unknown", "dispatched"].includes(row.status)) {
        throw new Error("该请求不需要此项处理。");
      }
      db.run(
        "UPDATE shot_feedback_ai_attempts SET status = 'user_declared_no_charge', updated_at = ? WHERE id = ?",
        new Date().toISOString(),
        input.attemptId,
      );
    }),
  );
}

export function listShotFeedbackBundle(
  projects: ProjectStore,
  projectId: string,
  shotId: string,
): {
  items: Array<{ id: string; shotId: string; createdAt: string; note: string; episodeTimeSec?: number | null; sourceTimeSec?: number | null; authorRole?: string }>;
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
