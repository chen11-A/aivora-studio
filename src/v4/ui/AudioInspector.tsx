import { useState } from "react";
import type { RevisionEdit,Snapshot } from "../app/contracts";
import {ticksToSeconds,isRetimed,type TimelineClip} from "../timeline";
import {isSubtitleVoiceTrack} from "../subtitles";
type Role=NonNullable<TimelineClip["audioRole"]>;
type Participation=NonNullable<TimelineClip["audio"]>["participation"];
const roles:Record<Role,string>={dialogue:"对白",ambience:"环境",sfx:"音效",music:"配乐"};
const participation:Record<Participation,string>={"native-mix":"原生混音（可能含对白）","clean-ambient":"已确认无对白的环境声",replace:"由独立声音替换",mute:"静音"};
export function AudioInspector({snapshot,clip,frameTick,frame,busy,edit,importAudio}:{snapshot:Snapshot;clip?:TimelineClip;frameTick:number;frame:number;busy:boolean;edit(command:RevisionEdit,description:string):void;importAudio():void}) {
 const [asset,setAsset]=useState("");const [role,setRole]=useState<Role>("ambience");const [gain,setGain]=useState("0.5");
 const [move,setMove]=useState<Record<string,string>>({});
 const [pan,setPan]=useState<Record<string,string>>({});
 const clips=snapshot.timeline.tracks.filter(track=>track.kind==="audio").flatMap(track=>track.clips.map(clip=>({track,clip})));
 return <details className="panel audio-panel">
  <summary>独立声音轨 / 声音所有权</summary>
  <label className="row"><input type="checkbox" aria-label="对白优先" checked={snapshot.timeline.dialogueDucking===true} disabled={busy} onChange={e=>edit({type:"setDialogueDucking",enabled:e.target.checked},"切换对白优先")}/>对白优先</label>
  <small>按已标记且非静音的独立对白放置，环境/配乐 −9 dB，平滑进入与退出；无独立对白时不改变声音。不检测语音，不降低原声或音效。</small>
  <p className="hint">左右平衡 -1/0/+1 为左/保持原立体声/右，仅衰减另一侧，不做空间声效。原生混音不等于干净分轨。叠加外部对白前须由用户确认原声环境或明确静音/替换；重叠检查由时间线执行。</p>
  {clip&&<label className="field">选中视频原声<select aria-label="视频声音所有权" disabled={busy} value={clip.audio?.participation??(snapshot.timeline.audioMode==="tracks"?"mute":"native-mix")} onChange={e=>edit({type:"setVideoAudio",clipId:clip.id,audio:{participation:e.target.value as Participation,gain:clip.audio?.gain??1}},"修改声音所有权")}>{Object.entries(participation).map(([value,label])=><option value={value} key={value} disabled={isRetimed(clip.retime)&&(value==="native-mix"||value==="clean-ambient")}>{label}</option>)}</select></label>}
  <div className="row wrap"><button onClick={importAudio} disabled={busy}>导入独立音频</button>
    <select aria-label="独立音频素材" value={asset} onChange={e=>setAsset(e.target.value)}><option value="">选择音频</option>{snapshot.assets.filter(a=>a.kind==="audio").map(a=><option key={a.id} value={a.id}>{a.name}</option>)}</select>
    <select aria-label="音轨角色" value={role} onChange={e=>setRole(e.target.value as Role)}>{Object.entries(roles).map(([value,label])=><option key={value} value={value}>{label}</option>)}</select>
    <label className="row">音量倍率<input aria-label="音频音量倍率" type="number" min="0" max="2" step=".1" value={gain} onChange={e=>setGain(e.target.value)}/></label>
    <button disabled={busy||!asset||gain.trim()===""||!Number.isFinite(Number(gain))||Number(gain)<0||Number(gain)>2} onClick={()=>edit({type:"addAudio",assetId:asset,timelineStartTick:frame*frameTick,audioRole:role,gain:Number(gain)},"添加独立音频")}>添加到当前播放头</button></div>
  {clips.map(({track,clip})=><div className="row wrap audio-edit-row" key={clip.id}><strong>{roles[clip.audioRole??"ambience"]} · {snapshot.assets.find(a=>a.id===clip.assetId)?.name}</strong><small>{ticksToSeconds(clip.timelineStartTick).toFixed(3)}s · {ticksToSeconds(clip.sourceOutTick-clip.sourceInTick).toFixed(3)}s · 音量 {clip.gain??1}</small>
    {isSubtitleVoiceTrack(track.id)?<small>随字幕源定位 · 声道居中 · 修改字幕后可重新应用配音</small>:<>
    <label className="row">起始帧<input type="number" min="0" step="1" aria-label={`音轨起始帧 ${clip.id}`} value={move[clip.id]??String(Math.round(clip.timelineStartTick/frameTick))} onChange={e=>setMove(old=>({...old,[clip.id]:e.target.value}))}/></label>
    <button disabled={busy||move[clip.id]===undefined||!Number.isSafeInteger(Number(move[clip.id]))||Number(move[clip.id])<0} onClick={()=>edit({type:"moveAudio",trackId:track.id,clipId:clip.id,timelineStartTick:Number(move[clip.id])*frameTick},"移动独立音频")}>应用音频位置</button>
    <label className="row">左右声道平衡<input type="number" min="-1" max="1" step=".1" aria-label={`音轨左右平衡 ${clip.id}`} value={pan[clip.id]??String(clip.pan??0)} onChange={e=>setPan(old=>({...old,[clip.id]:e.target.value}))}/></label>
    <button disabled={busy||pan[clip.id]===undefined||pan[clip.id]!.trim()===""||!Number.isFinite(Number(pan[clip.id]))||Math.abs(Number(pan[clip.id]))>1} onClick={()=>{edit({type:"setAudioPan",trackId:track.id,clipId:clip.id,pan:Number(pan[clip.id])},"修改左右声道平衡");setPan(old=>{const next={...old};delete next[clip.id];return next;});}}>应用平衡</button></>}</div>)}
 </details>;
}
