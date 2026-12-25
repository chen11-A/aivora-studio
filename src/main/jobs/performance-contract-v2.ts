import { createHash } from "node:crypto";
import { evaluatePerformanceSheetState } from "../../shared/performance-sheet";
import { performanceContractConflict } from "../../shared/performance-sheet-contract";
import {
  isShotSilentOnScreen,
  visualFocusConflict,
} from "../../shared/prompt-compiler";
import type { ProjectWorkspace, Shot } from "../../shared/types/domain";
import type { GenerationPlan, LockedGenerationInput } from "../../shared/types/jobs";
import type { ProjectStore } from "../storage/project-store";
import type { PlanBuildContext, PlanExtension } from "./plan-extension";
import { speechTurnBlockingReason } from "./speech-turn-guard";
import { prepareSpeechTurns, type LockedSpeechTurn } from "./speech-turn-plan";

const SUPPORTED_MULTI_TURN_PROTOCOLS = new Set([
  "openai-tts",
  "gemini-official",
  "fish-tts",
  "elevenlabs-tts",
]);

export function computeDialogueAdaptationDigest(ws: ProjectWorkspace, shot: Shot): string {
  const script = ws.episodes.find((ep) => ep.id === shot.episodeId)?.scriptText ?? "";
  return createHash("sha256")
    .update(
      JSON.stringify({
        projectId: ws.project.id,
        episodeId: shot.episodeId,
        shotId: shot.id,
        script,
        dialogue: shot.dialogue,
        speaker: shot.speaker,
        speakerAssetId: shot.speakerAssetId,
        speakerStatus: shot.speakerStatus,
        sourceSpan: shot.sourceSpan,
        dialogueTurns: shot.dialogueTurns,
      }),
    )
    .digest("hex");
}

