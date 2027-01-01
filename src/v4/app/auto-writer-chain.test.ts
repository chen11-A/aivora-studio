import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { instanceKey } from "../core/instance";
import { detached } from "../core/json";
import { createProject, openProject } from "../core/repository";
import { RuntimeStore } from "../providers";
import { digest } from "../providers/contracts";
import { activeEntries, writerPreview, type WriterEntry } from "../story/writer-session";
import type { WriterRound } from "../story/writers-room";
import type { TimelineDocument } from "../timeline";
import type { SingleCloudReview, Snapshot } from "./contracts";
import { executeMainCloudRequest, type MainCloudHost } from "./main-cloud";
import { ProviderSettingsStore } from "./provider-settings";
import { replayUnclaimedReceipts } from "./project-dialogs";
import { ingestProjectReceipts } from "./receipt-ingestor";
import { bindRequest, ownsRequest } from "./request-owner";
import { VisionApprovalSession } from "./vision-review";

vi.mock("electron", () => ({ dialog: {}, safeStorage: {} }));

const model = "gpt-4.1-mini";
const source = "Her hands cradled a mug. She put it down.";
const blocker = "第二镜杯子从手里跳到桌上，补出放下的过程。";
const rejected = "杯子忽然出现在桌面。";
const revised = "小雨双手放低杯子，杯底落桌再松手。";
function draft(round: 1 | 2, action: string, analysis: string) {
  const first = {
    title: "捧杯", location: "房间", cast: ["小雨"], props: ["杯子"], framing: "wide", camera: "向窗",
    focus: "小雨", action: "她捧着杯子。", speaker: "", line: "", start: "双手捧杯", end: "仍在手中",
    holderIn: "小雨", holderOut: "小雨", reveal: "握杯", withhold: "", seconds: 3, sourceQuote: "cradled a mug",
  };
  const second = { ...first, title: "放下", framing: "close", action, focus: "杯子", reveal: "不再握杯",
    holderOut: "桌面", end: "杯在桌上", seconds: 4, sourceQuote: "She put it down." };
  return { round, analysis: [analysis], shots: [first, second], art: [{ name: "杯子", look: "搪瓷白杯" }] };
}

