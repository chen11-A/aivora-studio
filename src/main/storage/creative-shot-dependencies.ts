import { createHash } from "node:crypto";
import { resolveEffectiveVariantChain } from "../../shared/asset-variant-tree";
import { resolveShotEffectiveZone } from "../../shared/continuity-validator";
import { resolveShotSceneAsset } from "../../shared/prompt-compiler";
import { resolveSpeechOwner } from "../../shared/speech-selection";
import type { ProjectWorkspace, Shot } from "../../shared/types/domain";
import type { CreativeDependency } from "../../shared/types/creative-decision";
import type { VisualSpecVersion } from "../../shared/types/visual-spec";
import { resolveActiveAssetVariant, selectGroundedLockedAssets } from "../providers/ref-image-injector";
import { resolveEffectiveVisualSpec } from "../skills/visual-spec-snapshot";
import type { decisionMedia } from "./creative-decision-media";

export const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

// Prospective local bindings. Actual slots depend on the selected task and provider.
export function shotDependencies(ws: ProjectWorkspace, shots: Shot[], specs: VisualSpecVersion[],
  media: ReturnType<typeof decisionMedia>) {
  const assets = new Map(ws.assets.map(a => [a.id, a]));
  return shots.map(shot => {
    const spec = resolveEffectiveVisualSpec(ws, shot.id, { specs });
    const scene = ws.scenes.find(s => s.id === shot.sceneId);
    const references: string[] = [];
    const zones = (["in", "out"] as const).map(edge => ({
      zone: resolveShotEffectiveZone(ws, shot, edge),
      scene: resolveShotSceneAsset(ws, shot, edge)?.id,
      slots: selectGroundedLockedAssets(ws, shot, edge).map(a => a.id),
    }));
    const ids = new Set([...shot.characterAssetIds, ...(shot.propAssetIds ?? []),
      ...(shot.requiredRefAssetIds ?? []), ...spec.effective.referenceAssetIds,
      ...zones.flatMap(z => [z.scene, z.zone.sceneAssetId, ...z.slots])]);
    const bindings = [...ids].filter((id): id is string => !!id).map(id => {
      const a = assets.get(id);
      if (!a) {
        references.push("缺少素材 " + id);
        return [id, null];
      }
      const variant = resolveActiveAssetVariant(shot, a);
      const chain = resolveEffectiveVariantChain(a, variant?.id);
      const path = chain?.effectiveMediaPath ?? a.mediaPath;
      const hash = path ? media.read(path) : null;
      const positions = zones.flatMap((z, i) => z.slots.includes(id) ? [i === 0 ? "入" : "出"] : []);
      const role = positions.length ? positions.join("/") + "镜参考" : "关联";
      references.push([role, a.name + " (" + id + ")", chain?.combinedLabel,
        chain?.inheritedMediaFromLabel ? "继承 " + chain.inheritedMediaFromLabel : "",
        shot.requiredRefAssetIds?.includes(id) ? "必需" : "",
        hash?.slice(0, 10) ?? (path ? "不可读" : "无图")].filter(Boolean).join(" · "));
      return [id, a.kind, a.name, a.description, a.lightingNotes, a.lockedRef, a.mediaPath,
        a.mediaSha256, shot.assetVariantMap?.[id], chain?.chain, path, hash];
    });
    const speakers = shot.dialogueTurns?.length ? shot.dialogueTurns : shot.dialogue.trim() ? [shot] : [];
    const voices = speakers.map(t => {
      const owner = resolveSpeechOwner(t, ws.assets);
      const id = t.speakerAssetId ?? owner?.speakerAssetId;
      const actor = id ? assets.get(id) : null;
      const ref = actor?.kind === "character" ? media.voice(actor) : null;
      references.push("声线 · " + (actor?.name ?? t.speaker) + " · " + (owner?.voiceId ?? "待核实") +
        (ref?.sha ? " · " + ref.sha.slice(0, 10) : ref?.invalid ? " · 参考音频不可读" : ""));
      return [id, owner, ref?.body];
    });
    const frame = ws.takes.find(t => t.shotId === shot.id && t.id === shot.selectedImageTakeId && !t.rejected);
    const frames = [frame?.mediaPath, shot.endFrameMediaPath, shot.referenceVideoPath].map((path, i) => {
      if (!path) return null;
      const hash = media.read(path);
      references.push(["首帧", "尾帧", "运动参考"][i] + " · " + (hash?.slice(0, 10) ?? "不可读"));
      return [path, hash];
    });
    const look = digest([ws.project.stylePreset, ws.project.aspectRatio, shot.sceneId, shot.orderIndex,
      spec.digest, zones, bindings, shot.requiredRefAssetIds, shot.selectedImageTakeId, frames]);
    const detail: CreativeDependency = {
      shotId: shot.id, title: [scene?.title, (shot.orderIndex + 1) + " · " + shot.title].filter(Boolean).join(" / "),
      references, locked: !!shot.locked, basis: digest([look, voices]),
    };
    return detail;
  });
}
