import {describe,expect,it} from "vitest";
import {fineSchema,parseFine} from "./fine-vision";
import {readOpinion,cutWritten} from "./fine-archive";
import {canonicalJson} from "../core/json";
import {digest} from "../providers/contracts";
import {RuntimeStore} from "../providers";

const raw={observations:[{frameId:"s0-f24",fact:"放手"},{frameId:"s1-f48",fact:"打开"}],
  continuity:"手换侧",issue:"先说话",edit:"先看再说",unresolved:"拆绳没拍到",strategy:"reorder",
  actionStart:40,actionEnd:72,reactionStart:50,reactionEnd:96,dialogueStart:9,dialogueEnd:45,
  reactionX:0.3,actionX:0.6,faceX:0.7,objectY:0.8};
const evidence={images:raw.observations.map(({frameId:id},source)=>({
  id,source,frame:source?48:24,mimeType:"image/jpeg" as const,bytes:Buffer.alloc(0),sha256:""
})),tracks:[]};
describe("两镜精剪的来源和写回",()=>{
  it("审片须引用前后两条实际帧，禁止凭空引用、提交可执行指令",()=>{
    expect(parseFine(raw,evidence)).toEqual(raw);
    expect(fineSchema(["a","b"]).required.sort()).toEqual(Object.keys(raw).sort());
    for(const modified of [{filter:"x"},{faceX:2},{observations:[raw.observations[0],raw.observations[0]]},
      {observations:[raw.observations[0],{frameId:"s1-f49",fact:"补帧"}]}])
      expect(()=>parseFine({...raw,...modified},evidence)).toThrow();
  });
  it("首次打开使用真实回执表与派发表查找，不能依赖虚构回执字段",()=>{
    const store=new RuntimeStore(":memory:");
    try{expect(readOpinion(store,"project","pair",()=>true)).toBeUndefined();}
    finally{store.close();}
  });
  it("旧单只认当前工程实例和校验过的精剪意见",()=>{
    const archive={basis:"pair",requestId:"order",responseId:"answer",model:"model",opinion:raw};
    const hash=digest(canonicalJson(raw));
    const row={request_id:"order",response_id:"answer",payload_json:JSON.stringify(archive),validated_payload_sha256:hash};
    const store={ledger:{database:{prepare:()=>({all:()=>[row]})}}} as unknown as RuntimeStore;
    expect(cutWritten(store,"project",()=>true)("order","answer","pair",hash)).toBe(true);
    expect(cutWritten(store,"project",()=>true)("order","other","pair",hash)).toBe(false);
    expect(()=>readOpinion(store,"project","pair",()=>false)).toThrow();
    row.payload_json=JSON.stringify({...archive,opinion:{...raw,edit:"换原片"}});
    expect(()=>readOpinion(store,"project","pair",()=>true)).toThrow();
  });
});
