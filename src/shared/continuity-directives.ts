import { suppressFaceDirection } from "./prompt-compiler-focus";
import { sameProp, sameHolder } from "./prop-identity";
import type { LightState, PropOwnership, ShotContinuitySnapshot } from "./types/continuity";
import type { ProjectWorkspace, Shot } from "./types/domain";
import { isKnownValue, resolveShotEffectiveZone } from "./continuity-validator";
import { resolveShotContinuityPlan } from "./shot-seam-helpers";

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
export type ContinuityRenderTarget = "first_frame" | "end_frame" | "video";

function inFrame(ws: ProjectWorkspace, shot: Shot, name: string) {
  if (suppressFaceDirection(shot.visualPrompt)) return false;
  if (shot.scale !== "近景" && shot.scale !== "特写") return true;
  const matches = ws.assets.filter(a => a.kind === "character" && a.name === name);
  return matches.length === 1 && shot.characterAssetIds.includes(matches[0]!.id);
}

function holderKnown(snap: ShotContinuitySnapshot | undefined, prop: PropOwnership) {
  return isKnownValue(prop.holder) && !/^(?:不明|待定|未知身份|未确认|none|null)$/i.test(prop.holder.trim()) &&
    !snap?.unknownFields?.includes("prop:" + prop.propName + ":holder");
}

// "none" is an explicit non-hand state, not evidence by itself that a holder is a place.
function placement(
  ws: ProjectWorkspace, shot: Shot, snap: ShotContinuitySnapshot | undefined, prop: PropOwnership,
) {
  const name = prop.holder.trim();
  if (prop.hand !== "none" || prop.holderAssetId || !holderKnown(snap, prop) ||
      snap?.characters?.some(c => c.characterName === name) ||
      ws.assets.some(a => a.kind === "character" && (a.name.trim() === name || a.id === name))) return "";
  const surface = /^(书架|书桌|桌子|茶几|柜台|货架|窗台|床头柜|台面|桌面|地面|地板)$/u.test(name);
  const container = /^(抽屉|盒子|箱子|书柜|柜子|背包|口袋)$/u.test(name);
  const located = /^(?:书架|桌|桌子|书桌|柜台|窗台|货架|地|床|柜子|抽屉|箱子|盒子|包|口袋|书页)(?:上|里|内|中|之间|旁|下)$/u.test(name);
  if (!surface && !container && !located && snap?.locationZoneLabel !== name &&
      !ws.assets.some(a => a.kind === "scene" && a.name.trim() === name)) return "";
  const suffix = surface && !/[面板]$/u.test(name) ? "上" : container ? "里" : "";
  const position = "位于" + name + suffix;
  // A second identically named item may actually be in someone's hand.
  if (snap?.propHolders?.filter(p => p.propName === prop.propName).length !== 1) return position;
  const actor = shot.characterAssetIds?.length === 1
    ? ws.assets.find(a => a.kind === "character" && a.id === shot.characterAssetIds[0]) : undefined;
  const subject = actor && shot.visualPrompt?.includes(actor.name) && inFrame(ws, shot, actor.name) &&
    ws.assets.filter(a => a.kind === "character" && a.name === actor.name).length === 1 ? actor.name : "人物";
  return position + "，此刻" + subject + "未手持" + prop.propName;
}

function compileStillState(
  workspace: ProjectWorkspace, shot: Shot, edge: "in" | "out",
): string[] {
  const plan = resolveShotContinuityPlan(shot);
  const snap: ShotContinuitySnapshot | undefined = edge === "out" ? plan?.continuityOut : plan?.continuityIn;
  if (!snap) return [];
  const zone = resolveShotEffectiveZone(workspace, shot, edge);
  const label = edge === "in" ? "开场" : "收镜";
  const clauses: string[] = [];
  if (isKnownValue(snap.locationZoneLabel) || isKnownValue(snap.locationZoneId) || snap.sceneAssetId) {
    if (zone.zoneLabel) clauses.push(`${label}空间区域：${zone.zoneLabel}`);
  }
  if (zone.excludedZoneLabels.length) clauses.push(`空间排除：${zone.excludedZoneLabels.join("、")}`);
  const characters = (snap.characters ?? []).filter(c => inFrame(workspace, shot, c.characterName)).map((c) => {
    const state = [isKnownValue(c.position) ? c.position : "", isKnownValue(c.facing) ? `朝向${c.facing}` : "", isKnownValue(c.posture) ? c.posture : ""].filter(Boolean);
    return state.length ? `${c.characterName}（${state.join("、")}）` : "";
  }).filter(Boolean);
  if (characters.length) clauses.push(`${label}站位：${characters.join("、")}`);
  const props = (snap.propHolders ?? []).map((prop) => {
    const hand = prop.hand === "left" ? "左手" : prop.hand === "right" ? "右手" : prop.hand === "both" ? "双手" : "";
    const holder = placement(workspace, shot, snap, prop) ||
      (holderKnown(snap, prop) ? `${prop.holder}持有${hand ? `（${hand}）` : ""}` : "");
    const details = [holder, isKnownValue(prop.state) ? prop.state : ""].filter(Boolean);
    return details.length ? `${prop.propName}：${details.join("，")}` : "";
  }).filter(Boolean);
  if (props.length) clauses.push(`${label}道具状态：${props.join("；")}`);
  const lights = (snap.lights ?? []).map((l) => formatLightStateChinese(l.state, l.fixture, l.note)).filter(Boolean);
  if (lights.length) clauses.push(`${label}灯光状态：${lights.join("；")}`);
  if (clauses.length) clauses.push(`只生成${label}这一时刻的静态画面，不提前展示或重复本镜的其他动作状态`);
  return clauses;
}

