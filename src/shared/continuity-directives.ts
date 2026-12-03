import type { LightState } from "./types/continuity";
import type { ProjectWorkspace, Shot } from "./types/domain";
import { isKnownValue, resolveShotEffectiveZone } from "./continuity-validator";

function formatLightStateChinese(state: LightState, fixture: string, note?: string): string {
  const extra = note?.trim() ? `（${note.trim()}）` : "";
  if (state === "unlit") return `${fixture}不亮/保持熄灭${extra}`;
  if (state === "lit") return `${fixture}保持点亮${extra}`;
  if (state === "dim") return `${fixture}保持微暗低亮${extra}`;
  if (state === "natural") return `${fixture}仅自然环境光${extra}`;
  return "";
}

/**
 * Compiles concrete, non-generic continuity directives from structured `continuityIn`,
 * `allowedChanges`, `continuityOut`, and `Scene` zone metadata.
 * Example output: 「露天码头，不回雨棚；灯笼不亮/保持熄灭；钥匙从林晚交到沈叔手上」
 */
export function compileConcreteContinuityDirectives(
  workspace: ProjectWorkspace,
  shot: Shot,
  prevShot?: Shot | null,
): string[] {
  const sheet = shot.performanceSheet;
  const cIn = sheet?.continuityIn;
  const cOut = sheet?.continuityOut;
  const changes = sheet?.allowedChanges ?? [];
  const curZone = resolveShotEffectiveZone(workspace, shot, "in");
  const prevZone = prevShot ? resolveShotEffectiveZone(workspace, prevShot, "out") : null;

  const clauses: string[] = [];

  // 1. Concrete location zone + explicit exclusions (e.g. "露天码头，不回雨棚")
  const exclusions = new Set(curZone.excludedZoneLabels);
  if (prevZone?.zoneLabel && curZone.zoneLabel && prevZone.zoneLabel !== curZone.zoneLabel) {
    exclusions.add(prevZone.zoneLabel);
  }
  const hasExplicitZoneMeta = Boolean(
    cIn?.locationZoneId ||
      cIn?.locationZoneLabel ||
      cIn?.sceneAssetId ||
      (cIn?.excludedZoneLabels?.length ?? 0) > 0 ||
      workspace.scenes.find((s) => s.id === shot.sceneId)?.locationZoneId ||
      workspace.scenes.find((s) => s.id === shot.sceneId)?.locationZoneLabel ||
      exclusions.size > 0,
  );
  if (hasExplicitZoneMeta && curZone.zoneLabel) {
    const exclText = exclusions.size > 0 ? `，不回${Array.from(exclusions).join("、")}` : "";
    clauses.push(`当前空间区域：${curZone.zoneLabel}${exclText}`);
  } else if (exclusions.size > 0) {
    clauses.push(`空间排除：不回${Array.from(exclusions).join("、")}`);
  }

  // 2. Concrete light fixture states (never fabricate unknowns!)
  const inLights = cIn?.lights ?? [];
  const outLights = cOut?.lights ?? [];
  const lightChanges = changes.filter((c) => c.kind === "light_change");
  const lightNotes: string[] = [];
  for (const light of inLights) {
    if (light.state === "unknown") continue;
    const outMatch = outLights.find((o) => o.fixture === light.fixture);
    const hasChange = lightChanges.some((c) => !c.fixture || c.fixture === light.fixture);
    if (!hasChange && (!outMatch || outMatch.state === light.state || outMatch.state === "unknown")) {
      const desc = formatLightStateChinese(light.state, light.fixture, light.note);
      if (desc) lightNotes.push(desc);
    } else if (outMatch && outMatch.state !== "unknown" && outMatch.state !== light.state) {
      lightNotes.push(`${light.fixture}由${light.state}变为${outMatch.state}`);
    }
  }
  for (const outLight of outLights) {
    if (outLight.state === "unknown") continue;
    if (!inLights.some((i) => i.fixture === outLight.fixture)) {
      const desc = formatLightStateChinese(outLight.state, outLight.fixture, outLight.note);
      if (desc) lightNotes.push(desc);
    }
  }
  if (lightNotes.length > 0) {
    clauses.push(`灯光约束：${lightNotes.join("；")}`);
  }

  // 3. Opening character blocking (known positions only)
  const knownInChars = (cIn?.characters ?? []).filter((c) => isKnownValue(c.position));
  if (knownInChars.length > 0) {
    const posStr = knownInChars
      .map((c) => {
        const extras = [
          isKnownValue(c.facing) ? `朝向${c.facing}` : "",
          isKnownValue(c.posture) ? c.posture : "",
        ].filter(Boolean);
        return `${c.characterName}（${c.position}${extras.length > 0 ? `，${extras.join("、")}` : ""}）`;
      })
      .join("、");
    clauses.push(`开场站位：${posStr}`);
  }

  // 4. Prop ownership & transfers (opening -> allowed transfer -> ending)
  const inProps = (cIn?.propHolders ?? []).filter((p) => isKnownValue(p.holder));
  const outProps = (cOut?.propHolders ?? []).filter((p) => isKnownValue(p.holder));
  const propTransfers = changes.filter((c) => c.kind === "prop_transfer");
  const propNotes: string[] = [];
  for (const p of inProps) {
    const outMatch = outProps.find((o) => o.propName === p.propName);
    if (outMatch && outMatch.holder !== p.holder) {
      propNotes.push(`${p.propName}开场由${p.holder}持有，收镜交到${outMatch.holder}手上`);
    } else {
      const handText = p.hand && p.hand !== "unknown" && p.hand !== "none" ? `（${p.hand}手）` : "";
      propNotes.push(`${p.propName}始终由${p.holder}持有${handText}，不换手`);
    }
  }
  for (const outP of outProps) {
    if (!inProps.some((i) => i.propName === outP.propName)) {
      propNotes.push(`收镜时${outP.propName}由${outP.holder}持有`);
    }
  }
  if (propNotes.length > 0) {
    clauses.push(`道具持有人：${propNotes.join("；")}`);
  }

  // 5. Explicit allowed changes in this shot
  if (changes.length > 0) {
    const changeLines = changes.map((c) => {
      if (
        c.kind === "prop_transfer" &&
        c.propName &&
        c.fromHolder &&
        c.toHolder &&
        !c.summary.includes(c.toHolder)
      ) {
        return `${c.propName}从${c.fromHolder}交到${c.toHolder}手上（${c.summary}）`;
      }
      return c.summary;
    });
    clauses.push(`本镜允许变化：${changeLines.join("；")}`);
  } else if (propTransfers.length === 0 && (inProps.length > 0 || lightNotes.length > 0)) {
    clauses.push("本镜禁止未声明的换场、开关灯或道具换手");
  }

  // 6. Concrete ending character blocking if specified
  const knownOutChars = (cOut?.characters ?? []).filter((c) => isKnownValue(c.position));
  if (knownOutChars.length > 0) {
    const outPosStr = knownOutChars.map((c) => `${c.characterName}（${c.position}）`).join("、");
    clauses.push(`收镜站位：${outPosStr}`);
  }

  return clauses;
}
