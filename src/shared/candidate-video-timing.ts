import { z } from "zod";
import { ShotPlaybackRateSchema } from "./types/v24-cinematics";

export const CandidateVideoTimingSchema = z.object({
  trimInSec: z.number().finite().min(0).max(60),
  trimOutSec: z.number().finite().min(0).max(60),
  playbackRate: ShotPlaybackRateSchema,
}).refine((value) => value.trimOutSec > value.trimInSec, "画面出点必须晚于入点");
export type CandidateVideoTiming = z.infer<typeof CandidateVideoTimingSchema>;
