import { resolveActiveVisualTake, resolveShotTrimWindow } from "./media-selection";
import { resolveShotContinuityPlan, resolveShotSeamState } from "./shot-seam-helpers";
import type {
  AllowedContinuityChange,
  ContinuityValidationError,
  LightState,
  ShotContinuitySnapshot,
  UpstreamAdoptedTakeSnapshot,
} from "./types/continuity";
import type { ProjectWorkspace, Scene, Shot } from "./types/domain";
import type { DirectorProposal } from "./types/jobs";

export function isKnownValue(val: string | null | undefined): val is string {
  const t = (val ?? "").trim();
  return t.length > 0 && t.toLowerCase() !== "unknown" && t !== "未知";
}

export function normalizeContinuitySnapshot(
  raw: ShotContinuitySnapshot | undefined,
): ShotContinuitySnapshot | undefined {
  if (!raw) return undefined;
  const unknowns = new Set(raw.unknownFields ?? []);
  const locationZoneId = isKnownValue(raw.locationZoneId) ? raw.locationZoneId.trim() : null;
  const locationZoneLabel = isKnownValue(raw.locationZoneLabel)
    ? raw.locationZoneLabel.trim()
    : raw.locationZoneLabel === "unknown"
      ? "unknown"
      : undefined;
  if (!locationZoneId && !isKnownValue(locationZoneLabel) && raw.locationZoneId !== undefined) {
    unknowns.add("locationZone");
  }
  const characters = raw.characters?.map((c) => {
    const pos = isKnownValue(c.position) ? c.position.trim() : "unknown";
    if (pos === "unknown") unknowns.add(`character:${c.characterName}:position`);
    return {
      ...c,
      position: pos,
      ...(c.facing !== undefined ? { facing: isKnownValue(c.facing) ? c.facing.trim() : "unknown" } : {}),
      ...(c.posture !== undefined ? { posture: isKnownValue(c.posture) ? c.posture.trim() : "unknown" } : {}),
    };
  });
  const propHolders = raw.propHolders?.map((p) => {
    const holder = isKnownValue(p.holder) ? p.holder.trim() : "unknown";
    if (holder === "unknown") unknowns.add(`prop:${p.propName}:holder`);
    return { ...p, holder };
  });
  const lights = raw.lights?.map((l) => {
    if (l.state === "unknown") unknowns.add(`light:${l.fixture}`);
    return l;
  });
  return {
    ...raw,
    locationZoneId,
    ...(locationZoneLabel ? { locationZoneLabel } : {}),
    ...(characters ? { characters } : {}),
    ...(propHolders ? { propHolders } : {}),
    ...(lights ? { lights } : {}),
    ...(unknowns.size > 0 ? { unknownFields: Array.from(unknowns) } : {}),
  };
}

export function resolveShotEffectiveZone(
  workspace: ProjectWorkspace,
  shot: Shot,
  edge: "in" | "out" = "in",
): { zoneId: string | null; zoneLabel: string; sceneAssetId: string | null; excludedZoneLabels: string[] } {
  const scene: Scene | undefined = workspace.scenes.find((s) => s.id === shot.sceneId);
  const plan = resolveShotContinuityPlan(shot);
  const snap = edge === "out" ? (plan?.continuityOut ?? plan?.continuityIn) : plan?.continuityIn;
  const zoneId = isKnownValue(snap?.locationZoneId)
    ? snap!.locationZoneId.trim()
    : isKnownValue(scene?.locationZoneId)
      ? scene!.locationZoneId.trim()
      : null;
  const sceneLocAsset = scene?.locationAssetId
    ? workspace.assets.find((a) => a.id === scene.locationAssetId)
    : null;
  const snapSceneAsset = snap?.sceneAssetId
    ? workspace.assets.find((a) => a.id === snap.sceneAssetId)
    : null;
  const rawExcluded = (snap?.excludedZoneLabels ?? []).map((x) => x.trim()).filter(Boolean);
  const sceneLocName = sceneLocAsset?.name?.trim() ?? "";
  const sceneLocAllowed = Boolean(sceneLocName && !rawExcluded.includes(sceneLocName));
  const zoneLabel = isKnownValue(snap?.locationZoneLabel)
    ? snap!.locationZoneLabel.trim()
    : snapSceneAsset?.name?.trim()
      ? snapSceneAsset.name.trim()
      : isKnownValue(scene?.locationZoneLabel)
        ? scene!.locationZoneLabel.trim()
        : sceneLocAllowed
          ? sceneLocName
          : "";
  const excludedZoneLabels = Array.from(
    new Set(rawExcluded.filter((x) => x.length > 0 && x !== zoneLabel)),
  );
  const sceneAssetId = snap?.sceneAssetId ?? null;
  return { zoneId, zoneLabel, sceneAssetId, excludedZoneLabels };
}

