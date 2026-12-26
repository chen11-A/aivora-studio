import { z } from "zod";

const field = z.string().trim().min(1).max(128).regex(/^[\p{L}\p{N}_.-]+$/u);
export const FlowReceiptSchema = z.object({
  // User-entered references are never used as remote credentials or dispatch IDs.
  remoteId:field.optional(),
  output:z.number().int().min(0).max(99999).optional(),
  credits:z.number().int().min(0).max(1000000).optional(),
  account:field.optional(),
  project:field.optional(),
  status:z.enum(["unknown","not-sent","submitted","returned"]),
  slotsChecked:z.boolean(),
  contextChecked:z.boolean(),
}).strict();
export type FlowReceipt = z.infer<typeof FlowReceiptSchema>;
export const FlowTaskSchema = z.object({
  id:z.string().uuid(),
  manifestSha:z.string().regex(/^[a-f0-9]{64}$/),
  promptSha:z.string().regex(/^[a-f0-9]{64}$/),
  createdAt:z.string().datetime(),
  model:z.string().max(128),
  seconds:z.number().positive(),
  slots:z.array(z.string().max(128)).max(8),
  revision:z.number().int().min(0),
  receipt:FlowReceiptSchema.optional(),
  updatedAt:z.string().datetime().optional(),
}).strict();
export type FlowTask = z.infer<typeof FlowTaskSchema> & { linkedVersions?:number[] };
export const FlowNotesQuerySchema = z.object({
  shotId:z.string().min(1).max(256),
  change:z.object({
    taskId:z.string().uuid(),
    revision:z.number().int().min(0),
    receipt:FlowReceiptSchema,
  }).strict().optional(),
}).strict();
export type FlowNotesQuery = z.infer<typeof FlowNotesQuerySchema>;
