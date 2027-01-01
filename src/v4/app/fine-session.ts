import {randomUUID} from "node:crypto";
import {join} from "node:path";
import {readFile,mkdir,writeFile,copyFile,appendFile,lstat} from "node:fs/promises";
import {existsSync} from "node:fs";
import {digest} from "../providers/contracts";
import {canonicalJson} from "../core/json";
import {probeMedia} from "../media/probe";
import {fineLead} from "./fine-lead";
import {handoffIntent,reviewedDraft} from "./handoff-review";
import {scanHandoff} from "../media/handoff-signal";
import {planHandoff,handoffDraft,type HandoffDraft,type HandoffSuggestion} from "../media/handoff-cut";
import {inspectAudioSeam} from "../media/fine-audio-seam";
import {cutEvidence} from "../media/cut-evidence";
import {renderDirectorCut,type DirectorCutMapping} from "../media/director-cut";
import {localChoice} from "../media/fine-local";
import {solveFine} from "../media/fine-solver";
import {solveReviewed} from "../media/fine-review";
import {fingerprint} from "../media/process";
import {ticksPerFrame} from "../timeline";
import type {MediaTools} from "../media";
import type {WorkerRequest,WorkerResponse} from "./contracts";
import type {CloudGatewayContext} from "./cloud-gateway";
import type {FineRequest,FineAnswer,FinePreview,FineFeedback} from "./fine-contract";
import {finePairs,fineBrief} from "./fine-sources";
import {readOpinion} from "./fine-archive";
import {quoteFine} from "./fine-vision";