function hasJustifiedChange(
  changes: ReadonlyArray<AllowedContinuityChange>,
  predicate: (c: AllowedContinuityChange) => boolean,
  requireJustification: boolean,
): boolean {
  return changes.some(
    (c) =>
      predicate(c) &&
      (!requireJustification || Boolean(c.storyJustification?.trim()) || Boolean(c.summary.trim())),
  );
}

function isKnownLightState(state: LightState): boolean {
  return state !== "unknown";
}

/**
 * Validates continuity across a director proposal BEFORE applying to SQLite:
 * - Adjacent shots default to continuing the previous shot's zone, lighting, and prop holders.
 * - Changing location zone or changing a light state (especially unlit -> lit) MUST carry an explicit
 *   story justification in `allowedChanges` (or explicit scene-level justification).
 * - Unknown values stay unknown and never raise bogus conflicts or get fabricated.
 * - Legacy proposals without continuity fields pass untouched.
 */
export function validateProposalContinuity(proposal: DirectorProposal): {
  ok: boolean;
  errors: ContinuityValidationError[];
} {
  const hasStructuredContinuity = proposal.scenes.some((sc) =>
    Boolean(
      sc.locationZoneId ||
        sc.locationZoneLabel ||
        sc.zoneChangeJustification ||
        sc.shots.some((sh) =>
          Boolean(
            sh.continuityIn ||
              sh.continuityOut ||
              (sh.allowedChanges && sh.allowedChanges.length > 0),
          ),
        ),
    ),
  );
  if (!hasStructuredContinuity) {
    return { ok: true, errors: [] };
  }

  const errors: ContinuityValidationError[] = [];
  let prevZoneKey: string | null = null;
  let prevZoneLabel = "";
  let prevSceneIdKey = "";
  let prevOut: ShotContinuitySnapshot | undefined;

  for (let scIdx = 0; scIdx < proposal.scenes.length; scIdx += 1) {
    const scene = proposal.scenes[scIdx]!;
    const sceneKey = scene.existingSceneId || `sc_${scIdx}_${scene.title}`;
    const sceneZoneId = isKnownValue(scene.locationZoneId) ? scene.locationZoneId.trim() : null;
    const sceneZoneLabel = isKnownValue(scene.locationZoneLabel)
      ? scene.locationZoneLabel.trim()
      : "";
    const sceneResetReason = scene.zoneChangeJustification?.trim() || "";

    for (const shot of scene.shots) {
      const cIn = shot.continuityIn;
      const cOut = shot.continuityOut;
      const changes = shot.allowedChanges ?? [];
      const curZoneId = isKnownValue(cIn?.locationZoneId) ? cIn!.locationZoneId.trim() : sceneZoneId;
      const curZoneLabel = isKnownValue(cIn?.locationZoneLabel)
        ? cIn!.locationZoneLabel.trim()
        : sceneZoneLabel;
      const curZoneKey = curZoneId || (curZoneLabel ? `label:${curZoneLabel}` : null);

      // 1. Cross-shot zone change check (only when BOTH previous and current zones are known)
      if (prevZoneKey && curZoneKey && prevZoneKey !== curZoneKey) {
        const justifiedByShot = changes.some(
          (c) => c.kind === "zone_change" && Boolean(c.storyJustification?.trim()),
        );
        const justifiedByScene = prevSceneIdKey !== sceneKey && Boolean(sceneResetReason);
        if (!justifiedByShot && !justifiedByScene) {
          errors.push({
            code: "UNJUSTIFIED_ZONE_CHANGE",
            sceneTitle: scene.title,
            shotTitle: shot.title,
            message: `镜头「${shot.title}」的空间区域从「${prevZoneLabel || prevZoneKey}」变为「${curZoneLabel || curZoneKey}」，但缺少明确的剧情依据（请补充 allowedChanges.zone_change.storyJustification 或场次换场依据）。`,
          });
        }
      }

      // 2. Cross-shot lighting check (e.g. 灯笼 unlit -> lit across cut without justification)
      if (prevOut?.lights && cIn?.lights) {
        for (const nextLight of cIn.lights) {
          const prevLight = prevOut.lights.find((l) => l.fixture === nextLight.fixture);
          if (
            prevLight &&
            isKnownLightState(prevLight.state) &&
            isKnownLightState(nextLight.state) &&
            prevLight.state !== nextLight.state
          ) {
            const justified = changes.some(
              (c) =>
                c.kind === "light_change" &&
                Boolean(c.storyJustification?.trim()) &&
                (!c.fixture || c.fixture === nextLight.fixture),
            );
            if (!justified) {
              errors.push({
                code: "UNJUSTIFIED_LIGHT_CHANGE",
                sceneTitle: scene.title,
                shotTitle: shot.title,
                message: `镜头「${shot.title}」的「${nextLight.fixture}」状态在剪点处从「${prevLight.state}」变为「${nextLight.state}」，缺少明确的剧情依据（例如谁点亮/熄灭）。`,
              });
            }
          }
        }
      }

      // 3. In-shot lighting change check (continuityIn -> continuityOut)
      if (cIn?.lights && cOut?.lights) {
        for (const outLight of cOut.lights) {
          const inLight = cIn.lights.find((l) => l.fixture === outLight.fixture);
          if (
            inLight &&
            isKnownLightState(inLight.state) &&
            isKnownLightState(outLight.state) &&
            inLight.state !== outLight.state
          ) {
            const justified = changes.some(
              (c) =>
                c.kind === "light_change" &&
                Boolean(c.storyJustification?.trim()) &&
                (!c.fixture || c.fixture === outLight.fixture),
            );
            if (!justified) {
              errors.push({
                code: "UNJUSTIFIED_LIGHT_CHANGE",
                sceneTitle: scene.title,
                shotTitle: shot.title,
                message: `镜头「${shot.title}」镜内「${outLight.fixture}」从「${inLight.state}」变为「${outLight.state}」，缺少明确的剧情依据。`,
              });
            }
          }
        }
      }

      // 4. Cross-shot prop holder jump check (prevOut -> cIn)
      if (prevOut?.propHolders && cIn?.propHolders) {
        for (const inProp of cIn.propHolders) {
          const prevProp = prevOut.propHolders.find((p) => p.propName === inProp.propName);
          if (
            prevProp &&
            isKnownValue(prevProp.holder) &&
            isKnownValue(inProp.holder) &&
            prevProp.holder !== inProp.holder
          ) {
            const justified = changes.some(
              (c) =>
                c.kind === "prop_transfer" &&
                Boolean(c.storyJustification?.trim()) &&
                (!c.propName || c.propName === inProp.propName),
            );
            if (!justified) {
              errors.push({
                code: "UNJUSTIFIED_PROP_HOLDER_JUMP",
                sceneTitle: scene.title,
                shotTitle: shot.title,
                message: `镜头「${shot.title}」开场时道具「${inProp.propName}」持有人从上一镜收镜的「${prevProp.holder}」跳变为「${inProp.holder}」，缺少明确交接依据。`,
              });
            }
          }
        }
      }

      // 5. In-shot prop holder transfer check (cIn -> cOut must be declared in allowedChanges)
      if (cIn?.propHolders && cOut?.propHolders) {
        for (const outProp of cOut.propHolders) {
          const inProp = cIn.propHolders.find((p) => p.propName === outProp.propName);
          if (
            inProp &&
            isKnownValue(inProp.holder) &&
            isKnownValue(outProp.holder) &&
            inProp.holder !== outProp.holder
          ) {
            const declared = hasJustifiedChange(
              changes,
              (c) =>
                c.kind === "prop_transfer" &&
                (!c.propName || c.propName === outProp.propName) &&
                (!c.fromHolder || c.fromHolder === inProp.holder) &&
                (!c.toHolder || c.toHolder === outProp.holder),
              false,
            );
            if (!declared) {
              errors.push({
                code: "UNDECLARED_PROP_TRANSFER",
                sceneTitle: scene.title,
                shotTitle: shot.title,
                message: `镜头「${shot.title}」内道具「${outProp.propName}」持有人从「${inProp.holder}」变为「${outProp.holder}」，请在 allowedChanges 中明确声明 prop_transfer。`,
              });
            }
          }
        }
      }

      // Advance tracking state to this shot's continuityOut (or fall back to continuityIn)
      const outZoneId = isKnownValue(cOut?.locationZoneId) ? cOut!.locationZoneId.trim() : curZoneId;
      const outZoneLabel = isKnownValue(cOut?.locationZoneLabel)
        ? cOut!.locationZoneLabel.trim()
        : curZoneLabel;
      const nextZoneKey = outZoneId || (outZoneLabel ? `label:${outZoneLabel}` : null);
      if (nextZoneKey) {
        prevZoneKey = nextZoneKey;
        prevZoneLabel = outZoneLabel || nextZoneKey;
      }
      prevSceneIdKey = sceneKey;
      prevOut = cOut ?? cIn ?? prevOut;
    }
  }

  return { ok: errors.length === 0, errors };
}