export function hasDialogueAdaptationApprovalInDb(
  projects: ProjectStore,
  ws: ProjectWorkspace,
  shot: Shot,
): boolean {
  const digest = computeDialogueAdaptationDigest(ws, shot);
  return projects.withProjectDb(ws.project.id, (db) => {
    const hasTable = Boolean(
      db.get<{ name: string }>(
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'dialogue_adaptation_approvals'`,
      ),
    );
    if (!hasTable) return false;
    const row = db.get<{ input_digest: string }>(
      `SELECT input_digest FROM dialogue_adaptation_approvals WHERE shot_id = ?`,
      shot.id,
    );
    return Boolean(row && row.input_digest === digest);
  });
}

function normalizeVec3(v: [number, number, number]): [number, number, number] {
  const len = Math.hypot(v[0], v[1], v[2]) || 1;
  return [v[0] / len, v[1] / len, v[2] / len];
}

function crossVec3(
  a: [number, number, number],
  b: [number, number, number],
): [number, number, number] {
  return [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
}

function dotVec3(a: [number, number, number], b: [number, number, number]): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

/**
 * Computes a normalized `[x, y, w, h]` isolation bounding box `[0..1]` for the active
 * on-screen speaker when 3D spatial blocking coordinates are present. Returns `null` for
 * silent shots, off-screen speakers, or shots without grounded actor coordinates.
 */
export function resolveSpeakerBboxForShot(
  workspace: ProjectWorkspace,
  shot: Shot,
): [number, number, number, number] | null {
  if (!shot.spatialBlocking || shot.spatialBlocking.actors.length === 0) return null;
  if (isShotSilentOnScreen(workspace, shot)) return null;

  const speakerName = shot.speaker.trim();
  const actors = shot.spatialBlocking.actors;
  const matched =
    (shot.speakerAssetId
      ? actors.find((a) => a.assetId === shot.speakerAssetId)
      : undefined) ??
    (speakerName ? actors.find((a) => a.label.trim() === speakerName) : undefined) ??
    (actors.length === 1 && shot.characterAssetIds.includes(actors[0]!.assetId)
      ? actors[0]
      : undefined);

  if (!matched) return null;

  const cam = shot.spatialBlocking.cameraStart;
  const forward = normalizeVec3([
    cam.target[0] - cam.position[0],
    cam.target[1] - cam.position[1],
    cam.target[2] - cam.position[2],
  ]);
  const worldUp: [number, number, number] =
    Math.abs(forward[1]) > 0.98 ? [0, 0, 1] : [0, 1, 0];
  const right = normalizeVec3(crossVec3(forward, worldUp));
  const upCam = normalizeVec3(crossVec3(right, forward));

  const headOffsetY =
    matched.actionPose === "sit" ? 1.15 : matched.actionPose === "prone" ? 0.35 : 1.5;
  const headPos: [number, number, number] = [
    matched.startPos[0],
    matched.startPos[1] + headOffsetY,
    matched.startPos[2],
  ];
  const rel: [number, number, number] = [
    headPos[0] - cam.position[0],
    headPos[1] - cam.position[1],
    headPos[2] - cam.position[2],
  ];

  const depth = dotVec3(rel, forward);
  if (depth <= 0.1) return null;

  const aspect = workspace.project.aspectRatio === "9:16" ? 9 / 16 : 16 / 9;
  const tanHalfV = Math.tan(((cam.fovDeg * Math.PI) / 180) * 0.5);
  const tanHalfH = tanHalfV * aspect;

  const cx = 0.5 + 0.5 * (dotVec3(rel, right) / (depth * tanHalfH));
  const cy = 0.5 - 0.5 * (dotVec3(rel, upCam) / (depth * tanHalfV));
  if (cx < -0.2 || cx > 1.2 || cy < -0.2 || cy > 1.2) return null;

  const boxH = clamp(0.6 / Math.max(0.25, depth * tanHalfV * 2), 0.12, 0.75);
  const boxW = clamp((boxH / aspect) * 0.85, 0.08, 0.75);
  const x = clamp(cx - boxW * 0.5, 0, 1 - boxW);
  const y = clamp(cy - boxH * 0.45, 0, 1 - boxH);

  return [
    Number(x.toFixed(4)),
    Number(y.toFixed(4)),
    Number(boxW.toFixed(4)),
    Number(boxH.toFixed(4)),
  ];
}

export function toLockedPlanSpeechTurns(
  turns: ReadonlyArray<LockedSpeechTurn>,
): NonNullable<LockedGenerationInput["speechTurns"]> {
  return turns.map((turn) => ({
    turnId: turn.id,
    speaker: turn.speaker,
    text: turn.text,
    voiceId: turn.voiceId,
    ...(turn.emotionTag ? { speechStyle: turn.emotionTag } : {}),
    isOffScreen: turn.isOffScreen,
  }));
}

function resolveSpeechContractForShot(
  projects: ProjectStore,
  workspace: ProjectWorkspace,
  shot: Shot,
  protocol: string,
): {
  blockingReason: string | null;
  speechTurns?: NonNullable<LockedGenerationInput["speechTurns"]>;
} {
  let preparedTurns: LockedSpeechTurn[] | undefined;
  const hasExplicitMultiTurns = (shot.dialogueTurns?.length ?? 0) > 1;
  if (shot.dialogueTurns && shot.dialogueTurns.length > 0) {
    try {
      preparedTurns = prepareSpeechTurns(shot, workspace.assets);
    } catch (err) {
      if (hasExplicitMultiTurns) {
        return {
          blockingReason: err instanceof Error ? err.message : "逐句对白绑定无效",
        };
      }
    }
  }

  if (preparedTurns && !SUPPORTED_MULTI_TURN_PROTOCOLS.has(protocol)) {
    return {
      blockingReason: "当前配音协议不支持逐句生成，请选择已接通的配音服务。",
    };
  }

  const scriptText = workspace.episodes.find((ep) => ep.id === shot.episodeId)?.scriptText ?? "";
  const characterNames = workspace.assets
    .filter((asset) => asset.kind === "character")
    .map((asset) => asset.name);
  const adaptationApproved = hasDialogueAdaptationApprovalInDb(projects, workspace, shot);
  const turnBlock = speechTurnBlockingReason(
    shot,
    scriptText,
    characterNames,
    adaptationApproved,
    Boolean(preparedTurns),
  );
  if (turnBlock) {
    return { blockingReason: turnBlock };
  }

  return {
    blockingReason: null,
    ...(preparedTurns ? { speechTurns: toLockedPlanSpeechTurns(preparedTurns) } : {}),
  };
}

export type ExtendedPlanBuildContext = PlanBuildContext & {
  lockedInput?: LockedGenerationInput;
};

/**
 * Populates `lockedInput.speechTurns` and `lockedInput.speakerBbox` on an already-built
 * `GenerationPlan` when the caller invokes this helper (e.g. `job-queue.ts` in Wave 2).
 */
export function applyPerformanceContractV2ToPlan(
  projects: ProjectStore,
  workspace: ProjectWorkspace,
  plan: GenerationPlan,
): GenerationPlan {
  const shot = plan.assetId ? null : workspace.shots.find((s) => s.id === plan.shotId) ?? null;
  if (!shot) return plan;

  const speakerBbox =
    plan.kind === "video" || plan.kind === "speech"
      ? resolveSpeakerBboxForShot(workspace, shot)
      : null;

  if (plan.kind === "speech") {
    const res = resolveSpeechContractForShot(projects, workspace, shot, plan.protocol);
    return {
      ...plan,
      canRun: !plan.blockingReason && !res.blockingReason,
      blockingReason: plan.blockingReason ?? res.blockingReason,
      lockedInput: {
        ...plan.lockedInput,
        ...(res.speechTurns ? { speechTurns: res.speechTurns } : {}),
        ...(speakerBbox ? { speakerBbox } : {}),
      },
    };
  }

  if (plan.kind === "video" && speakerBbox) {
    return {
      ...plan,
      lockedInput: {
        ...plan.lockedInput,
        speakerBbox,
      },
    };
  }

  return plan;
}

/**
 * Performance Contract v2 & Speaker BBox PlanExtension:
 * - Enforces visual focus + performance sheet semantic contracts (23/23 cases).
 * - Validates dialogue adaptation approvals and multi-turn voice bindings before speech jobs.
 * - Populates `speechTurns` & `speakerBbox` isolation anchors into `extraInputHashParts`
 *   and (when attached on context) directly onto `lockedInput`.
 */
export function createPerformanceContractV2Extension(): PlanExtension {
  return {
    id: "performance-contract-v2",
    beforeBuild(ctx) {
      if (!ctx.shot || ctx.isPortrait) return null;
      if (ctx.kind === "image" || ctx.kind === "video") {
        const focusConflict = visualFocusConflict(ctx.shot.visualPrompt);
        if (focusConflict) {
          return { blockingReason: focusConflict };
        }
      }
      return null;
    },
    afterBuild(ctx: ExtendedPlanBuildContext) {
      if (!ctx.shot || ctx.isPortrait) return null;

      if (ctx.kind === "image" || ctx.kind === "video") {
        const focusConflict = visualFocusConflict(ctx.shot.visualPrompt);
        if (focusConflict) {
          return { blockingReason: focusConflict };
        }
        const perfState =
          ctx.kind === "video"
            ? evaluatePerformanceSheetState(ctx.workspace, ctx.shot)
            : null;
        const activeSheet =
          ctx.kind === "video" && perfState?.status === "ready"
            ? (ctx.shot.performanceSheet ?? null)
            : null;
        const contractConflict = performanceContractConflict(
          ctx.shot.visualPrompt,
          activeSheet,
          ctx.shot.negativePrompt,
          ctx.promptPreview,
        );
        if (contractConflict) {
          return { blockingReason: contractConflict };
        }

        if (ctx.kind === "video") {
          const speakerBbox = resolveSpeakerBboxForShot(ctx.workspace, ctx.shot);
          if (ctx.lockedInput) {
            ctx.lockedInput.speakerBbox = speakerBbox;
          }
          if (speakerBbox) {
            return { extraInputHashParts: { speakerBbox } };
          }
        }
        return null;
      }

      if (ctx.kind === "speech") {
        const speechRes = resolveSpeechContractForShot(
          ctx.projects,
          ctx.workspace,
          ctx.shot,
          ctx.protocol,
        );
        const speakerBbox = resolveSpeakerBboxForShot(ctx.workspace, ctx.shot);
        if (ctx.lockedInput) {
          if (speechRes.speechTurns) ctx.lockedInput.speechTurns = speechRes.speechTurns;
          ctx.lockedInput.speakerBbox = speakerBbox;
        }
        return {
          blockingReason: speechRes.blockingReason,
          extraInputHashParts: {
            ...(speechRes.speechTurns ? { speechTurns: speechRes.speechTurns } : {}),
            ...(speakerBbox ? { speakerBbox } : {}),
          },
        };
      }

      return null;
    },
    detectDrift({ workspace, plan, shot }) {
      if (!shot || plan.assetId) return [];
      const reasons: string[] = [];

      if (plan.kind === "image" || plan.kind === "video") {
        if (visualFocusConflict(shot.visualPrompt)) {
          reasons.push("镜头画面主体冲突");
        } else {
          const perfState =
            plan.kind === "video" ? evaluatePerformanceSheetState(workspace, shot) : null;
          const activeSheet =
            plan.kind === "video" && perfState?.status === "ready"
              ? (shot.performanceSheet ?? null)
              : null;
          if (
            performanceContractConflict(
              shot.visualPrompt,
              activeSheet,
              shot.negativePrompt,
              plan.lockedInput.finalPrompt,
            )
          ) {
            reasons.push("表演合约冲突");
          }
        }
      }

      if (plan.kind === "speech" && plan.lockedInput.speechTurns?.length) {
        try {
          const currentTurns = toLockedPlanSpeechTurns(
            prepareSpeechTurns(shot, workspace.assets),
          );
          if (JSON.stringify(currentTurns) !== JSON.stringify(plan.lockedInput.speechTurns)) {
            reasons.push("逐句角色、台词或声线");
          }
        } catch {
          reasons.push("逐句对白绑定");
        }
      }

      return reasons;
    },
  };
}