interface Host {
  send:(r:WorkerRequest)=>Promise<WorkerResponse>;tools:MediaTools;ctx:CloudGatewayContext;
  previewRoot:string;root:string;instanceKey:string;instance:()=>string;owns:(id:string)=>boolean;publish:(p:string,m:string)=>string;
}
type RecordFile={framing?:HandoffDraft;requestId:string;sha256:string;both:string;mapping:DirectorCutMapping;notes:string[];key:string};
type Project=Extract<WorkerResponse,{kind:"project"}>;
async function checkFile(path:string,sha:string){
  const info=await lstat(path);
  if(!info.isFile()||info.isSymbolicLink()||(await fingerprint(path)).sha256!==sha)
    throw Error("媒体与本次核对的摘要不一致。");
}
function encode(data:unknown){return digest(canonicalJson(data));}
export class FineSession{
  private busy=false;
  private pending?:{scope:string;bill:ReturnType<typeof quoteFine>};
  async act(r:FineRequest,h:Host):Promise<FineAnswer|Project>{
    if(this.busy)throw Error("正在处理上一项精剪。");
    this.busy=true;
    try{return await this.run(r,h);}finally{this.busy=false;}
  }
  private async run(r:FineRequest,h:Host):Promise<FineAnswer|Project>{
    const {projectId,revision,shotId}=r;
    const instance=h.instance();
    const scope=encode([instance,projectId,revision,shotId]);
    const pending=this.pending;
    this.pending=undefined;
    if(r.action==="confirm"){
      if(!pending||pending.scope!==scope)throw Error("请重新核价，未提交。");
      return {kind:"fineOpinion",archive:await pending.bill.confirm(r)};
    }
    const current=async()=>{
      const state=await h.send({kind:"snapshot"});
      if(state.kind!=="project"||state.snapshot.project.id!==projectId||state.snapshot.revision!==revision||
         instance!==h.instance())throw Error("已切换工程或修改内容，请重新检查原片。");
      return state;
    };
    const {snapshot,directory}=await current();
    const pair=finePairs(snapshot).find(p=>p.current.shot.id===shotId);
    if(!pair?.previous.source||!pair.current.source||pair.problem)throw Error(pair?.problem||"请先选本集相邻两条原片。");
    const originals=[pair.previous.source,pair.current.source];
    const sources=originals.map(({takeId,relativePath,sha256,sourceInTick,sourceOutTick},i)=>({
      takeId,sha256,path:join(directory,relativePath),sourceInTick,sourceOutTick,reactionOnly:i===0,
    }));
    const {brief,warnings}=fineBrief(snapshot,pair);
    const {width,height,frameRate}=snapshot.timeline;
    const targetFrames=pair.current.shot.durationTick/ticksPerFrame(frameRate);
    const output={width,height,frameRate,targetFrames};
    const basis=encode({projectId,originals,brief,output});
    if(r.action!=="inspect"&&r.basis!==basis)throw Error("来源或拍摄计划变更，请重新核对。");
    const lead=fineLead(snapshot,pair);
    const first={takeId:lead.source.takeId,sha256:lead.source.sha256,path:join(directory,lead.source.relativePath),
      sourceInTick:lead.source.sourceInTick,sourceOutTick:lead.source.sourceOutTick};
    const alternate=first.sha256!==sources[0]!.sha256;
    const intent=handoffIntent(snapshot,pair.current.shot);
    const verify=async()=>{
      for(const s of sources)await checkFile(s.path,s.sha256);
      if(alternate)await checkFile(first.path,first.sha256);
      await current();
    };
    await verify();
    const {runtimeStore:store}=h.ctx;
    const archive=readOpinion(store,projectId,basis,h.owns);
    const framing=r.action==="handoff"||((r.action==="feedback"||r.action==="add")&&r.local&&r.framing)
      ?handoffDraft.parse(r.framing):undefined;
    const local=!!framing||r.action==="baseline"||((r.action==="feedback"||r.action==="add")&&r.local===true);
    const token=framing?"reframe-"+encode(framing):local?"local-motion-v1":archive?.requestId;
    // A changed local cut must never reuse the old joined movie or invalidate a paid receipt.
    const root=framing||alternate
      ?join(h.root,"join-"+encode([digest(h.instanceKey),basis,lead.source,token??"director"]))
      :join(h.root,digest(h.instanceKey),basis,local?"motion":"director");
    const index=join(root,"record.json"),history=join(root,"feedback.jsonl");
    const paths=(key:string)=>{
      if(!/^[a-f0-9-]{36}$/.test(key))throw Error("精剪记录无效。");
      return {shot:join(root,key+"-shot.mp4"),both:join(root,key+"-pair.mp4")};
    };
    const existing=async()=>{
      if(!existsSync(index))return;
      const record=JSON.parse(await readFile(index,"utf8")) as RecordFile;
      if(!token||token!==record.requestId||record.mapping.sources.length!==2||
        (framing&&encode(record.framing)!==encode(framing))||record.mapping.sources.some((s,i)=>
        sources[i]?.sha256!==s.sha256||sources[i]?.takeId!==s.takeId))throw Error("原片或审片意见不符，保留历史记录。");
      const files=paths(record.key);
      await checkFile(files.shot,record.sha256);
      await checkFile(files.both,record.both);
      return record;
    };
    const added=(sha:string)=>snapshot.production.takes.some(t=>t.shotId===shotId&&t.scriptRevision===snapshot.film.scriptRevision&&snapshot.assets.some(a=>a.id===t.assetId&&a.sha256===sha));
    const preview=async(record:RecordFile):Promise<FinePreview>=>{
      const movie=join(h.previewRoot,randomUUID()+".mp4");
      await copyFile(paths(record.key).both,movie);
      await checkFile(movie,record.both);
      const feedback:FineFeedback[]=existsSync(history)?(await readFile(history,"utf8")).trim().split("\n").filter(Boolean).map(x=>JSON.parse(x)):[];
      await current();
      return {local,leadNote:lead.note,...(record.framing?{framing:record.framing}:{}),sha256:record.sha256,url:h.publish(movie,"video/mp4"),notes:record.notes,mapping:record.mapping,
        feedback:feedback.filter(f=>f.sha256===record.sha256),added:added(record.sha256)};
    };
    if(r.action==="add"||r.action==="feedback"){
      const record=await existing();
      if(!record||r.sha256!==record.sha256)throw Error("请先看本次精剪。");
      await current();
      if(r.action==="feedback"){
        if(!["retain","reject","withdraw"].includes(r.decision)||!["节奏","动作","物件","声音","美术"].includes(r.attribute)||
          typeof r.note!=="string"||!r.note.trim()||r.note.length>400)throw Error("请标出具体维度并填写依据（1 至 400 字）。");
        const item:FineFeedback={attribute:r.attribute,decision:r.decision,note:r.note.trim(),sha256:r.sha256,at:Date.now()};
        await appendFile(history,JSON.stringify(item)+"\n","utf8");
        return {kind:"fineResult",preview:await preview(record)};
      }
      if(record.framing&&r.reviewed!==true)throw Error("请先看片核对物件、承接和原声。");
      if(added(record.sha256))throw Error("这一版已在候选列表。");
      const asset=snapshot.assets.find(a=>a.kind==="video"&&a.sha256===record.sha256);
      const imported=asset?{kind:"project" as const,snapshot,directory}:await h.send({kind:"import",projectId,revision,paths:[paths(record.key).shot]});
      if(imported.kind!=="project"||imported.snapshot.project.id!==projectId||h.instance()!==instance)
        throw Error("未能核对导入结果。");
      const candidate=imported.snapshot.assets.find(a=>a.kind==="video"&&a.sha256===record.sha256);
      if(!candidate||candidate.durationTick!==pair.current.shot.durationTick)throw Error("精剪导入后时长或摘要不匹配。");
      const result=await h.send({kind:"edit",projectId,revision:imported.snapshot.revision,operationId:randomUUID(),
        edit:{type:"addShotTake",shotId,assetId:candidate.id}});
      if(result.kind!=="project")throw Error("候选未写回。");
      return result;
    }
    const transfer=intent?.transfer;
    let scan:Awaited<ReturnType<typeof scanHandoff>>|undefined;
    const legacy=archive&&!Object.hasOwn(archive.opinion,"transfer");
    const evidence=await cutEvidence({sources,tools:h.tools,focusSecond:transfer?async(meta)=>{
      scan=await scanHandoff(h.tools,sources[1]!.path,meta,transfer);
      // Older receipts used fixed sampling. Keep their original frame IDs.
      return legacy?undefined:scan(null).riskFrom;
    }:undefined});
    await verify();
    if(evidence.images.length!==12||evidence.tracks.length!==2||evidence.tracks.some((t,i)=>
      t.frames*240000!==sources[i]!.sourceOutTick*t.fps))throw Error("请选两条未裁切的整数帧率原片。");
    const track=evidence.tracks[1]!;
    const analyze=():HandoffSuggestion=>scan?scan(track.speechStart):
      {notes:intent?["接收者在画面哪一侧尚不明确，未自动决定取景。"]:[]};
    if(r.action==="inspect"){
      const seam=await inspectAudioSeam(h.tools,first.path,sources[1]!.path,first.sourceOutTick,sources[1]!.sourceOutTick);
      const hint=analyze();
      const src=join(h.previewRoot,randomUUID()+".mp4");
      if(track.width*9===track.height*16){
        await copyFile(sources[1]!.path,src);
        await checkFile(src,sources[1]!.sha256);
      }
      await verify();
      const images=await Promise.all(evidence.images.map(async({id,source,frame,bytes})=>{
        const path=join(h.previewRoot,randomUUID()+".jpg");
        await writeFile(path,bytes,{flag:"wx"});
        return {id,source,frame,url:h.publish(path,"image/jpeg")};
      }));
      const record=await existing();
      return {kind:"fineInspection",basis,warnings,images,leadNote:lead.note,seam:seam.notes,
        ...(track.width*9===track.height*16?{handoff:{...hint,track,url:h.publish(src,"video/mp4")}}:{}),
        sources:evidence.tracks.map((t,i)=>({...t,
        title:(i?pair.current:pair.previous).shot.title,sha256:sources[i]!.sha256})),...(archive?{archive}:{}),
        ...(record?{preview:await preview(record)}:{})};
    }
    if(r.action==="quote"){
      const bill=quoteFine(h.ctx,{basis,snapshot,evidence,brief,guide:intent?.guide,owns:h.owns,verify,
        sources:originals.map(({shotId,sha256})=>({shotId,sha256}))});
      this.pending={bill,scope};
      return bill.review;
    }
    if((r.action!=="render"&&r.action!=="baseline"&&r.action!=="handoff")||!token)throw Error("尚无当次实片精剪意见。");
    const cached=await existing();
    if(cached)return {kind:"fineResult",preview:await preview(cached)};
    const measure=()=>localChoice(h.tools,sources[1]!.path,evidence.tracks,pair.current.shot.cameraIntent??"");
    const opinion=archive?.opinion;
    let edit=framing;
    if(!local&&opinion?.transfer){
      if(!intent||opinion.strategy!=="keep")throw Error("交接意见与拍摄条件不符。保留原片，先核对画面。");
      edit=reviewedDraft(track,opinion.transfer,opinion.observations,evidence.images,analyze().riskFrom);
    }
    const pick=local&&!edit?await measure():undefined;
    const {plan,notes}=edit?planHandoff(track,edit):pick?solveFine({tracks:evidence.tracks,choice:pick.choice}):
      await solveReviewed(evidence.tracks,archive!.opinion,evidence.images,measure);
    if(pick)notes.unshift(...pick.notes);
    if(edit&&!local)notes.unshift("GPT 标出的道具疑点："+opinion!.transfer!.riskDescription);
    const key=randomUUID(),files=paths(key);
    await mkdir(root,{recursive:true});
    const shot=await renderDirectorCut({tools:h.tools,plan,sources,...output,outputPath:files.shot});
    await verify();
    const leadFrames=first.sourceOutTick/ticksPerFrame(frameRate);
    const head=await probeMedia(first.path,h.tools,undefined,{requireUniformVideoDimensions:true});
    if(!head.video?.constantFrameRate||!head.audio||head.durationTick!==first.sourceOutTick||
      head.video.width*height!==head.video.height*width||!Number.isInteger(leadFrames))
      throw Error("前镜原声、时长或画幅不匹配，不能拼接预览。");
    const spans=[{source:0,start:0,end:head.video.frameCount},{source:1,start:0,end:targetFrames}];
    const both=await renderDirectorCut({tools:h.tools,...output,targetFrames:leadFrames+targetFrames,
      sources:[{...first,reactionOnly:false},{path:files.shot,takeId:"edit:"+shot.sha256,sha256:shot.sha256,
        sourceInTick:0,sourceOutTick:shot.mapping.durationTick}],
      plan:{video:spans.map(span=>({...span,role:"action" as const})),audio:spans},outputPath:files.both});
    await verify();
    const actual=await inspectAudioSeam(h.tools,first.path,files.shot,first.sourceOutTick,shot.mapping.durationTick);
    await verify();
    const record:RecordFile={key,...(edit?{framing:edit}:{}),requestId:token,sha256:shot.sha256,both:both.sha256,mapping:shot.mapping,
      notes:[...notes,...shot.mapping.reviewNotes,...actual.notes.map(t=>"试剪接缝 · "+t)]};
    await writeFile(index,JSON.stringify(record,null,2),{flag:"wx"});
    return {kind:"fineResult",preview:await preview(record)};
  }
}
