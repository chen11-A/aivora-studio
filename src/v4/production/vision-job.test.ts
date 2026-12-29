import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { describe, it, expect, vi } from "vitest";
import { createProject, openProject, type ProjectCommand, type ProjectRepository } from "../core";
import { importMedia, type MediaTools } from "../media";
import type { TimelineDocument } from "../timeline";
import { WorkerExtras } from "../app/worker-extras";
import { DispatchLedger, type ModelCapability, type PreparedRequest } from "../providers";
import type { EvidenceApproval, ObservationResponse } from "../observations";
import { dispatchVisionObservationJob, type VisionObservationDependencies } from "./vision-job";

const tools: MediaTools = { ffmpegPath: process.env.AIVORA_V4_FFMPEG ?? "ffmpeg", ffprobePath: process.env.AIVORA_V4_FFPROBE ?? "ffprobe" };
const timeline: TimelineDocument = { version: 1, frameRate: { num: 30, den: 1 }, width: 320, height: 180, tracks: [] };
type Repo = ProjectRepository<TimelineDocument>;
function edit(repo: Repo, command: ProjectCommand<TimelineDocument>) {
  return repo.execute({ command, expectedRevision: repo.snapshot().revision, operationId: randomUUID() });
}
const cap: ModelCapability = {
  scope: { provider: "openai", accountId: "fixture-account", credentialRevision: "1", billingScope: "fixture-billing",
    remoteProjectId: "fixture-project", model: "fixture-model", modelVersion: "fixture-model-1", apiVersion: "v1" },
  task: "vision", sourceUrl: "https://developers.openai.com/api/docs/guides/images-vision",
  checkedAt: 0, expiresAt: 5000, status: "verified", visionImages: true,
};
describe("F08 real local observation-to-vision job and durable review inbox (injected transport)", () => {
  it("binds only approved real PNG/JPEG, rejects stale/tampered evidence and malformed responses, retains ledger and stale history without adopting", async () => {
    const root = mkdtempSync(join(tmpdir(), "v4-vision-job-")), dir = join(root, "project");
    const script = "私密剧本-甲把钥匙放下。";
    let repo = createProject(dir, { title: "fixture", scriptText: script, timeline, episodes: [{ id: "e", title: "第一集" }] });
    const extras = new WorkerExtras();
    const ledger = new DispatchLedger(join(root, "global.sqlite"));
    try {
      const picture = join(root, "picture.mp4");
      execFileSync(tools.ffmpegPath, ["-v", "error", "-f", "lavfi", "-i", "color=red:s=320x180:r=30:d=1",
        "-f", "lavfi", "-i", "color=blue:s=320x180:r=30:d=1", "-filter_complex", "[0:v][1:v]concat=n=2:v=1:a=0",
        "-c:v", "libx264", "-threads", "1", picture]);
      const { id, kind, name, relativePath, sha256, byteLength, durationTick } = await importMedia(picture, dir, tools);
      edit(repo, { type: "addAsset", asset: { id, kind, name, relativePath, sha256, byteLength, durationTick } });
      const scriptRevision = repo.snapshot().film.scriptRevision;
      edit(repo, { type: "setFilmOutline", outline: { id: "o", scriptRevision, scenes: [{ id: "s", title: "室内", episodeId: "e" }],
        entities: [{ id: "a", kind: "character", name: "甲" }],
        beats: [{ id: "b", sceneId: "s", kind: "action", text: script, sourceStart: 0, sourceEnd: script.length }] } });
      edit(repo, { type: "addDirectorProposal", proposal: { id: "p", outlineId: "o", scriptRevision,
        shots: [{ id: "shot", title: "动作", sceneId: "s", beatIds: ["b"], lines: [], durationTick: 480000, referenceEntityIds: ["a"] }] } });
      edit(repo, { type: "adoptDirectorProposal", proposalId: "p" });
      edit(repo, { type: "addShotTake", take: { id: "take", shotId: "shot", assetId: id, scriptRevision, outlineId: "o",
        proposalId: "p", referenceCandidateIds: [], sourceInTick: 0, sourceOutTick: 480000 } });
      edit(repo, { type: "adoptShotTake", takeId: "take" });
      edit(repo, { type: "addShotTake", take: { ...repo.snapshot().production.takes[0]!, id: "alternate" } });
      const snapshot = repo.snapshot();
      const bundle = join(root, "local-evidence");
      const observation = await extras.execute({ kind: "observe", projectId: snapshot.project.id, revision: snapshot.revision,
        selection: { purpose: "take-review", takeId: "take" }, outputPath: bundle }, { repo, directory: dir, snapshot, tools });
      if (observation.kind !== "observation") throw Error("missing observation");
      const { manifest, observationId } = observation;
      expect(manifest.frames.length).toBeGreaterThan(2);
      const frame = manifest.frames[0]!;
      const approval: EvidenceApproval = { projectId: snapshot.project.id, basisDigest: manifest.basisDigest, evidenceDigest: manifest.evidenceDigest,
        selection: { kind: "frames", frameIds: [frame.id] } };
      const prepare = (approved: EvidenceApproval | null = approval) =>
        extras.prepareVisionObservation(repo, observationId, cap, approved, 512, undefined, 1000);
      await expect(prepare(null)).rejects.toThrow("批准");
      await expect(prepare({ ...approval, selection: { kind: "frames", frameIds: ["frame-99"] } })).rejects.toThrow();
      await expect(extras.prepareVisionObservation(repo, "arbitrary-file-path", cap, approval, 512)).rejects.toThrow("会话");
      const request = await prepare();
      const content = JSON.parse(request.body).input[0].content as { type: string; image_url?: string; text?: string }[];
      expect(content).toHaveLength(2);
      const bytes = readFileSync(join(bundle, frame.fileName));
      const pixel = execFileSync(tools.ffmpegPath, ["-v", "error", "-i", join(bundle, frame.fileName),
        "-vf", "crop=2:2:160:90,scale=1:1,format=rgb24", "-frames:v", "1", "-f", "rawvideo", "-"]);
      expect(pixel[0]).toBeGreaterThan(180); expect(pixel[2]).toBeLessThan(60);
      expect(content[1]!.image_url).toBe("data:image/png;base64," + bytes.toString("base64"));
      expect(request.body).not.toContain(script); expect(request.body).not.toContain(bundle);
      expect(content[0]!.text).toContain(frame.id);
      expect(content[0]!.text).not.toContain(manifest.frames.at(-1)!.id);
      expect(JSON.parse(request.body).store).toBe(false);
      expect(JSON.parse(request.body).text.format.schema.required).toEqual(["outcome", "findings"]);
      expect(JSON.parse(request.body).text.format.schema.properties.outcome.enum).toEqual(["findings", "no-reportable-findings", "insufficient-evidence"]);
      let late = false, wrongFrame = false, routeChanges = false, routeChanged = false, response = 0;
      let override: object | undefined;
      const transport = vi.fn(async (url: string) => {
        expect(url).toBe("https://api.openai.com/v1/responses");
        if (late) edit(repo, { type: "renameProject", title: "new version" });
        if (routeChanges) routeChanged = true;
        const frameId = wrongFrame ? manifest.frames.at(-1)!.id : frame.id;
        return Response.json({ id: "response-" + ++response, model: cap.scope.modelVersion, status: "completed",
          output: [{ type: "message", role: "assistant", status: "completed", content: [{ type: "output_text",
            text: JSON.stringify(override ?? { outcome: "findings", findings: [{ kind: "suggestion", text: "请人工核对红色画面。", frameIds: [frameId], confidence: 0.7 }] }) }] }] });
      });
      function deps(job: PreparedRequest): VisionObservationDependencies {
        return { ledger, currentCapability: () => routeChanged ? { ...cap, scope: { ...cap.scope, credentialRevision: "2" } } : cap, approval: { requestId: job.id, maxMicrosUsd: 5, expiresAt: 3000 },
          verifyCreditOnly: () => ({ requestId: job.id, billingScope: cap.scope.billingScope, proofId: "synthetic-proof-" + job.id,
            availableMicrosUsd: 100, boundMicrosUsd: 5, expiresAt: 3000, funding: "provider-enforced-credits-only" }),
          resolveCredential: () => "synthetic-not-real-secret", transport, timeoutMs: 1000, now: () => 1000 };
      }
      await expect(dispatchVisionObservationJob(repo, request, { ...deps(request), verifyCreditOnly: undefined })).rejects.toThrow("赠金");
      await expect(dispatchVisionObservationJob(repo, request, { ...deps(request), approval: null })).rejects.toThrow("授权");
      await expect(dispatchVisionObservationJob(repo, { ...request }, deps(request))).rejects.toThrow("后端准备");
      routeChanged = true;
      await expect(dispatchVisionObservationJob(repo, request, deps(request))).rejects.toThrow("账户");
      routeChanged = false;
      const cancellation = new AbortController(); cancellation.abort();
      await expect(dispatchVisionObservationJob(repo, request, { ...deps(request), signal: cancellation.signal })).rejects.toThrow();
      expect(transport).not.toHaveBeenCalled();
      expect(ledger.find(request.id)).toBeUndefined();
      const path = join(bundle, frame.fileName);
      writeFileSync(path, Buffer.alloc(bytes.length, 7));
      await expect(dispatchVisionObservationJob(repo, request, deps(request))).rejects.toThrow("摘要");
      writeFileSync(path, bytes);
      const managed = repo.resolveAssetPath(id), original = readFileSync(managed);
      writeFileSync(managed, Buffer.alloc(original.length, 8));
      await expect(dispatchVisionObservationJob(repo, request, deps(request))).rejects.toThrow("原始视频");
      writeFileSync(managed, original);
      expect(transport).not.toHaveBeenCalled();
      expect(await dispatchVisionObservationJob(repo, request, deps(request))).toMatchObject({
        observer: { kind: "vlm", requestId: request.id, responseId: "response-1", approvedFrameIds: [frame.id], modelVersion: cap.scope.modelVersion },
        outcome: "findings", findings: [{ kind: "suggestion", frameIds: [frame.id] }], status: "current", evidenceOnly: true,
      });
      expect(ledger.find(request.id)).toMatchObject({ state: "candidate", response_id: "response-1" });
      expect(repo.snapshot()).toEqual(snapshot);
      await expect(dispatchVisionObservationJob(repo, request, deps(request))).rejects.toThrow("重复");
      expect(transport).toHaveBeenCalledTimes(1);
      const malformed = await prepare(); wrongFrame = true;
      await expect(dispatchVisionObservationJob(repo, malformed, deps(malformed))).rejects.toThrow("业务校验");
      expect(ledger.find(malformed.id)?.state).toBe("uncertain"); expect(repo.listObservations()).toHaveLength(1);
      wrongFrame = false;
      for (const outcome of ["no-reportable-findings", "insufficient-evidence"] as const) {
        override = { outcome, findings: [] };
        const empty = await prepare();
        expect(await dispatchVisionObservationJob(repo, empty, deps(empty))).toMatchObject({
          outcome, findings: [], status: "current", evidenceOnly: true,
          observer: { requestId: empty.id, approvedFrameIds: [frame.id] },
        });
        expect(ledger.find(empty.id)?.state).toBe("candidate");
        expect(repo.snapshot()).toEqual(snapshot);
      }
      for (const invalid of [{ findings: [] }, { outcome: "findings", findings: [] },
        { outcome: "insufficient-evidence", findings: [{ kind: "fact", text: "错误的混合结果", frameIds: [frame.id], confidence: 1 }] }]) {
        override = invalid;
        const invalidJob = await prepare();
        await expect(dispatchVisionObservationJob(repo, invalidJob, deps(invalidJob))).rejects.toThrow("业务校验");
        expect(ledger.find(invalidJob.id)?.state).toBe("uncertain");
        expect(repo.listObservations()).toHaveLength(3);
      }

      const comparison = await extras.execute({ kind: "observe", projectId: snapshot.project.id, revision: snapshot.revision,
        selection: { purpose: "comparison", alternateTakeId: "alternate" }, outputPath: join(root, "comparison") }, { repo, directory: dir, snapshot, tools });
      if (comparison.kind !== "observation") throw Error("missing comparison");
      const oneSide = comparison.manifest.frames.find(f => f.targetIndex === 0)!;
      const comparisonApproval: EvidenceApproval = { projectId: snapshot.project.id, basisDigest: comparison.manifest.basisDigest,
        evidenceDigest: comparison.manifest.evidenceDigest, selection: { kind: "frames", frameIds: [oneSide.id] } };
      const compare = () => extras.prepareVisionObservation(repo, comparison.observationId, cap, comparisonApproval, 512, undefined, 1000);
      const partial = await compare();
      expect(JSON.parse(partial.body).text.format.schema.properties.outcome.enum).toEqual(["findings", "insufficient-evidence"]);
      expect(JSON.parse(partial.body).input[0].content[0].text).toContain("只能报告已提供画面的单侧观察");
      override = { outcome: "no-reportable-findings", findings: [] };
      await expect(dispatchVisionObservationJob(repo, partial, deps(partial))).rejects.toThrow("业务校验");
      expect(ledger.find(partial.id)?.state).toBe("uncertain");
      const limited = await compare();
      override = { outcome: "insufficient-evidence", findings: [] };
      const limitedRecord = await dispatchVisionObservationJob(repo, limited, deps(limited));
      expect(limitedRecord).toMatchObject({ outcome: "insufficient-evidence", findings: [], status: "current" });
      expect(repo.snapshot()).toEqual(snapshot);
      expect(repo.listObservations()).toHaveLength(4);
      override = undefined;
      const accountLate = await prepare(); routeChanges = true;
      const switched = await dispatchVisionObservationJob(repo, accountLate, deps(accountLate));
      expect(switched.status).toBe("stale");
      expect(ledger.find(accountLate.id)?.state).toBe("stale");
      expect(repo.snapshot()).toEqual(snapshot);
      routeChanges = false; routeChanged = false;
      const sheet = await prepare({ ...approval, selection: { kind: "sheet" } });
      const sheetBody = JSON.parse(sheet.body).input[0].content;
      expect(sheetBody).toHaveLength(2);
      expect(sheetBody[1].image_url).toBe("data:image/jpeg;base64," + readFileSync(join(bundle, manifest.sheet.fileName)).toString("base64"));
      late = true;
      override = { outcome: "insufficient-evidence", findings: [] };
      const stale = await dispatchVisionObservationJob(repo, sheet, deps(sheet));
      expect(stale.status).toBe("stale"); expect(stale.evidenceOnly).toBe(true);
      expect(ledger.find(sheet.id)?.state).toBe("stale");
      expect(repo.listObservations().map(item => item.record.status)).toEqual(Array(6).fill("stale"));
      expect(repo.snapshot().timeline).toEqual(snapshot.timeline);
      expect(repo.snapshot().production).toEqual(snapshot.production);
      await expect(prepare()).rejects.toThrow("修订");
      repo.close(); repo = openProject(dir);
      expect(repo.listObservations()).toHaveLength(6);
      expect(repo.listObservations()[5]!.record).toEqual(stale);
      expect(repo.listObservations()[1]!.record).toMatchObject({ outcome: "no-reportable-findings", findings: [], status: "stale" });
      expect(repo.listObservations()[3]!.record).toMatchObject({ ...limitedRecord, status: "stale" });
      const reopened = repo.listObservations()[0]!;
      const responseBody: ObservationResponse = { evidenceDigest: reopened.record.evidenceDigest, basisDigest: reopened.record.basisDigest,
        observer: reopened.record.observer, findings: reopened.record.findings, outcome: reopened.record.outcome };
      const currentBasis = { ...manifest.basis, revision: repo.snapshot().revision };
      expect(() => repo.saveObservation(reopened.manifest, responseBody, currentBasis)).toThrow("账本回执");
      const receipt = ledger.find(request.id)!;
      expect(() => repo.saveObservation(reopened.manifest, responseBody, currentBasis, {
        receipt: { ...receipt, response_id: "unrelated" }, sourceStillVerified: true,
      })).toThrow("账本回执");
      expect(() => repo.saveObservation(reopened.manifest, { ...responseBody,
        findings: [{ kind: "fact", text: "改写旧回复", confidence: 0.8, frameIds: [frame.id] }] }, currentBasis, {
        receipt, sourceStillVerified: true,
      })).toThrow("请求 ID");
      expect(repo.listObservations()).toHaveLength(6);
    } finally { repo.close(); ledger.close(); rmSync(root, { recursive: true, force: true }); }
  }, 60000);
});
