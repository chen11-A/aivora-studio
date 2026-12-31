import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, expect } from "vitest";
import { createProject } from "../core";
import { compileAnimatic,proposeDirector } from "../director";
import { prepareRequest, type ModelCapability } from "../providers";
import {
  segmentSource, approveSegmentation, accountWhitespaceChunk, sourceHash,
  compileOutlineRequest, decodeOutlineResponse, assembleFilmOutline, confirmOutlineSpeakers,
  compileDirectorRequest, decodeDirectorResponse, directorScope, type ReferenceEvidence,
} from "./index";
import type { OutlineResponse, DirectorResponse } from "./schema";

const text = "甲拿起钥匙。\n甲：走吧。\n乙：等等！";
const episodes = [{ id: "e", title: "第一集" }];
const frameRate = { num: 30, den: 1 };
function approved(source = text, revision = "r1", boundaries?: number[]) {
  const manifest = segmentSource({ text: source, scriptRevision: revision, boundaries });
  return approveSegmentation(manifest, { sourceHash: manifest.sourceHash, chunkIds: manifest.chunks.map((chunk) => chunk.id) });
}
function quote(source: string, part: string, from = 0) {
  const start = source.indexOf(part, from);
  if (start < 0) throw new Error("test fixture");
  return { start, end: start + part.length, quote: part };
}
function fixture(revision = "r1") {
  const source = approved(text, revision);
  const request = compileOutlineRequest(source, source.chunks[0]!.id, { episodes, maxOutputTokens: 2048 });
  const response: OutlineResponse = {
    requestId: request.requestId, scriptRevision: revision, sourceHash: source.sourceHash, chunkId: request.data.chunk.id,
    entities: [
      { id: "a", kind: "character", name: "甲", evidence: quote(text, "甲") },
      { id: "b", kind: "character", name: "乙", evidence: quote(text, "乙") },
      { id: "key", kind: "prop", name: "钥匙", evidence: quote(text, "钥匙") },
    ],
    scenes: [{ id: "scene", episodeId: "e", title: "站台", locationId: null }],
    beats: [
      { id: "action", sceneId: "scene", kind: "action", text: "甲拿起钥匙。", evidence: quote(text, "甲拿起钥匙。"),
        speakerId: null, speakerEvidence: null, characterIds: ["a"], props: ["key"] },
      { id: "speech1", sceneId: "scene", kind: "dialogue", text: "走吧。", evidence: quote(text, "甲：走吧。"),
        speakerId: "a", speakerEvidence: quote(text, "甲", text.indexOf("\n")), characterIds: ["a"], props: [] },
      { id: "speech2", sceneId: "scene", kind: "dialogue", text: "等等！", evidence: quote(text, "乙：等等！"),
        speakerId: "b", speakerEvidence: quote(text, "乙"), characterIds: ["b"], props: [] },
    ],
    proposedExpansions: [{ beatId: "action", kind: "camera", description: "钥匙近景后切反应" }],
  };
  return { source, request, response };
}