it.each([
  { name: "改动作后独立重审，明确采用并重开才能按重修链核价首镜", changed: true, stagingNotes: "" },
  { name: "终审后仅改机位景别，按本地调度核价但保留原审结论", changed: true,
    stagingNotes: "1|机位|桌侧窄景，保持同轴\n1|景别|近景" },
  { name: "只改分析不改变送审正文，拦截重复审稿", changed: false, stagingNotes: "" },
])("编剧退回与收件恢复 · $name", async ({ changed, stagingNotes }) => {
  const root = mkdtempSync(join(tmpdir(), "v4-writer-chain-"));
  const directory = join(root, "project"), owners = join(root, "owners");
  const store = new RuntimeStore(join(root, "runtime.sqlite"));
  let repo = createProject<TimelineDocument>(directory, {
    title: "杯子", scriptText: source, episodes: [{ id: "one", title: "第一集" }],
    timeline: { version: 1, width: 640, height: 360, audioMode: "native", frameRate: { num: 30, den: 1 },
      tracks: [{ id: "main", kind: "video", clips: [] }] },
  });
  const replies = [
    draft(1, "她把杯子放下。", "首稿分析"),
    draft(2, rejected, "第一次改稿分析"),
    { round: 3, analysis: ["缺少触桌动作"], pass: false, blockers: [blocker] },
    draft(2, changed ? revised : rejected, "第二次改稿分析"),
    { round: 3, analysis: ["相邻镜手物连续"], pass: true, blockers: [] },
  ];
  const bodies: string[] = [];
  const transport = vi.fn(async (_url: string, init: RequestInit) => {
    if (init.method !== "POST" || typeof init.body !== "string") throw Error("意外请求");
    const answer = replies[bodies.length];
    bodies.push(init.body);
    if (!answer) throw Error("超出离线响应数量");
    return Response.json({ id: "resp_" + bodies.length, model, status: "completed", output: [{
      type: "message", role: "assistant", status: "completed",
      content: [{ type: "output_text", text: JSON.stringify(answer) }],
    }] });
  });
  vi.stubGlobal("fetch", transport);
  try {
    const scope = { provider: "openai" as const, accountId: "offline", credentialRevision: "one",
      billingScope: "unverified", remoteProjectId: "proj_fixture" };
    store.setPolicy({ grantOnlyMode: false });
    store.saveAccount({ scope, label: "离线", fundingTier: "tier3_unverified", grantCeilingMicrosUsd: 0,
      keyCipher: "fixture-fake-key", checkedAt: Date.now(),
      models: [{ id: model, version: model, methods: [], status: "listed-only" }] });
    store.setRoute({ task: "director", accountId: scope.accountId, credentialRevision: scope.credentialRevision, modelId: model });
    const providers = new ProviderSettingsStore(store, { secureStorageAvailable: () => true,
      decryptSecret: v => v, encryptSecret: v => v, transport: async () => { throw Error("不应发现目录"); } });
    const instance = () => instanceKey(directory);
    const runtime = Object.create(store) as RuntimeStore;
    runtime.authorizeRequest = (...args) => {
      bindRequest(owners, args[0].id, instance());
      return store.authorizeRequest(...args);
    };
    const tools = { ffmpegPath: "", ffprobePath: "" };
    const project = () => ({ kind: "project" as const, directory, snapshot: repo.snapshot() });
    const host: MainCloudHost = {
      runtimeStore: runtime, providers, vision: new VisionApprovalSession(), sessionEpoch: 1,
      instanceKey: instance(), currentInstance: instance, ownsRequest: id => ownsRequest(owners, id, instance()),
      stagingRoot: root, mediaTools: () => tools, getPendingBatch: () => undefined,
      setPendingBatch: () => undefined, setActiveController: () => undefined,
      send: async msg => {
        if (msg.kind === "snapshot") return project();
        if (msg.kind !== "ingestReceipts" || msg.projectId !== repo.snapshot().project.id) throw Error("意外工程操作");
        const claimedIds = await ingestProjectReceipts(repo, msg.receipts, tools);
        return { kind: "receiptsIngested", directory, snapshot: repo.snapshot(), claimedIds };
      },
    };
    const projectId = repo.snapshot().project.id;
    const quote = async (round: WriterRound) => {
      const response = await executeMainCloudRequest({ kind: "cloudWriter", projectId, revision: repo.snapshot().revision,
        brief: "按原作拍出两个连续动作", targetSeconds: 7, round }, host);
      if (response.kind !== "cloudReview") throw Error("未返回本地报价");
      expect(response.review.reason).toBeUndefined();
      return response.review;
    };
    const replay = () => replayUnclaimedReceipts(store, owners, instance, host.send, project());
    const confirm = (q: SingleCloudReview, stamp = q.independentWork?.stamp) => executeMainCloudRequest({
      kind: "confirmCloud", projectId, revision: q.revision, consent: true, digest: q.digest,
      paidLimitMicrosUsd: q.ceilingMicrosUsd, ...(stamp ? { preserveReviewStamp: stamp } : {}),
    }, host);
    const reviews: SingleCloudReview[] = [];
    let held = 0;
    for (const round of [1, 2, 3, 2, 3] as const) {
      const n = reviews.length;
      if (n === 4 && !changed) {
        await expect(quote(3)).rejects.toThrow("相同请求内容");
        break;
      }
      if (n === 3) {
        const stale = await quote(2);
        await expect(confirm(stale, reviews[2]!.independentWork!.stamp)).rejects.toThrow("保留全部旧预占");
        expect(store.ledger.find(stale.requestId)).toBeFalsy();
      }
      const q = await quote(round);
      expect(transport).toHaveBeenCalledTimes(n);
      if (n) expect(q.independentWork).toMatchObject({ heldMicrosUsd: held, count: n });
      if (n === 3) {
        expect(q.requestText).toContain(rejected);
        expect(q.requestText).toContain(blocker);
      }
      if (n === 4) {
        expect(q.requestText).toContain(revised);
        expect(q.requestText).not.toContain(blocker);
        expect(q.requestText).not.toContain("第二次改稿分析");
      }
      expect((await confirm(q)).kind).toBe("project");
      expect(transport).toHaveBeenCalledTimes(n + 1);
      expect(digest(bodies[n]!)).toBe(q.bodySha256);
      await expect(confirm(q)).rejects.toThrow();
      expect(activeEntries(repo.snapshot())).toHaveLength(n);
      expect(store.listUnclaimedReceipts(projectId).map(r => r.requestId)).toEqual([q.requestId]);
      if (n === 2) {
        // A crash between writing the denial to the runtime and projecting it into the project.
        repo.close();
        repo = openProject<TimelineDocument>(directory);
        await expect(quote(3)).rejects.toThrow("相同请求内容");
      }
      const recovered = await replay();
      expect(recovered.lastProjectWarning).toBeUndefined();
      expect(store.listUnclaimedReceipts(projectId)).toEqual([]);
      expect((await replay()).snapshot.revision).toBe(recovered.snapshot.revision);
      const entries = activeEntries(recovered.snapshot);
      expect(entries).toHaveLength(n + 1);
      expect(entries[n]).toMatchObject({ requestId: q.requestId, responseId: "resp_" + (n + 1),
        parentId: reviews.at(-1)?.requestId ?? null, bodyDigest: q.bodySha256, result: replies[n] });
      if (n === 2) await expect(quote(3)).rejects.toThrow("按顺序");
      reviews.push(q);
      held += q.ceilingMicrosUsd;
      expect(store.ledger.scopeUsage(scope.billingScope)).toEqual({ heldMicrosUsd: held, settledMicrosUsd: 0 });
    }
    if (changed) await expect(quote(2)).rejects.toThrow("按顺序");
    expect(transport).toHaveBeenCalledTimes(changed ? 5 : 4);
    expect(new Set(bodies).size).toBe(reviews.length);
    expect(repo.snapshot().project.scriptText).toBe(source);
    expect(repo.snapshot().shots).toEqual([]);
    for (const q of reviews) expect(store.ledger.find(q.requestId)).toMatchObject({
      state: "candidate", bound_micros_usd: q.ceilingMicrosUsd,
    });
    if (changed) {
      const original = repo.snapshot();
      const reviewed = writerPreview(original, activeEntries(original)[3]!);
      repo.execute({ operationId: randomUUID(), expectedRevision: repo.snapshot().revision,
        command: { type: "adoptWriterDraft", draftId: reviews[3]!.requestId, reviewId: reviews[4]!.requestId,
          planReviewed: true, ...(stagingNotes ? { stagingNotes } : {}) } });
      repo.close();
      repo = openProject<TimelineDocument>(directory);
      const adopted = repo.snapshot();
      expect(adopted.film.scriptRevision).toBe("draft-" + reviews[3]!.requestId);
      expect(adopted.project.scriptText).toContain(revised);
      expect(adopted.film.scriptSources[0]!.text).toBe(source);
      const google = { ...scope, provider: "google" as const, accountId: "offline-video", remoteProjectId: "offline-google" };
      const video = "gemini-omni-1.2-flash";
      store.saveAccount({ scope: google, label: "离线视频", fundingTier: "tier3_unverified", grantCeilingMicrosUsd: 0,
        keyCipher: "fixture-fake-video-key", checkedAt: Date.now(),
        models: [{ id: video, version: video, methods: ["generateContent"], status: "listed-only" }] });
      store.setRoute({ task: "video", modelId: video, accountId: google.accountId, credentialRevision: google.credentialRevision });
      const request = { kind: "cloudVideo" as const, projectId, revision: adopted.revision, shotId: adopted.shots[0]!.id };
      const preview = await executeMainCloudRequest(request, host);
      if (preview.kind !== "cloudReview") throw Error("未返回首镜核价");
      expect(preview.review).toMatchObject({ provider: "google", model: video, media: [],
        independentWork: { count: 5, heldMicrosUsd: held } });
      expect(preview.review.reason).toBeUndefined();
      expect(preview.review.requestText).toContain("构图");
      expect(preview.review.requestText).toContain("搪瓷白杯");
      expect(store.ledger.find(preview.review.requestId)).toBeFalsy();
      expect(adopted.film.writers!.entries).toEqual(original.film.writers!.entries);
      if (stagingNotes) {
        expect(adopted.film.writers!.staging).toEqual({ draftId: reviews[3]!.requestId, reviewId: reviews[4]!.requestId,
          notes: stagingNotes, notesSha256: digest(stagingNotes) });
        expect(adopted.project.scriptText).toBe(reviewed.film.script);
        expect(adopted.stage.worlds[0]!.cameras).not.toEqual(reviewed.layout.worlds[0]!.cameras);
        expect(preview.review.requestText).toContain("桌侧窄景，保持同轴");
      }

      const corruptions: Array<(chain: WriterEntry[]) => void> = [
        chain => { chain[2]!.sourceId = adopted.film.scriptRevision; },
        chain => { chain[3]!.parentId = chain[0]!.requestId; },
        chain => { chain[2]!.episodeId = "different-episode"; },
        chain => { chain[3]!.bodyDigest = chain[1]!.bodyDigest; },
        chain => { chain[4]!.stageNotes = "伪造终审排练"; },
        chain => { chain[4]!.result = { round: 3, pass: false, blockers: [blocker], analysis: ["退回"] }; },
        chain => { chain[4]!.result = { round: 3, pass: true, blockers: [], analysis: ["伪造通过记录"] }; },
      ];
      const rejectSnapshot = async (snapshot: Snapshot) => {
        const damaged: MainCloudHost = { ...host, send: async msg => {
          if (msg.kind !== "snapshot") throw Error("核价不得写入");
          return { kind: "project", directory, snapshot };
        } };
        await expect(executeMainCloudRequest(request, damaged)).rejects.toThrow("旧单归属");
      };
      for (const corrupt of corruptions) {
        const snapshot = detached(adopted);
        corrupt(snapshot.film.writers!.entries);
        await rejectSnapshot(snapshot);
      }
      if (stagingNotes) {
        const edits: Array<(s: Snapshot) => void> = [
          s => { s.film.writers!.staging!.draftId = reviews[1]!.requestId; },
          s => { s.film.writers!.staging!.reviewId = reviews[2]!.requestId; },
          s => { s.film.writers!.staging!.notes += "\n1|造型|杯子=蓝色陶杯"; },
          s => {
            const note = s.film.writers!.staging!;
            note.notes = "1|机位|背向窗台";
            note.notesSha256 = digest(note.notes);
          },
          s => { s.stage.worlds[0]!.cameras[0]!.fov += 1; },
          s => { delete s.film.writers!.staging; },
        ];
        for (const edit of edits) {
          const snapshot = detached(adopted);
          edit(snapshot);
          await rejectSnapshot(snapshot);
        }
      }
      expect(transport).toHaveBeenCalledTimes(5);
      expect(store.ledger.scopeUsage(scope.billingScope)).toEqual({ heldMicrosUsd: held, settledMicrosUsd: 0 });
    }
  } finally {
    vi.unstubAllGlobals();
    repo.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
