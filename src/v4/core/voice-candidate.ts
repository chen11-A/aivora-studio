import { createHash } from "node:crypto";
import { currentDirectorProposal,currentOutline } from "../film";
import { canonicalJson } from "./json";
import type { ProjectContent,ProjectAsset } from "./types";
import type { DispatchRecord } from "../providers/ledger";
import type { ImportedVoice } from "../subtitles";

export type VoiceSelector={readonly shotId:string;readonly beatId:string;readonly subtitle?:{readonly lineId:string;readonly language:string}};
export type VoiceBinding={
 readonly bindingId:string;readonly projectId:string;readonly episodeId:string;readonly scriptRevision:string;readonly outlineId:string;
 readonly proposalId:string;readonly selector:VoiceSelector;readonly speakerId:string;readonly characterName:string;
 readonly sourceText:string;readonly spokenText:string;
 readonly subtitleVariant?:{readonly lineId:string;readonly language:string;readonly revision:number;readonly manual:boolean};
};
export type GeneratedVoiceRecord={
 readonly requestId:string;readonly responseId:string;readonly model:string;readonly voice:string;readonly style:string;
 readonly binding:VoiceBinding;readonly asset:ProjectAsset;readonly sampleRate:24000;readonly sampleCount:number;
 readonly disclosure:"AI-generated";
};
export type GeneratedVoiceCandidate=GeneratedVoiceRecord & {readonly status:"current"|"stale";readonly registered:boolean;readonly verified:boolean;readonly review:"unreviewed"};
type Receipt=Pick<DispatchRecord,"request_id"|"response_id"|"target_revision"|"state"|"model"|"model_version">;
const hash=(value:unknown)=>createHash("sha256").update(canonicalJson(value)).digest("hex");
export function prepareVoiceBinding<T>(snapshot:ProjectContent<T>,selector:VoiceSelector):VoiceBinding{
 const outline=currentOutline(snapshot.film),plan=currentDirectorProposal(snapshot.film),shot=plan?.shots.find(s=>s.id===selector.shotId);
 const beat=outline.beats.find(b=>b.id===selector.beatId);
 const line=shot?.lines.find(l=>l.beatId===selector.beatId);
 const character=outline.entities.find(e=>e.id===beat?.speakerId&&e.kind==="character");
 const episodeId=outline.scenes.find(s=>s.id===shot?.sceneId)?.episodeId;
 if(!plan||!shot||!beat||!line||!character||!episodeId||beat.kind!=="dialogue"||beat.text!==line.text||character.id!==line.speakerId||
   episodeId!==snapshot.production.activeEpisodeId)throw Error("请选择当前分集已确认导演镜头的原文对白及角色。");
 let spokenText=line.text;
 let subtitleVariant:VoiceBinding["subtitleVariant"];
 if(selector.subtitle){
   const doc=snapshot.production.subtitleDocuments.find(d=>d.episodeId===episodeId)?.document;
   const subtitle=doc?.lines.find(l=>l.id===selector.subtitle!.lineId);
   const variant=subtitle?.variants.find(v=>v.language===selector.subtitle!.language);
   if(!subtitle||!variant||subtitle.beatId!==beat.id||subtitle.shotId!==shot.id||subtitle.sourceText!==line.text)throw Error("配音语种版本不是当前对白。");
   spokenText=variant.text;
   subtitleVariant={lineId:subtitle.id,language:variant.language,revision:variant.revision,manual:variant.manual};
 }
 const binding={projectId:snapshot.project.id,episodeId,scriptRevision:outline.scriptRevision,outlineId:outline.id,proposalId:plan.id,
   selector:{shotId:selector.shotId,beatId:selector.beatId,...(selector.subtitle?{subtitle:{...selector.subtitle}}:{})},speakerId:character.id,
   characterName:character.name,sourceText:line.text,spokenText,...(subtitleVariant?{subtitleVariant}:{})};
 return {...binding,bindingId:hash(binding)};
}
export function isVoiceBindingCurrent<T>(snapshot:ProjectContent<T>,binding:VoiceBinding):boolean{
 try{return prepareVoiceBinding(snapshot,binding.selector).bindingId===binding.bindingId;}catch{return false;}
}
export function validateGeneratedVoice<T>(snapshot:ProjectContent<T>,record:GeneratedVoiceRecord,receipt:Receipt):void{
 const {bindingId,...basis}=record.binding;
 if(bindingId!==hash(basis)||snapshot.project.id!==basis.projectId||!/^[a-f0-9]{64}$/.test(record.requestId)||
   receipt.request_id!==record.requestId||receipt.response_id!==record.responseId||receipt.target_revision!==bindingId||
   receipt.state!=="candidate"||receipt.model!==record.model||receipt.model_version!==record.model||
   record.disclosure!=="AI-generated"||!record.voice.trim()||!record.style.trim()||record.asset.kind!=="audio"||
   record.asset.byteLength>16*1024*1024||record.sampleRate!==24000||!Number.isSafeInteger(record.sampleCount)||record.sampleCount<=0||
   record.asset.durationTick!==record.sampleCount*10)throw Error("配音候选与真实回执、音频采样或来源绑定不一致。");
}
/** User-facing source proposal only; caller must separately approve actual subtitle/track adoption. */
export function suggestGeneratedVoiceSource(candidate:GeneratedVoiceCandidate):ImportedVoice{
 if(candidate.status!=="current"||!candidate.verified||!candidate.registered)throw Error("配音候选已过期、缺失或未登记，不能建议采用。");
 return {assetId:candidate.asset.id,sourceInTick:0,sourceOutTick:candidate.asset.durationTick!};
}