/**
 * Resolves the previous shot's adopted visual take and whether the current shot is eligible
 * to inherit its adopted-trim tail frame (ONLY when in the same location zone and truly continuing).
 */
export function resolveUpstreamAdoptedTakeForShot(
  workspace: ProjectWorkspace,
  shot: Shot,
  inheritTailRequested = false,
): UpstreamAdoptedTakeSnapshot | null {
  const epShots = workspace.shots
    .filter((s) => s.episodeId === shot.episodeId)
    .sort((a, b) => a.orderIndex - b.orderIndex);
  const idx = epShots.findIndex((s) => s.id === shot.id);
  if (idx <= 0) return null;

  const prevShot = epShots[idx - 1]!;
  const prevTake = resolveActiveVisualTake(prevShot, workspace.takes);
  const prevWin = resolveShotTrimWindow(prevShot);
  const prevZone = resolveShotEffectiveZone(workspace, prevShot, "out");
  const curZone = resolveShotEffectiveZone(workspace, shot, "in");

  const hasExplicitZoneConflict =
    (prevZone.zoneId && curZone.zoneId && prevZone.zoneId !== curZone.zoneId) ||
    (prevZone.zoneLabel && curZone.zoneLabel && prevZone.zoneLabel !== curZone.zoneLabel) ||
    Boolean(prevZone.zoneLabel && curZone.excludedZoneLabels.includes(prevZone.zoneLabel));
  const hasZoneChangeInShot = Boolean(
    resolveShotContinuityPlan(shot)?.allowedChanges?.some((c) => c.kind === "zone_change"),
  );
  const sameScene = prevShot.sceneId === shot.sceneId;
  const sameZone = sameScene && !hasExplicitZoneConflict && !hasZoneChangeInShot;

  const recordedSeam = resolveShotSeamState(shot)?.upstreamSeam;
  const recordedMatchesPrev = Boolean(recordedSeam && recordedSeam.sourceShotId === prevShot.id);
  const wantsTail = Boolean(
    inheritTailRequested || shot.seamTransitionType === "tail_match" || recordedMatchesPrev,
  );
  const usedTailAnchor = sameZone && wantsTail;

  let seamStatus: UpstreamAdoptedTakeSnapshot["seamStatus"] = "not_applicable";
  let seamNote: string | undefined;
  if (recordedMatchesPrev && recordedSeam) {
    const takeChanged =
      Boolean(recordedSeam.sourceTakeId) &&
      (prevTake?.id ?? null) !== recordedSeam.sourceTakeId;
    const trimChanged =
      (recordedSeam.sourceTrimInSec !== undefined &&
        Math.abs(recordedSeam.sourceTrimInSec - prevWin.trimInSec) > 0.05) ||
      (recordedSeam.sourceTrimOutSec !== undefined &&
        Math.abs(recordedSeam.sourceTrimOutSec - prevWin.trimOutSec) > 0.05);
    if (recordedSeam.status === "needs_review" || takeChanged || trimChanged) {
      seamStatus = "needs_review";
      seamNote =
        recordedSeam.reason ||
        `上一镜「${prevShot.title}」已更换采用版本或裁切区间（当前 v${prevTake?.versionNumber ?? "-"}，${prevWin.trimInSec.toFixed(2)}–${prevWin.trimOutSec.toFixed(2)}s），接缝待复核`;
    } else {
      seamStatus = "aligned";
    }
  } else if (usedTailAnchor) {
    seamStatus = "aligned";
  }

  return {
    shotId: prevShot.id,
    shotTitle: prevShot.title,
    takeId: prevTake?.id ?? null,
    takeVersion: prevTake?.versionNumber ?? null,
    mediaPath: prevTake?.mediaPath ?? null,
    mediaSha256: prevTake?.mediaSha256 ?? null,
    trimInSec: prevWin.trimInSec,
    trimOutSec: prevWin.trimOutSec,
    sameZone,
    usedTailAnchor,
    seamStatus,
    ...(seamNote ? { seamNote } : {}),
  };
}

export { compileConcreteContinuityDirectives } from "./continuity-directives";