function modelPlan(outline: ReturnType<typeof fixture>["source"], response: OutlineResponse, request: ReturnType<typeof fixture>["request"]) {
  const decoded = decodeOutlineResponse(request, response, outline.scope);
  const candidate = assembleFilmOutline(outline, [decoded], "outline");
  const film = confirmOutlineSpeakers(candidate, []);
  const selectedReferences: ReferenceEvidence[] = [
    { candidateId: "face-a", entityId: "a", assetId: "image-a", sha256: "a".repeat(64), role: "face" },
    { candidateId: "face-b", entityId: "b", assetId: "image-b", sha256: "b".repeat(64), role: "face" },
  ];
  const compiled = compileDirectorRequest({ outline: film, scriptRevision: film.scriptRevision, planId: "plan", selectedReferences,
    frameRate, targetSeconds: 6, maximumShotSeconds: 1, maxOutputTokens: 2048 });
  const plan: DirectorResponse = { requestId: compiled.requestId, scriptRevision: film.scriptRevision, outlineId: film.id, planId: "plan",
    shots: [
      { id: "shot1", sceneId: "scene", title: "钥匙和劝走", beatIds: ["action", "speech1"], durationTick: 960_000,
        lines: [{ beatId: "speech1", speakerId: "a", text: "走吧。" }],
        referenceEntityIds: ["a", "key"], referenceCandidateIds: ["face-a"] },
      { id: "shot2", sceneId: "scene", title: "等待", beatIds: ["speech2"], durationTick: 480_000,
        lines: [{ beatId: "speech2", speakerId: "b", text: "等等！" }],
        referenceEntityIds: ["b"], referenceCandidateIds: ["face-b"] },
    ], proposedExpansions: [{ beatId: "speech2", kind: "reaction", description: "在说话后保留一拍反应" }] };
  return { film, compiled, plan, selectedReferences };
}