export function compileConcreteContinuityDirectives(
  workspace: ProjectWorkspace,
  shot: Shot,
  prevShot?: Shot | null,
  target: ContinuityRenderTarget = "video",
): string[] {
  if (target !== "video") {
    const edge = target === "first_frame" ? "in" : "out";
    if (edge === "out" || resolveShotContinuityPlan(shot)?.continuityIn) return compileStillState(workspace, shot, edge);
    // Preserve existing scene-only constraints for older projects without shot snapshots.
  }
  const plan = resolveShotContinuityPlan(shot);
  const cIn = plan?.continuityIn;
  const cOut = plan?.continuityOut;
  const changes = plan?.allowedChanges ?? [];
  const curZone = resolveShotEffectiveZone(workspace, shot, "in");
  const prevZone = prevShot ? resolveShotEffectiveZone(workspace, prevShot, "out") : null;

  const clauses: string[] = [];

  // 1. Concrete location zone + explicit exclusions (e.g. "露天码头，不回雨棚")
  const exclusions = new Set(curZone.excludedZoneLabels);
  if (prevZone?.zoneLabel && curZone.zoneLabel && prevZone.zoneLabel !== curZone.zoneLabel &&
      !changes.some((c) => c.kind === "zone_change" && c.toValue === prevZone.zoneLabel)) {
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
  const knownInChars = (cIn?.characters ?? []).filter((c) => isKnownValue(c.position) && inFrame(workspace, shot, c.characterName));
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
  const inProps = (cIn?.propHolders ?? []).filter((p) => holderKnown(cIn, p));
  const outProps = target === "video" ? (cOut?.propHolders ?? []).filter((p) => holderKnown(cOut, p)) : [];
  const propTransfers = changes.filter((c) => c.kind === "prop_transfer");
  const propNotes: string[] = [];
  let hasPlacement = false;
  for (const p of inProps) {
    const outMatch = outProps.find((o) => sameProp(o, p));
    const describe = (item: typeof p) => {
      const hand = item.hand === "left" ? "左手" : item.hand === "right" ? "右手"
        : item.hand === "both" ? "双手" : "";
      return [item.holder, hand, isKnownValue(item.state) ? item.state : ""].filter(Boolean).join("·");
    };
    const start = placement(workspace, shot, cIn, p);
    const end = outMatch && placement(workspace, shot, cOut, outMatch);
    if (start || end) {
      hasPlacement = true;
      const phrase = (item: PropOwnership, place?: string) => place
        ? [place, isKnownValue(item.state) ? item.state : ""].filter(Boolean).join("，")
        : "由" + describe(item) + "持有";
      propNotes.push(p.propName + "开场" + phrase(p, start) + (outMatch ? "，收镜" + phrase(outMatch, end) : ""));
      continue;
    }
    if (!outMatch) {
      propNotes.push(`${p.propName}开场由${describe(p)}持有`);
      continue;
    }
    const ownership = !sameHolder(outMatch, p)
      ? `${p.propName}开场由${p.holder}持有，收镜交到${outMatch.holder}手上`
      : `${p.propName}始终由${p.holder}持有`;
    const details = describe(p) === p.holder && describe(outMatch) === outMatch.holder
      ? "" : `（开场${describe(p)}，收镜${describe(outMatch)}）`;
    propNotes.push(ownership + details);
  }
  for (const outP of outProps) {
    if (!inProps.some((i) => sameProp(i, outP))) {
      const end = placement(workspace, shot, cOut, outP);
      if (end) hasPlacement = true;
      propNotes.push("收镜时" + outP.propName + (end || "由" + outP.holder + "持有"));
    }
  }
  if (propNotes.length > 0) {
    clauses.push((hasPlacement ? "道具位置与归属：" : "道具持有人：") + propNotes.join("；"));
  }

  // 5. Explicit allowed changes in this shot
  if (changes.length > 0) {
    const changeLines = changes.filter(c => target === "video" || c.kind !== "prop_transfer").map((c) => {
      if (
        c.kind === "prop_transfer" && c.fromHand !== "none" && c.toHand !== "none" &&
        isKnownValue(c.fromHolder) && isKnownValue(c.toHolder) &&
        c.propName &&
        c.fromHolder &&
        c.toHolder &&
        !c.summary.includes(c.toHolder)
      ) {
        return `${c.propName}从${c.fromHolder}交到${c.toHolder}手上（${c.summary}）`;
      }
      return c.summary;
    });
    if (changeLines.length) clauses.push(`本镜允许变化：${changeLines.join("；")}`);
  } else if (propTransfers.length === 0 && (inProps.length > 0 || lightNotes.length > 0)) {
    clauses.push("本镜禁止未声明的换场、开关灯或道具换手");
  }

  // 6. Concrete ending character blocking if specified
  const knownOutChars = (cOut?.characters ?? []).filter((c) => isKnownValue(c.position));
  if (knownOutChars.length > 0) {
    const outPosStr = knownOutChars.map((c) => `${c.characterName}（${[c.position, isKnownValue(c.facing) ? `朝向${c.facing}` : "", isKnownValue(c.posture) ? c.posture : ""].filter(Boolean).join("、")}）`).join("、");
    clauses.push(`收镜站位：${outPosStr}`);
  }

  return clauses;
}
