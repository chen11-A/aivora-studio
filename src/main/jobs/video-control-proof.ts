import { requestedSeconds } from "./plan-duration-note";
import { createHash } from "node:crypto";
import type { GenerationPlan, LockedReferenceMediaItem } from "../../shared/types/jobs";
import type { LockedProviderSnapshot } from "./job-persistence";

type Encoded = { base64: string; mime: string };
const digest = (text: string, encoding: "utf8" | "base64" = "utf8") =>
  createHash("sha256").update(text, encoding).digest("hex");

export function bindVideoControls(plan: GenerationPlan, snapshot: LockedProviderSnapshot) {
  if (plan.kind !== "video") return;
  const locked = plan.lockedInput;
  const spatial = plan.visualInputs?.spatial;
  const slots = snapshot.requestSnapshot?.sentReferenceItems;
  const motion = locked.referenceVideoMediaPath && ["comfy-worker", "seedance-video"].includes(snapshot.protocol);
  if (plan.visualInputs && ["comfy-worker", "gemini-official"].includes(snapshot.protocol)) {
    const shown = plan.visualInputs.images;
    if (!slots || shown.length !== slots.length || shown.some((item,i) => !same(item, slots[i])) ||
        plan.visualInputs.video !== Boolean(motion) || (motion && !locked.referenceVideoMediaSha256))
      throw new Error("预览中的图像或运动参考与任务槽位不一致，请重新准备。");
  }
  Object.assign(snapshot, {
    controlPlan: {
      mode: locked.videoGenMode ?? "first_frame", hasSpatialPlan: !!spatial,
      spatialText: spatial?.text === true, spatialImage: spatial?.image === true,
      spatialMotion: spatial?.motion === true, slotsRecorded: !!slots,
      motion: motion ? locked.referenceVideoMediaSha256 ?? null : null,
      direction: plan.visualInputs?.direction,
      prompt: digest(locked.finalPrompt),
    },
  });
}

function same(a: LockedReferenceMediaItem, b?: LockedReferenceMediaItem) {
  return !!b && a.mediaPath === b.mediaPath && a.mediaSha256 === b.mediaSha256 &&
    a.assetId === b.assetId && a.role === b.role && a.slotIndex === b.slotIndex;
}

// The same provider HTTP wrapper still performs account, drift, cost and outbound checks.
// No API secret, URL, prompt text or image bytes are copied to the receipt.
export function googleVideoProof(plan: GenerationPlan, snapshot: LockedProviderSnapshot, first: Encoded | null,
  last: Encoded | null, multi: Encoded[], transport: typeof fetch) {
  const locked = plan.lockedInput;
  const mode = locked.videoGenMode ?? "first_frame";
  const fail = () => new Error("Google 视频请求的控制槽位与批准内容不一致，已阻止发送。");
  if (locked.referenceVideoMediaPath || locked.referenceVideoMediaSha256)
    throw new Error("本 Google 视频入口不发送动作视频，须重新选择输入并确认。");
  const slots = snapshot.requestSnapshot?.sentReferenceItems;
  const sources = locked.referenceItems ?? [];
  const encoded = mode === "multimodal_ref" ? multi : [first, last].filter((x): x is Encoded => !!x);
  if (!slots || slots.length !== encoded.length || encoded.length > 6) throw fail();
  if (mode === "multimodal_ref") {
    if (first || last || Math.min(sources.length, 6) !== slots.length || slots.some((r,i) => !same(r, sources[i]))) throw fail();
  } else {
    if (multi.length || !!first !== !!locked.referenceMediaPath ||
        (first && (!slots[0] || !same(slots[0], sources[0]) || slots[0].mediaPath !== locked.referenceMediaPath ||
          slots[0].mediaSha256 !== locked.referenceMediaSha256)) ||
        (locked.firstFrameMediaPath && (locked.referenceMediaPath !== locked.firstFrameMediaPath ||
          locked.referenceMediaSha256 !== locked.firstFrameMediaSha256))) throw fail();
    if (mode === "first_last") {
      if (!first || !last || slots[0]?.role !== "first_frame" || slots[1]?.role !== "last_frame" ||
          slots[1].mediaPath !== locked.lastFrameMediaPath || slots[1].mediaSha256 !== locked.lastFrameMediaSha256 ||
          !same(slots[1], sources.find(r => r.role === "last_frame"))) throw fail();
    } else if (last || locked.lastFrameMediaPath) throw fail();
  }
  let receipt: { payload: string; prompt: string; images: string[]; duration: string | null } | undefined;
  const fetcher: typeof fetch = (url, init) => {
    if (init?.method !== "POST" || typeof init.body !== "string") throw fail();
    const body = JSON.parse(init.body);
    const parts = Array.isArray(body.input) ? body.input : [];
    const seconds = requestedSeconds(snapshot.protocol, snapshot.modelId, locked.durationSec);
    if (seconds >= 3 && body.response_format?.duration !== seconds + "s") throw fail();
    if (body.model !== snapshot.modelId || body.response_format?.type !== "video" ||
        (encoded.length ? parts.length !== encoded.length + 1 || parts.at(-1)?.type !== "text" ||
          parts.at(-1)?.text !== locked.finalPrompt : body.input !== locked.finalPrompt) ||
        encoded.some((image,i) => parts[i]?.type !== "image" || parts[i]?.data !== image.base64 ||
          parts[i]?.mime_type !== image.mime)) throw fail();
    receipt = { payload: digest(init.body), prompt: digest(locked.finalPrompt),
      images: encoded.map(image => digest(image.base64, "base64")),
      duration: typeof body.response_format.duration === "string" ? body.response_format.duration : null };
    return transport(url, init);
  };
  return { fetcher, receipt: () => receipt };
}