describe("source ingest and local structured director contract", () => {
  it("long Markdown/Chinese headings + CRLF + astral emoji preserve every UTF-16 code unit and unpunctuated tail", () => {
    const long = "\r\n# 序章\r\n" + "她跨过桥🌉，看见钥匙。".repeat(1400) + "\r\n第二章 夜\r\n" + "长".repeat(7000) + "最后一句没标点";
    const manifest = segmentSource({ text: long, scriptRevision: "long", maxChunkCodeUnits: 397 });
    expect(manifest.chunks.length).toBeGreaterThan(20);
    expect(manifest.chunks.map((chunk) => long.slice(chunk.start, chunk.end)).join("")).toBe(long);
    expect(manifest.chunks.every((chunk) => chunk.end - chunk.start <= 397)).toBe(true);
    expect(manifest.chunks.every((chunk) => !/[\ud800-\udbff]$/u.test(long.slice(chunk.start, chunk.end)))).toBe(true);
    expect(manifest.chunks.some((chunk) => chunk.headingHint === "第二章 夜")).toBe(true);
    expect(manifest.chunks.at(-1)?.end).toBe(long.length);
    expect(manifest.sourceHash).toBe(sourceHash(long));
    expect(() => approveSegmentation(manifest, { sourceHash: manifest.sourceHash, chunkIds: manifest.chunks.slice(0, -1).map((chunk) => chunk.id) })).toThrow("已变化");
    expect(() => segmentSource({ text: "🌉尾", scriptRevision: "r", boundaries: [1, 3] })).toThrow("切断字符");
    expect(() => segmentSource({ text: "尾巴", scriptRevision: "r", boundaries: [1] })).toThrow("末尾");
  });
  it("request scope sends only approved chunk; multi-chunk assembly refuses missing/reversed results and accounts whitespace locally", () => {
    const raw = "甲：走吧。\n\n乙：等等！";
    const firstEnd = raw.indexOf("\n");
    const source = approved(raw, "r", [firstEnd, firstEnd + 2, raw.length]);
    const first = compileOutlineRequest(source, source.chunks[0]!.id, { episodes, maxOutputTokens: 1024 });
    const last = compileOutlineRequest(source, source.chunks[2]!.id, { episodes, maxOutputTokens: 1024 });
    expect(first.job.prompt).not.toContain("等等");
    expect(last.job.prompt).not.toContain("走吧");
    const decode = (request: typeof first, label: string, name: string, lineText: string, id: string) => decodeOutlineResponse(request, {
      requestId: request.requestId, scriptRevision: "r", sourceHash: source.sourceHash, chunkId: request.data.chunk.id,
      entities: [{ id: label, kind: "character", name, evidence: quote(raw, name) }],
      scenes: [{ id: "s", episodeId: "e", title: "一场", locationId: null }],
      beats: [{ id, sceneId: "s", kind: "dialogue", text: lineText, evidence: quote(raw, `${name}：${lineText}`),
        speakerId: label, speakerEvidence: quote(raw, name), characterIds: [label], props: [] }],
      proposedExpansions: [],
    }, source.scope);
    const a = decode(first, "a", "甲", "走吧。", "one");
    const blank = accountWhitespaceChunk(source, source.chunks[1]!.id);
    const b = decode(last, "b", "乙", "等等！", "two");
    const candidate = assembleFilmOutline(source, [a, blank, b], "o");
    expect(candidate.outline.beats.map((beat) => beat.text)).toEqual(["走吧。", "等等！"]);
    expect(candidate.outline.beats.at(-1)?.sourceEnd).toBe(raw.length);
    expect(() => assembleFilmOutline(source, [a, b], "o")).toThrow("不完整");
    expect(() => assembleFilmOutline(source, [b, blank, a], "o")).toThrow("逆序");
    expect(() => accountWhitespaceChunk(source, source.chunks[0]!.id)).toThrow("纯空白");
  });
  it("rejects unsupported fact/entity, swapped speaker, action masquerading dialogue, reversed order, removed last line and stale source", () => {
    const { source, request, response } = fixture();
    const decode = (result: OutlineResponse) => decodeOutlineResponse(request, result, source.scope);
    const copy = () => structuredClone(response);
    const invented = copy(); invented.beats[0]!.text = "甲偷了金钥匙。";
    expect(() => decode(invented)).toThrow("无原文支持");
    const identity = copy(); identity.entities[0]!.name = "丙";
    expect(() => decode(identity)).toThrow("名称不在");
    const wrong = copy(); wrong.beats[1]!.speakerId = "b"; wrong.beats[1]!.speakerEvidence = quote(text, "乙");
    expect(() => decode(wrong)).toThrow("说话人错配");
    const action = copy(); action.beats[1]!.kind = "action"; action.beats[1]!.speakerId = null; action.beats[1]!.speakerEvidence = null;
    expect(() => decode(action)).toThrow("台词");
    const partial = copy(); partial.beats[1]!.text = "走";
    expect(() => decode(partial)).toThrow("内容");
    const reversed = copy(); reversed.beats.reverse();
    expect(() => decode(reversed)).toThrow();
    const deletedTail = copy(); deletedTail.beats.pop();
    expect(() => decode(deletedTail)).toThrow("遗漏原文末尾");
    const old = copy(); old.scriptRevision = "old";
    expect(() => decode(old)).toThrow(/基准|修订/u);
    expect(() => decodeOutlineResponse(request, response, approved(text + "新结局").scope)).toThrow("已变化");
  });
  it("reports contextual action quotes which hide unextracted original text without guessing causal meaning",()=>{
    const raw="她去门边找钥匙。口袋是空的。她只好翻窗出去。",source=approved(raw);
    const known=[{id:"a",kind:"character" as const,name:"她"},{id:"door",kind:"location" as const,name:"门边"}];
    const request=compileOutlineRequest(source,source.chunks[0]!.id,{episodes,knownEntities:known,maxOutputTokens:2048});
    const run=(ranges:{start:number;end:number;text:string}[])=>{
      const response:OutlineResponse={requestId:request.requestId,scriptRevision:"r1",sourceHash:source.sourceHash,chunkId:request.data.chunk.id,
        entities:[],scenes:[{id:"s",episodeId:"e",title:"门边",locationId:"door"}],proposedExpansions:[],
        beats:ranges.map((r,i)=>({id:"beat-"+i,sceneId:"s",kind:"action",text:r.text,evidence:{start:r.start,end:r.end,quote:raw.slice(r.start,r.end)},
          speakerId:null,speakerEvidence:null,characterIds:["a"],props:[]}))};
      return assembleFilmOutline(source,[decodeOutlineResponse(request,response,source.scope)],"review");
    };
    const missing=run([{start:0,end:22,text:raw.slice(0,8)}]);
    expect(missing.actionTextReview).toEqual({unextractedRanges:[{start:8,end:22}],unlocatedBeatIds:[]});
    expect(missing.requiresSpeakerReview).toBe(false);
    const draft=proposeDirector(missing.outline,{id:"plan",frameRate});
    expect(compileAnimatic(missing.outline,draft,frameRate)).toMatchObject({evidence:"planned",totalFrames:60});
    for(const full of [
      [{start:0,end:22,text:raw}],
      [[0,8],[8,14],[14,22]].map(([start,end])=>({start:start!,end:end!,text:raw.slice(start,end)})),
      [[0,8],[8,14],[14,22]].map(([start,end])=>({start:0,end:22,text:raw.slice(start,end)})),
    ]){
      const result=run(full);
      expect(result.actionTextReview).toEqual({unextractedRanges:[],unlocatedBeatIds:[]});
      expect(compileAnimatic(result.outline,proposeDirector(result.outline,{id:"plan",frameRate}),frameRate).evidence).toBe("planned");
    }
    expect(()=>run([{start:0,end:8,text:raw.slice(0,8)}])).toThrow("遗漏原文末尾");
  });

  it("ambiguous prose speaker is flagged for explicit review instead of invented attribution certainty", () => {
    const raw = "甲看向乙。\n“走吧。”";
    const source = approved(raw), req = compileOutlineRequest(source, source.chunks[0]!.id, { episodes, maxOutputTokens: 1024 });
    const result = decodeOutlineResponse(req, {
      requestId: req.requestId, scriptRevision: "r1", sourceHash: source.sourceHash, chunkId: req.data.chunk.id,
      entities: [{ id: "a", kind: "character", name: "甲", evidence: quote(raw, "甲") }, { id: "b", kind: "character", name: "乙", evidence: quote(raw, "乙") }],
      scenes: [{ id: "s", episodeId: "e", title: "场", locationId: null }],
      beats: [{ id: "one", sceneId: "s", kind: "action", text: "甲看向乙。", evidence: quote(raw, "甲看向乙。"), speakerId: null, speakerEvidence: null, characterIds: ["a", "b"], props: [] },
        { id: "two", sceneId: "s", kind: "dialogue", text: "走吧。", evidence: quote(raw, "“走吧。”"), speakerId: "a", speakerEvidence: quote(raw, "甲"), characterIds: ["a"], props: [] }],
      proposedExpansions: [],
    }, source.scope);
    const candidate = assembleFilmOutline(source, [result], "o");
    expect(candidate.requiresSpeakerReview).toBe(true);
    expect(() => confirmOutlineSpeakers(candidate, [])).toThrow("需要确认");
    expect(confirmOutlineSpeakers(candidate, [{ beatId: "two", speakerId: "a" }]).beats[1]?.speakerId).toBe("a");
    expect(confirmOutlineSpeakers(candidate, [{ beatId: "two", speakerId: "b" }]).beats[1]?.speakerId).toBe("b");
    expect(confirmOutlineSpeakers(candidate, [{ beatId: "two", speakerId: "b" }]).beats[1]?.characterIds).toEqual(["b"]);
    expect(candidate.outline.beats[1]?.characterIds).toEqual(["a"]);
  });
  it("director response rejects missing/reordered beats, wrong speaker, stale outline or reference digest, invented reference and unaligned duration", () => {
    const { source, request, response } = fixture();
    const { film, compiled, plan, selectedReferences } = modelPlan(source, response, request);
    const current = directorScope(film, selectedReferences);
    const decode = (value: DirectorResponse) => decodeDirectorResponse(compiled, value, current);
    const copy = () => structuredClone(plan);
    const wrong = copy(); wrong.shots[0]!.lines[0]!.speakerId = "b";
    expect(() => decode(wrong)).toThrow("说话人错配");
    const reversed = copy(); reversed.shots.reverse(); expect(() => decode(reversed)).toThrow("逆序");
    const missing = copy(); missing.shots.pop(); expect(() => decode(missing)).toThrow("覆盖");
    const wrongRef = copy(); wrongRef.shots[0]!.referenceCandidateIds = ["face-b"]; expect(() => decode(wrongRef)).toThrow("参考版本");
    const absentRef = copy(); absentRef.shots[0]!.referenceCandidateIds = []; expect(() => decode(absentRef)).toThrow("缺少");
    const unaligned = copy(); unaligned.shots[0]!.durationTick++; expect(() => decode(unaligned)).toThrow("对齐整帧");
    const tooShort = copy(); tooShort.shots[0]!.durationTick = 240_000;
    expect(() => decode(tooShort)).toThrow("时长不足");
    expect(() => decodeDirectorResponse(compiled, plan, directorScope({ ...film, id: "new-outline" }, selectedReferences))).toThrow("已变化");
    expect(() => decodeDirectorResponse(compiled, plan, directorScope(film, [selectedReferences[0]!]))).toThrow("已变化");
  });
  it("structured compiler produces the exact provider prepared request without dispatch or credentials", () => {
    const { request } = fixture();
    const cap: ModelCapability = {
      scope: { accountId: "fixture-account", credentialRevision: "fixture-credential", billingScope: "fixture-billing",
        remoteProjectId: "fixture-project", model: "fixture-model", modelVersion: "fixture-v", apiVersion: "v1beta" },
      task: "director", sourceUrl: "https://example.invalid/fixture", checkedAt: 0, expiresAt: 100, status: "verified",
    };
    const prepared = prepareRequest(cap, { projectId: "local-project", targetId: request.data.chunk.id, revision: request.requestId },
      "fixture-attempt", request.job, 1);
    const body = JSON.parse(prepared.body);
    expect(body.contents[0].parts[0].text).toBe(request.job.prompt);
    expect(body.generationConfig).toMatchObject({ candidateCount: 1, responseMimeType: "application/json",
      maxOutputTokens: 2048, responseJsonSchema: { type: "object", additionalProperties: false } });
    expect(prepared.target.revision).toBe(request.requestId);
  });
  it("valid structured candidate enters actual SQLite command and animatic path, not a spoken or generated result", () => {
    const dir = mkdtempSync(join(tmpdir(), "aivora-story-"));
    const repo = createProject(dir, { title: "fixture", scriptText: text, episodes, timeline: null });
    try {
      const { source, request, response } = fixture(repo.snapshot().film.scriptRevision);
      const { film, compiled, plan, selectedReferences } = modelPlan(source, response, request);
      const result = decodeDirectorResponse(compiled, plan, directorScope(film, selectedReferences));
      expect(result.evidence).toBe("planned");
      expect(result.warnings.length).toBe(3);
      expect(result.shotReferences[0]?.referenceCandidateIds).toEqual(["face-a"]);
      repo.execute({ operationId: "outline", expectedRevision: 0, command: { type: "setFilmOutline", outline: film } });
      repo.execute({ operationId: "candidate", expectedRevision: 1, command: { type: "addDirectorProposal", proposal: result.proposal } });
      expect(repo.snapshot().film.adoptedProposalId).toBeUndefined();
      repo.execute({ operationId: "adopt", expectedRevision: 2, command: { type: "adoptDirectorProposal", proposalId: result.proposal.id } });
      expect(repo.snapshot().shots.map((shot) => shot.id)).toEqual(["shot1", "shot2"]);
      const animatic = compileAnimatic(film, result.proposal, frameRate);
      expect(animatic.evidence).toBe("planned");
      expect(animatic.totalFrames).toBe(180);
      expect(result.animatic).toMatchObject({ totalFrames: 180, evidence: "planned" });
      expect(animatic.cues.map((cue) => cue.text)).toEqual(["甲拿起钥匙。", "走吧。", "等等！"]);
    } finally { repo.close(); rmSync(dir, { recursive: true, force: true }); }
  });
});
