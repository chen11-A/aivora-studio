import { expect, it } from "vitest";
import { measureDelivery } from "./delivery-learning";
import type { ProjectWorkspace } from "./types/domain";
import type { AssessedDispatch } from "./production-measures";

const record = {projectId: "p", episodeId: "e", status: "published", exportMode: "formal", createdAt: "2",
  techQcOk: true, contentQcOk: true, outputSha256: "abc", usage: [{ shotId: "s", takeId: "v", hash: "a" }]};
const stats = (records: unknown[]) => measureDelivery({
  project: {id: "p"}, shots: [{id: "s", episodeId: "e", selectedVideoTakeId: "other"}],
  takes: [{id: "v", shotId: "s", mediaSha256: "a", jobId: "j", kind: "video", durationSec: 4}],
  deliveryRecords: records,
} as unknown as ProjectWorkspace, [{
  kind: "video", channel: "local", jobId: "j", shotId: "s", outcome: "returned", decision: "unseen",
} as AssessedDispatch])[0]![1];

it("links the latest formal cut by media digest independently from the current selection and verdict", () => {
  expect(stats([record])).toMatchObject({firstUsed: 1, passed: 0, generated: 4, qualified: 0});
  expect(stats([{...record, status: "publishing"}]).unknownUse).toBe(1);
  expect(stats([record])).toMatchObject({unreviewed: 1, usedSeconds: 0, firstPassed: 0});
  expect(stats([{...record, exportMode: "preview"}]).firstUsed).toBe(0);
  expect(stats([record, {...record, createdAt: "3", usage: undefined}]).unknownUse).toBe(1);
  const warning = { ...record, createdAt: "3", techQcOk: false };
  expect(stats([warning]).unknownUse).toBe(1);
  expect(stats([record, warning]).unknownUse).toBe(1);
  expect(stats([warning, record]).firstUsed).toBe(0);
  expect(stats([record, { ...record, id: "different" }]).unknownUse).toBe(1);
  expect(stats([{ ...record, updatedAt: "5" }, { ...warning, updatedAt: "4" }]).firstUsed).toBe(1);
  expect(stats([record, { ...record, createdAt:"3", outputSha256:"" }]).unknownUse).toBe(1);
  expect(stats([{...record, usage: [{shotId: "s", takeId: "v", hash: "b"}]}]).firstUsed).toBe(0);
});
