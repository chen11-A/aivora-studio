import {describe,expect,it} from "vitest";
import {decodeSemanticFindings,semanticOrderConflicts,semanticSchema} from "./group-semantic-model";
import {localSemanticChildArgs} from "./group-semantic-adapter";
import type {SemanticTarget} from "./group-semantic-contract";

const targets:SemanticTarget[]=[
 {key:"B1",shotId:"a",beatId:"start",shotTitle:"一",kind:"action",text:"放下杯子",description:"桌面"},
 {key:"B2",shotId:"a",beatId:"dialogue",shotTitle:"一",kind:"dialogue",text:"谢谢",description:"甲"},
 {key:"B3",shotId:"b",beatId:"end",shotTitle:"二",kind:"action",text:"离开房间",description:"门口"}
];
const match={id:"B1",status:"match",firstSample:0,lastSample:3,evidence:"仅为合同测试的候选"};
const gap={id:"B3",status:"uncertain",firstSample:-1,lastSample:-1,evidence:"证据不足"};
const raw=(matches:unknown[])=>JSON.stringify({matches});
describe("model-independent group semantic candidate contract",()=>{
 it("forces actual official offline flag for version/help/inference command construction",()=>{
  const path="/verified-runtime/llama-mtmd-cli";
  for(const args of [["--version"],["--help"],["-m","/verified/model.gguf","--mmproj","/verified/projector.gguf","--video","/verified/ordered.mkv","--json-schema-file","/verified/schema.json"]]){
   expect(localSemanticChildArgs(path,args)).toEqual(["--as=7516192768","--cpu=720","--",path,"--offline",...args]);
  }
 });
 it("preserves target identity and unknowns, never claims unseen dialogue or exact clip endpoints",()=>{
  const result=decodeSemanticFindings(raw([gap,match]),targets,4);
  expect(result.map(f=>f.status)).toEqual(["match","not-audio-verified","uncertain"]);
  expect(result[0]).toMatchObject({targetKey:"B1",firstSample:0,lastSample:3});
  expect(result[2]).toMatchObject({firstSample:null,lastSample:null});
  expect(semanticSchema(targets,4).properties.matches.items.properties.id.enum).toEqual(["B1","B3"]);
 });
 it("reports the evidence chronology rather than rearranging confirmed targets",()=>{
  const findings=decodeSemanticFindings(raw([{...match,firstSample:2,lastSample:3},{...gap,status:"match",firstSample:0,lastSample:1}]),targets,4);
  expect(findings.map(f=>f.targetKey)).toEqual(["B1","B2","B3"]);
  expect(semanticOrderConflicts(findings)).toEqual([{expectedBefore:"B1",expectedAfter:"B3",kind:"reverse"}]);
 });
 it("rejects omitted, duplicate, foreign, reversed, one-frame, invented and overbound evidence rather than guessing",()=>{
  for(const bad of [[match],[match,match],[match,{...gap,id:"B2"}],[match,{...gap,status:"match",firstSample:3,lastSample:1}],[{...match,lastSample:0},gap],[{...match,lastSample:4},gap],[{...match,firstSample:-1},gap],[match,{...gap,firstSample:0}],[match,{...gap,evidence:" "}],[match,{...gap,extra:true}],[{...match,status:"guessed"},gap]])expect(()=>decodeSemanticFindings(raw(bad),targets,4)).toThrow();
  expect(()=>decodeSemanticFindings('{"matches":[',targets,4)).toThrow();
 });
});
