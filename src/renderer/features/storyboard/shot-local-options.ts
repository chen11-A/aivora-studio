import { isImageMediaPath, isSvgPlaceholderPath } from "@shared/media-selection";
import { taskAvailability } from "@shared/task-availability";
import type { Shot, Take } from "@shared/types/domain";
import type { ModelCenterSnapshot } from "@shared/types/provider";

export function trialStill(t: Take) {
  return !t.rejected && t.kind === "image" && !isSvgPlaceholderPath(t.mediaPath) &&
    !t.providerInfo?.includes("[3D预演垫图]") &&
    (/\.(?:png|jpe?g|webp)(?:\?|$)/i.test(t.mediaPath) || /^data:image\/(?:png|jpe?g|webp);/i.test(t.mediaPath));
}

/** Project the two shot bindings onto a read-only copy. Never write or auto-fill the user's routes. */
export function shotLocalOptions(snapshot: ModelCenterSnapshot | null | undefined, shot: Shot, takes: Take[]) {
  const scoped = snapshot && shot.modelOverride ? {
    ...snapshot,
    routing: {
      ...snapshot.routing,
      image: shot.modelOverride.image ?? snapshot.routing.image,
      video: shot.modelOverride.video ?? snapshot.routing.video,
    },
  } : snapshot;
  const capabilities = (["image", "video"] as const).map((cap) => ({
    cap,
    source: shot.modelOverride?.[cap] ? "本镜指定" : "默认",
    ...taskAvailability(scoped, cap),
  }));
  const visual = takes.filter((t) => t.shotId === shot.id && (t.kind === "image" || t.kind === "video"));
  const stills = visual.filter((t) => !t.rejected && t.kind === "image" &&
    (isImageMediaPath(t.mediaPath) || t.mediaPath.startsWith("data:image/")));
  const raster = stills.filter(trialStill).sort((a, b) => b.versionNumber - a.versionNumber);
  const card = stills.find((t) => isSvgPlaceholderPath(t.mediaPath));
  const image = raster.find((t) => t.id === shot.selectedImageTakeId) ?? raster[0];
  const canAddCard = !shot.locked && !shot.selectedImageTakeId && !shot.selectedVideoTakeId && visual.length === 0;
  return { capabilities, raster, image, card, canAddCard };
}
