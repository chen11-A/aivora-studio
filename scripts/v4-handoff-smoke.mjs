import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {mkdtemp,mkdir,readFile,readdir,rm,stat,writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {basename,join,resolve} from "node:path";
import {spawnSync} from "node:child_process";
import {_electron as electron} from "playwright-core";

const root=await mkdtemp(join(tmpdir(),"aivora-v4-handoff-"));
const evidence=resolve("artifacts/v4-smoke/handoff");
const profile=join(root,"profile"),ffmpeg=process.env.AIVORA_V4_FFMPEG||"ffmpeg",ffprobe=process.env.AIVORA_V4_FFPROBE||"ffprobe";
const totalFrames=64,samples=102400;
const sha=b=>createHash("sha256").update(b).digest("hex");
const fileSha=async p=>sha(await readFile(p));
const json=async p=>JSON.parse(await readFile(p,"utf8"));
function run(bin,args,input,raw=false){
 const result=spawnSync(bin,args,{input,encoding:raw?null:"utf8",windowsHide:true,timeout:120000,maxBuffer:32*1024*1024});
 if(result.status!==0)throw Error(`${bin}: ${result.error??result.stderr??result.status}`);
 return result.stdout;
}
function markerVideo(path,base,count=40){
 const w=160,h=90,raw=Buffer.alloc(w*h*count);
 for(let n=0;n<count;n++)for(let y=0;y<h;y++)for(let x=0;x<w;x++)
  raw[n*w*h+y*w+x]=((((n+base)>>Math.floor(x*8/w))&1)^Number(y>=h/2))?240:16;
 run(ffmpeg,["-v","error","-f","rawvideo","-pixel_format","gray","-video_size","160x90","-framerate","30","-i","pipe:0","-an",
   "-vf","scale=640:360:flags=neighbor","-c:v","libx264","-threads","2","-pix_fmt","yuv420p","-preset","ultrafast","-crf","14",path],raw);
}
function frameIds(path){
 const b=run(ffmpeg,["-v","error","-i",path,"-map","0:v:0","-vf","scale=80:40:flags=area,format=gray","-pix_fmt","gray","-f","rawvideo","-threads","1","-"],undefined,true);
 assert.equal(b.length%3200,0);
 const ids=[];
 for(let n=0;n<b.length/3200;n++){let id=0;for(let k=0;k<8;k++){
  const top=b[n*3200+10*80+10*k+5],bottom=b[n*3200+30*80+10*k+5];
  assert.ok((top<70&&bottom>180)||(top>180&&bottom<70));if(top>128)id|=1<<k;
 }ids.push(id);}
 return ids;
}
function markerAudio(path,hz,channels,sampleCount,seed){
 const raw=Buffer.alloc(sampleCount*channels*2);let state=seed;
 for(let n=0;n<sampleCount;n++)for(let c=0;c<channels;c++){
  state^=state<<13;state^=state>>>17;state^=state<<5;state>>>=0;
  raw.writeInt16LE(state%4001-2000,(n*channels+c)*2);
 }
 run(ffmpeg,["-v","error","-f","s16le","-ar",String(hz),"-ac",String(channels),"-i","pipe:0","-c:a","pcm_s16le",path],raw);
}
function decode(path){return run(ffmpeg,["-v","error","-i",path,"-map","0:a:0","-c:a","pcm_f32le","-f","f32le","-"],undefined,true);}
function proxyShape(path,evidence){
 const p=JSON.parse(run(ffprobe,["-v","error","-show_streams","-show_frames","-show_entries","stream=codec_type,time_base,start_pts,duration_ts:frame=best_effort_timestamp,duration,pkt_duration","-of","json",path]));
 assert.equal(p.streams.length,1);const stream=p.streams[0];
 assert.equal(stream.codec_type,"video");assert.equal(stream.time_base,evidence.timeBase);
 assert.equal(Number(stream.start_pts),0);assert.equal(Number(stream.duration_ts),evidence.durationTs);
 assert.equal(p.frames.length,evidence.frameCount);
 for(const [i,f] of p.frames.entries()){
  assert.equal(Number(f.best_effort_timestamp),i*evidence.frameDurationTs);
  const durations=[f.duration,f.pkt_duration].filter(v=>v!==undefined&&v!=="N/A");
  assert.ok(durations.length&&durations.every(v=>Number(v)===evidence.frameDurationTs));
 }
}
function pcmShape(path){
 const p=JSON.parse(run(ffprobe,["-v","error","-show_streams","-show_frames","-show_entries","stream=codec_name,sample_rate,channels,time_base,duration_ts:frame=best_effort_timestamp,nb_samples","-of","json",path]));
 assert.equal(p.streams.length,1);const s=p.streams[0];
 assert.equal(s.codec_name,"pcm_f32le");assert.equal(s.sample_rate,"48000");assert.equal(s.channels,2);assert.equal(s.time_base,"1/48000");assert.equal(Number(s.duration_ts),samples);
 let cursor=0;for(const f of p.frames){assert.equal(Number(f.best_effort_timestamp),cursor);assert.ok(f.nb_samples>0);cursor+=f.nb_samples;}
 assert.equal(cursor,samples);
}
function mix(a,b){assert.equal(a.length,b.length);const out=Buffer.alloc(a.length);for(let i=0;i<a.length;i+=4)out.writeFloatLE(Math.fround(a.readFloatLE(i)+b.readFloatLE(i)),i);return out;}
async function tree(path,prefix=""){
 const files=[];
 for(const f of (await readdir(path,{withFileTypes:true})).sort((a,b)=>a.name.localeCompare(b.name))){
  const abs=join(path,f.name),relative=prefix+f.name;
  if(f.isDirectory())files.push(...await tree(abs,relative+"/"));
  else files.push({path:relative,sha256:await fileSha(abs)});
 }
 return files;
}
const tc=f=>`00:00:${String(Math.floor(f/30)).padStart(2,"0")}:${String(f%30).padStart(2,"0")}`;
await mkdir(evidence,{recursive:true});
let app,page;
try{
 const a=join(root,"silent-a.mp4"),b=join(root,"silent-b.mp4"),voice=join(root,"voice-24k.wav"),amb=join(root,"amb-48k.wav"),bad=join(root,"unsupported-44100.wav");
 markerVideo(a,0);markerVideo(b,40);markerAudio(voice,24000,1,24000,0x1234abcd);markerAudio(amb,48000,2,72000,0x5123bcda);markerAudio(bad,44100,1,11025,0x4312789a);
 const senderPaths=[a,b,voice,amb,bad],senderHashes=await Promise.all(senderPaths.map(fileSha));
 app=await electron.launch({args:[resolve("out-v4/main/index.js")],env:{...process.env,AIVORA_V4_USER_DATA:profile,AIVORA_V4_FFMPEG:ffmpeg,AIVORA_V4_FFPROBE:ffprobe},timeout:60000});
 page=await app.firstWindow();page.setDefaultTimeout(60000);
 // Only existing native choosers are substituted; all editing and delivery
 // use visible production controls and their real renderer/Worker IPC.
 const choose=paths=>app.evaluate(({dialog},filePaths)=>{dialog.showOpenDialog=async()=>({canceled:false,filePaths});},paths);
 const chooseCancel=()=>app.evaluate(({dialog})=>{dialog.showOpenDialog=async()=>({canceled:true,filePaths:[]});});
 const stage=name=>page.getByRole("navigation",{name:"制作阶段"}).getByRole("button",{name:new RegExp(name)}).click();
 const status=text=>page.locator(".statusbar [role=status]").filter({hasText:text}).waitFor({timeout:120000});
 const snap=async()=>(await page.evaluate(()=>window.aivoraV4.request({kind:"snapshot"}))).snapshot;
 await page.getByRole("textbox",{name:"新工程剧名"}).fill("独立声音兼容交付");
 await page.getByRole("combobox",{name:"输出画幅"}).selectOption("360");
 await page.getByRole("button",{name:"创建空工程"}).click();
 await page.getByRole("textbox",{name:"剧本原文"}).fill("阿宁：你好。\n阿明：再见。");
 await page.getByRole("button",{name:"保存剧本",exact:true}).click();await status("保存剧本完成");
 await page.getByRole("button",{name:"确认故事节拍"}).click();await status("确认故事节拍完成");
 await stage("角色场景");await choose([a,b]);await page.getByRole("button",{name:"导入视频",exact:true}).click();await status("导入视频完成");
 await stage("分镜");await page.getByRole("button",{name:"生成本地导演计划"}).click();await status("生成本地导演计划完成");
 await page.getByRole("button",{name:"采用导演计划",exact:true}).click();await status("采用导演计划完成");
 const selects=page.getByRole("combobox",{name:/采用视频/});assert.equal(await selects.count(),2);
 await selects.nth(0).selectOption({label:"silent-a.mp4"});await status("采用镜头完成");
 await selects.nth(1).selectOption({label:"silent-b.mp4"});await status("采用镜头完成");
 // F06 native entry: the actual adopted preceding shot ends at marker
 // frame 39. Save and explicitly verify its current base-picture reference.
 const priorSnapshot=await snap(),tailParent=join(root,"tail-reference");await mkdir(tailParent);
 const targetCard=page.locator(".shot-groups .shot-card").nth(1);
 await targetCard.locator("details.take-panel").first().locator("summary").first().click();
 await choose([tailParent]);await targetCard.getByRole("button",{name:"保存已采用前镜的实际末帧参照"}).click();
 const tailView=targetCard.getByTestId("continuity-reference");
 await tailView.getByText("当前参照 · 已核对文件",{exact:true}).waitFor();
 await page.waitForFunction(()=>{const img=document.querySelector('img[alt="实际采用前镜末帧参照"]');return img?.complete&&img.naturalWidth===640;});
 const tailDir=join(tailParent,(await readdir(tailParent))[0]);
 const tail=JSON.parse(await readFile(join(tailDir,"manifest.json"),"utf8"));
 assert.equal(tail.source.index,39);assert.equal(tail.basis.displayFrame,39);
 assert.equal(tail.basis.previous.takeId,priorSnapshot.timeline.tracks.find(t=>t.kind==="video").clips[0].takeId);
 assert.equal(tail.png.sha256,await fileSha(join(tailDir,"tail.png")));
 assert.deepEqual(frameIds(join(tailDir,"tail.png")),[39]);
 const priorPreview=await tailView.getByRole("img",{name:"实际采用前镜末帧参照"}).getAttribute("src");
 await tailView.getByRole("button",{name:"重新核对已保存参照"}).click();
 await page.waitForFunction(()=>[...document.querySelectorAll("[data-testid=continuity-reference] button")].some(button=>button.textContent==="重新核对已保存参照"&&!button.disabled));
 assert.equal(await tailView.getByText("当前参照 · 已核对文件",{exact:true}).count(),1);
 assert.equal(await tailView.locator("..").getByRole("alert").count(),0);
 const refreshedPreview=await tailView.getByRole("img",{name:"实际采用前镜末帧参照"}).getAttribute("src");
 assert.ok(refreshedPreview&&refreshedPreview!==priorPreview,"重核必须发布新校验的私有预览复制件");
 assert.deepEqual(await snap(),priorSnapshot);
 await page.screenshot({path:join(evidence,"v4-continuity-reference.png")});
 // Re-open the same actual project and explicitly import its already-registered
 // original tail record, never silently exporting another frame.
 assert.equal(tail.version,2);assert.ok(tail.receiptId);
 const tailManifest=join(tailDir,"manifest.json"),tailManifestSha=await fileSha(tailManifest);
 await page.getByRole("button",{name:"关闭工程",exact:true}).click();await page.getByRole("heading",{name:"从剧本到成片"}).waitFor();
 await page.getByRole("button",{name:"重新打开",exact:true}).click();await status("恢复工程完成");
 assert.equal(await page.getByRole("navigation",{name:"制作阶段"}).getByRole("button",{name:/分镜/}).getAttribute("aria-current"),"step");
 await stage("剧本");await page.getByRole("textbox",{name:"剧本原文"}).waitFor();
 assert.equal(await page.getByRole("textbox",{name:"剧本原文"}).inputValue(),priorSnapshot.project.scriptText);
 await stage("分镜");
 await targetCard.locator("details.take-panel").first().locator("summary").first().click();
 assert.equal(await tailView.count(),0);
 await choose([tailManifest]);await targetCard.getByRole("button",{name:"打开已保存尾帧校验记录",exact:true}).click();
 await tailView.getByText("当前参照 · 已核对文件",{exact:true}).waitFor();
 assert.equal(await tailView.locator("xpath=..").getByRole("alert").count(),0);
 await page.waitForFunction(()=>{const img=document.querySelector('img[alt="实际采用前镜末帧参照"]');return img?.complete&&img.naturalWidth===640;});
 assert.notEqual(await tailView.getByRole("img",{name:"实际采用前镜末帧参照"}).getAttribute("src"),refreshedPreview);
 assert.equal(await fileSha(tailManifest),tailManifestSha);assert.equal(await fileSha(join(tailDir,"tail.png")),tail.png.sha256);
 assert.deepEqual((await readdir(tailParent)),[basename(tailDir)]);
 assert.deepEqual(await snap(),priorSnapshot);
 await page.screenshot({path:join(evidence,"v4-continuity-reopen.png")});
 await stage("剪辑");assert.equal(await page.getByTestId("timeline-clips").getByRole("button").count(),2);
 const locate=async frame=>{const code=page.getByRole("textbox",{name:"主时间码（非丢帧）"});await code.fill(tc(frame));await code.press("Enter");await page.waitForFunction(f=>document.querySelector('[data-testid="current-frame"]')?.getAttribute("data-frame")===String(f),frame);};
 const trim=async frame=>{await locate(frame);await page.getByRole("spinbutton",{name:"源起点帧"}).fill("4");await page.getByRole("spinbutton",{name:"源终点帧"}).fill("36");
  await page.getByRole("button",{name:"应用裁切"}).click();await status("应用裁切完成");};
 await trim(0);await trim(32);
 const panel=page.locator("details").filter({has:page.getByText("可编辑交付（OTIO）",{exact:true})});
 await panel.locator("summary").click();
 const format=panel.getByRole("combobox",{name:"可编辑交付格式"}),send=panel.getByRole("button",{name:"导出可编辑素材包",exact:true});
 const receipt=page.getByTestId("handoff-result"),blocked=page.getByTestId("handoff-block-reason");
 assert.equal(await format.inputValue(),"otio");
 await format.selectOption("kdenlive");await blocked.waitFor();
 assert.equal(await send.isEnabled(),false);assert.match(await blocked.textContent(),/无参与原声/);
 await format.selectOption("otio");
 const audioPanel=page.getByText("独立声音轨 / 声音所有权",{exact:true});
 await audioPanel.click();await locate(0);
 const ownership=page.getByRole("combobox",{name:"视频声音所有权"});
 await ownership.selectOption("mute");await status("修改声音所有权完成");
 await locate(32);await ownership.selectOption("replace");await status("修改声音所有权完成");
 await choose([voice,amb]);await page.getByRole("button",{name:"导入独立音频"}).click();await status("导入独立音频完成");
 const addAudio=async(name,role,at)=>{await locate(at);await page.getByRole("combobox",{name:"独立音频素材"}).selectOption({label:name});
  await page.getByRole("combobox",{name:"音轨角色"}).selectOption(role);
  await page.getByRole("spinbutton",{name:"音频音量倍率"}).fill("1");
  await page.getByRole("button",{name:"添加到当前播放头"}).click();await status("添加独立音频完成");};
 await addAudio("voice-24k.wav","dialogue",4);await addAudio("amb-48k.wav","ambience",10);
 // Exercise actual ordinary mix controls and PCM consequence before the
 // handoff tests. No production UI/IPC is mocked; only the save chooser.
 const mixStart=await snap(),voiceTrack=mixStart.timeline.tracks.find(t=>t.kind==="audio"&&t.clips[0].audioRole==="dialogue");
 const ambTrack=mixStart.timeline.tracks.find(t=>t.kind==="audio"&&t.clips[0].audioRole==="ambience");
 assert.ok(voiceTrack&&ambTrack);const voiceClip=voiceTrack.clips[0];
 const mixTrack=()=>page.locator(`[data-track-id="${voiceTrack.id}"]`),mixClip=()=>mixTrack().locator(`[data-clip-id="${voiceClip.id}"]`);
 const gainInput=()=>mixClip().getByRole("spinbutton",{name:`片段音量倍率 ${voiceClip.id}`});
 const clipMute=()=>mixClip().getByRole("button",{name:`片段静音 ${voiceClip.id}`});
 const trackMute=()=>mixTrack().getByRole("button",{name:`整轨静音 ${voiceTrack.id}`});
 const savedTrack=async()=>(await snap()).timeline.tracks.find(t=>t.id===voiceTrack.id);
 const setGain=async value=>{await gainInput().fill(String(value));await mixClip().getByRole("button",{name:"应用音量",exact:true}).click();await status("修改独立音频音量完成");assert.equal((await savedTrack()).clips[0].gain,value);};
 await setGain(.375);assert.equal(await send.isEnabled(),false);assert.match(await blocked.textContent(),/音轨静音.*非单位增益/);
 await clipMute().click();await status("静音独立音频片段完成");
 await trackMute().click();await status("静音整条独立音轨完成");
 const mutedSnapshot=await snap(),mutedTrack=await savedTrack();assert.equal(mutedTrack.muted,true);assert.equal(mutedTrack.clips[0].muted,true);assert.equal(mutedTrack.clips[0].gain,.375);
 assert.deepEqual(mutedSnapshot.timeline.tracks.find(t=>t.id===ambTrack.id),ambTrack);
 const mutedMovie=join(root,"actual-muted-mix.mp4");
 await app.evaluate(({dialog},filePath)=>{dialog.showSaveDialog=async()=>({canceled:false,filePath});},mutedMovie);
 // A deliberately muted dialogue is useful for auditioning the ambience,
 // but cannot pass delivery. Assert both properties on the very same edit.
 await page.getByRole("button",{name:"导出 MP4",exact:true}).click();
 await page.locator(".statusbar .status.error").filter({hasText:/对白 .*没有实际参与的对白音轨或原声/}).waitFor();
 await assert.rejects(stat(mutedMovie),{code:"ENOENT"});
 assert.deepEqual(await snap(),mutedSnapshot);
 const sessions=(await readdir(profile)).filter(n=>n.startsWith("preview-session-"));
 assert.equal(sessions.length,1);
 const session=join(profile,sessions[0]),known=new Set(await readdir(session));
 await page.getByRole("button",{name:"预览整集",exact:true}).click();await status("整集预览完成");
 const movies=(await readdir(session)).filter(n=>n.endsWith(".mp4")&&!known.has(n));
 assert.equal(movies.length,1);
 const mutedPcm=decode(join(session,movies[0])),peak=(lo,hi)=>{let p=0;for(let i=lo*8;i<hi*8;i+=4)p=Math.max(p,Math.abs(mutedPcm.readFloatLE(i)));return p;};
 // Voice-only window is silent; independent ambience still plays exactly
 // on its original later placement. AAC only has a tolerance check here.
 const mutedVoicePeak=peak(8000,12000),audibleAmbiencePeak=peak(65000,70000);
 assert.ok(mutedVoicePeak<.001&&audibleAmbiencePeak>.02);
 assert.deepEqual(await snap(),mutedSnapshot);
 await page.getByRole("button",{name:"关闭工程",exact:true}).click();await page.getByRole("heading",{name:"从剧本到成片"}).waitFor();
 await page.getByRole("button",{name:"重新打开",exact:true}).click();await status("恢复工程完成");
 assert.equal(await page.getByRole("navigation",{name:"制作阶段"}).getByRole("button",{name:/剪辑/}).getAttribute("aria-current"),"step");
 await stage("剧本");await page.getByRole("textbox",{name:"剧本原文"}).waitFor();
 assert.equal(await page.getByRole("textbox",{name:"剧本原文"}).inputValue(),priorSnapshot.project.scriptText);
 await stage("剪辑");
 assert.deepEqual(await snap(),mutedSnapshot);
 await audioPanel.click();await panel.locator("summary").click();
 assert.equal(await trackMute().getAttribute("aria-pressed"),"true");assert.equal(await clipMute().getAttribute("aria-pressed"),"true");assert.equal(await gainInput().inputValue(),"0.375");
 await trackMute().click();await status("恢复独立音轨完成");
 assert.equal((await savedTrack()).muted,undefined);assert.equal((await savedTrack()).clips[0].muted,true);
 await clipMute().click();await status("恢复独立音频片段完成");assert.equal((await savedTrack()).clips[0].muted,undefined);assert.equal((await savedTrack()).clips[0].gain,.375);
 await page.getByRole("button",{name:"撤销",exact:true}).click();await status("撤销完成");assert.equal((await savedTrack()).clips[0].muted,true);
 await page.getByRole("button",{name:"重做",exact:true}).click();await status("重做完成");assert.equal((await savedTrack()).clips[0].muted,undefined);
 await setGain(1);assert.deepEqual((await snap()).timeline,mixStart.timeline);assert.equal(await blocked.count(),0);
 // An explicitly imported, exact 32-frame replacement replaces only the
 // second current cut. The first adopted neighbor stays locked.
 const fixedPath=join(root,"fixed-32.mp4");markerVideo(fixedPath,120,32);
 await stage("角色场景");await choose([fixedPath]);await page.getByRole("button",{name:"导入视频",exact:true}).click();await status("导入视频完成");
 await stage("分镜");
 const fixedNeighbor=page.locator(".shot-groups .shot-card").nth(0),fixedTarget=page.locator(".shot-groups .shot-card").nth(1);
 const openTakes=async card=>{const d=card.locator("details.take-panel").first();if(await d.getAttribute("open")===null)await d.locator("summary").first().click();};
 await openTakes(fixedNeighbor);await fixedNeighbor.getByRole("button",{name:"锁定镜头",exact:true}).click();await status("锁定镜头完成");
 await openTakes(fixedTarget);await fixedTarget.getByRole("combobox",{name:"新增视频候选素材"}).selectOption({label:"fixed-32.mp4"});
 await fixedTarget.getByRole("button",{name:"加入视频候选",exact:true}).click();await status("加入视频候选完成");
 const fixedBefore=await snap(),fixedClips=fixedBefore.timeline.tracks.find(t=>t.kind==="video").clips;
 const fixedCandidate=fixedTarget.locator(".candidate-row").filter({hasText:"fixed-32.mp4 · 本稿候选"});
 await fixedCandidate.getByRole("button",{name:"固定窗口换用（保留声音与剪点）",exact:true}).click();await status("固定窗口换用候选完成");
 const fixedAfter=await snap(),fixedNewClips=fixedAfter.timeline.tracks.find(t=>t.kind==="video").clips;
 assert.deepEqual(fixedNewClips[0],fixedClips[0]);assert.equal(fixedAfter.production.takeSelections.find(t=>t.shotId===fixedClips[0].shotId).locked,true);
 assert.equal(fixedNewClips[1].timelineStartTick,fixedClips[1].timelineStartTick);
 assert.equal(fixedNewClips[1].sourceOutTick-fixedNewClips[1].sourceInTick,32*8000);
 assert.equal(fixedNewClips[1].assetId,await fileSha(fixedPath));assert.notEqual(fixedNewClips[1].takeId,fixedClips[1].takeId);
 assert.deepEqual(fixedAfter.timeline.tracks.filter(t=>t.kind==="audio"),fixedBefore.timeline.tracks.filter(t=>t.kind==="audio"));
 await stage("剪辑");const fixedMovie=join(root,"fixed-window-preview.mp4");
 await app.evaluate(({dialog},filePath)=>{dialog.showSaveDialog=async()=>({canceled:false,filePath});},fixedMovie);
 await page.getByRole("button",{name:"导出 MP4",exact:true}).click();await status("MP4 已导出");
 assert.deepEqual(frameIds(fixedMovie),[...Array.from({length:32},(_,i)=>i+4),...Array.from({length:32},(_,i)=>i+120)]);
 await page.getByRole("button",{name:"撤销",exact:true}).click();await status("撤销完成");
 assert.deepEqual((await snap()).timeline,fixedBefore.timeline);assert.deepEqual((await snap()).production.takeSelections,fixedBefore.production.takeSelections);
 await stage("分镜");await openTakes(fixedNeighbor);await fixedNeighbor.getByRole("button",{name:"解锁镜头",exact:true}).click();await status("解锁镜头完成");
 await stage("剪辑");await panel.locator("summary").click();
 if(await audioPanel.locator("xpath=..").getAttribute("open")===null)await audioPanel.click();
 assert.equal(await page.getByRole("button",{name:"导入独立音频",exact:true}).isVisible(),true);
 const before=await snap();assert.equal(before.timeline.audioMode,"mixed");
 assert.deepEqual(before.timeline.tracks.find(t=>t.kind==="video").clips.map(c=>c.audio.participation),["mute","replace"]);
 const audioTracks=before.timeline.tracks.filter(t=>t.kind==="audio");assert.equal(audioTracks.length,2);
 const voiceAsset=before.assets.find(x=>x.name==="voice-24k.wav"),ambAsset=before.assets.find(x=>x.name==="amb-48k.wav");
 assert.ok(voiceAsset&&ambAsset);assert.equal(voiceAsset.kind,"audio");assert.equal(ambAsset.kind,"audio");
 assert.equal(voiceAsset.id,senderHashes[2]);assert.equal(voiceAsset.sha256,senderHashes[2]);assert.equal(voiceAsset.durationTick,240000);
 assert.equal(ambAsset.id,senderHashes[3]);assert.equal(ambAsset.sha256,senderHashes[3]);assert.equal(ambAsset.durationTick,360000);
 const audioPlacements=audioTracks.map(track=>{
  assert.equal(track.clips.length,1);const c=track.clips[0];
  return {trackId:track.id,clipId:c.id,assetId:c.assetId,audioRole:c.audioRole,gain:c.gain,pan:c.pan??0,
   sourceInTick:c.sourceInTick,sourceOutTick:c.sourceOutTick,timelineStartTick:c.timelineStartTick};
 });
 assert.equal(new Set(audioPlacements.map(p=>p.trackId)).size,2);
 assert.deepEqual(audioPlacements.map(({trackId:_trackId,clipId:_clipId,...placement})=>placement),[
  {assetId:voiceAsset.id,audioRole:"dialogue",gain:1,pan:0,sourceInTick:0,sourceOutTick:240000,timelineStartTick:32000},
  {assetId:ambAsset.id,audioRole:"ambience",gain:1,pan:0,sourceInTick:0,sourceOutTick:360000,timelineStartTick:80000}
 ]);
 assert.ok(before.assets.every(x=>x.relativePath.endsWith(".media")));
 assert.equal(await format.inputValue(),"otio");
 await choose([evidence]);await send.click();await status("可编辑素材包已导出");await receipt.waitFor();
 assert.equal(await receipt.getAttribute("data-format"),"otio");
 const ordinary=await receipt.getAttribute("data-directory");assert.ok(ordinary);
 const normalManifest=await json(join(ordinary,"manifest.json"));
 assert.equal(normalManifest.schema,"aivora-otio-handoff-v1");assert.equal(normalManifest.plan.audioMode,"mixed");
 assert.equal(normalManifest.plan.totalFrames,totalFrames);assert.equal(normalManifest.media.length,4);
 for(const media of normalManifest.media){assert.ok(media.path.endsWith(".media"));assert.ok(senderHashes.includes(media.sha256));assert.equal(await fileSha(join(ordinary,media.path)),media.sha256);}
 assert.ok(normalManifest.plan.videoSpans.every(v=>!v.nativeAudio));
 assert.deepEqual(await snap(),before);
 await format.selectOption("kdenlive");assert.equal(await blocked.count(),0);
 await choose([evidence]);await send.click();await status("Kdenlive 兼容素材包已导出");
 await page.locator('[data-testid="handoff-result"][data-format="kdenlive"]').waitFor();
 const compat=await receipt.getAttribute("data-directory");assert.ok(compat);
 const manifest=await json(join(compat,"manifest.json"));
 assert.equal(manifest.schema,"aivora-kdenlive-exact-av-stems-v2");
 assert.deepEqual(await readFile(join(ordinary,"manifest.json")),await readFile(join(compat,"original/manifest.json")));
 assert.deepEqual(await readFile(join(ordinary,"timeline.otio")),await readFile(join(compat,"original/timeline.otio")));
 const actualIds=manifest.occurrences.flatMap(p=>frameIds(join(compat,p.path)));
 assert.deepEqual(actualIds,[...Array.from({length:32},(_,i)=>4+i),...Array.from({length:32},(_,i)=>44+i)]);
 assert.equal(manifest.occurrences.length,2);
 for(const p of manifest.occurrences){assert.equal(p.frameCount,32);assert.equal(p.presentation.startPts,0);assert.equal(p.presentation.durationTs,p.presentation.frameDurationTs*32);
  assert.equal(await fileSha(join(compat,p.path)),p.sha256);proxyShape(join(compat,p.path),p.presentation);}
 for(const media of normalManifest.media)assert.equal(await fileSha(join(compat,"original",media.path)),media.sha256);
 assert.equal(manifest.audio.stems.length,2);
 assert.deepEqual(manifest.audio.sources.map(s=>[s.native.sampleRate,s.native.channels,s.native.sampleCount,s.canonical.sampleCount]),[[24000,1,24000,48000],[48000,2,72000,72000]]);
 const stems=new Map();
 for(const s of manifest.audio.stems){const file=join(compat,s.path),decoded=decode(file);pcmShape(file);assert.equal(decoded.length,samples*8);
  assert.equal(sha(decoded),s.decoded.orderedPcmF32Sha256);assert.equal(await fileSha(file),s.sha256);stems.set(s.trackId,decoded);}
 assert.deepEqual(await snap(),before);
 const previousTrees=[await tree(ordinary),await tree(compat)];
 await receipt.screenshot({path:join(evidence,"handoff-compatible.png")});
 const folders=await readdir(evidence);
 await chooseCancel();await send.click();await status("导出已取消");
 assert.deepEqual((await readdir(evidence)).sort(),folders.sort());assert.equal(await receipt.getAttribute("data-directory"),compat);
 const cancelParent=join(root,"cancel-parent");await mkdir(cancelParent);await choose([cancelParent]);await send.click();
 let witness;
 const deadline=Date.now()+30000;
 while(!witness&&Date.now()<deadline){
  const folder=(await readdir(cancelParent)).find(n=>n.startsWith("AIVORA-KDENLIVE-"));
  if(folder){const path=join(cancelParent,folder),first=await stat(join(path,"stems/000001.wav")).catch(()=>undefined),published=await stat(join(path,"manifest.json")).catch(()=>undefined);
   if(first?.size&&!published)witness={path,firstStemBytes:first.size};
  }
  if(!witness)await new Promise(r=>setTimeout(r,10));
 }
 assert.ok(witness,"必须观察到实际首轨已发布、根清单未发布后取消");
 await page.getByRole("button",{name:"取消渲染",exact:true}).click();await status("导出已取消");
 assert.deepEqual(await readdir(cancelParent),[]);
 assert.equal(await receipt.getAttribute("data-directory"),compat);
 assert.deepEqual(await snap(),before);assert.deepEqual(await tree(ordinary),previousTrees[0]);assert.deepEqual(await tree(compat),previousTrees[1]);
 // An unsupported physical source format fails in the real backend, not by
 // a renderer guess or a silent fallback to ordinary OTIO.
 await choose([bad]);await page.getByRole("button",{name:"导入独立音频"}).click();await status("导入独立音频完成");
 await addAudio("unsupported-44100.wav","ambience",0);const unsupported=await snap();
 assert.equal(await blocked.count(),0);
 const rejectedParent=join(root,"rejected-parent");await mkdir(rejectedParent);await choose([rejectedParent]);await send.click();
 await page.locator(".statusbar .status.error").filter({hasText:"WAV PCM"}).waitFor({timeout:120000});
 assert.deepEqual(await readdir(rejectedParent),[]);assert.deepEqual(await snap(),unsupported);
 assert.equal(await receipt.getAttribute("data-directory"),compat);
 await page.getByRole("button",{name:"撤销",exact:true}).click();await status("撤销完成");
 assert.deepEqual((await snap()).timeline,before.timeline);
 // Add a genuine subtitle without changing the independent audio. This
 // must block compatibility instead of removing text or switching language.
 await locate(0);await page.getByText(/字幕 · 0 个当前语言时间段/).click();
 await page.getByRole("combobox",{name:"字幕原文对白"}).selectOption({label:"你好。"});
 await page.getByRole("button",{name:"保存源定位字幕"}).click();await status("保存源定位字幕完成");
 await blocked.waitFor();assert.match(await blocked.textContent(),/多语言可移植交付（字幕与代表音轨分开）/);
 assert.match(await blocked.textContent(),/视频母版、各语种 SRT\/ASS 和已有独立 WAV 音轨.*不是可编辑原剪辑工程/);
 assert.equal(await format.inputValue(),"kdenlive");assert.equal(await send.isEnabled(),false);
 assert.match(await receipt.textContent(),/历史版本/);
 await locate(32);
 await page.getByRole("combobox",{name:"字幕原文对白"}).selectOption({label:"再见。"});
 await page.getByRole("button",{name:"保存源定位字幕"}).click();await status("保存源定位字幕完成");
 const withSubtitle=await snap();assert.deepEqual(withSubtitle.timeline,before.timeline);
 const lines=withSubtitle.production.subtitleDocuments.find(doc=>doc.episodeId===withSubtitle.production.activeEpisodeId).document.lines;
 assert.deepEqual(lines.map(l=>l.sourceText).sort(),["你好。","再见。"].sort());
 // Existing, actual portable delivery is a PCM master oracle. No extra user
 // operation is required for ordinary handoff; this comparison is test-only.
 await page.getByText("多语言可移植交付（字幕与代表音轨分开）",{exact:true}).click();
 const previousBundles=new Set(await readdir(evidence));
 await choose([evidence]);await page.getByRole("button",{name:"导出所选语种交付包"}).click();
 await page.getByTestId("portable-delivery-result").waitFor({timeout:120000});
 const bundles=(await readdir(evidence)).filter(n=>n.startsWith("AIVORA-delivery-")&&!previousBundles.has(n));
 assert.equal(bundles.length,1);const [bundleFolder]=bundles;
 const bundlePath=join(evidence,bundleFolder),bundle=await json(join(bundlePath,"manifest.json")),variant=bundle.variants[0];
 assert.equal(bundle.variants.length,1);assert.equal(variant.language,"zh-CN");assert.equal(variant.format.frames,totalFrames);assert.equal(variant.samples48k,samples);
 const picture=bundle.pictures.find(p=>p.id===variant.pictureId);assert.ok(picture);
 for(const file of [picture.videoOnly,variant.srt,variant.ass])assert.equal(await fileSha(join(bundlePath,file.path)),file.sha256);
 assert.equal(variant.independentTracks.length,2);
 for(const track of variant.independentTracks){const wav=join(bundlePath,track.wav.path);pcmShape(wav);assert.equal(await fileSha(wav),track.wav.sha256);assert.deepEqual(decode(wav),stems.get(track.trackId));}
 const master=join(bundlePath,variant.pcmMix.path);pcmShape(master);assert.equal(await fileSha(master),variant.pcmMix.sha256);
 assert.deepEqual(decode(master),mix(...stems.values()));
 assert.deepEqual(await snap(),withSubtitle);assert.deepEqual(await tree(ordinary),previousTrees[0]);assert.deepEqual(await tree(compat),previousTrees[1]);
 assert.deepEqual(await Promise.all(senderPaths.map(fileSha)),senderHashes);
 await receipt.scrollIntoViewIfNeeded();await page.screenshot({path:join(evidence,"handoff-historical-and-subtitle-block.png")});
 await writeFile(join(evidence,"result.json"),JSON.stringify({ok:true,nativeWindow:true,ordinary,compat,originalPackageIdentical:true,actualIds,samples,
  audioPlacements,stemHashes:[...stems].map(([trackId,b])=>({trackId,sha256:sha(b)})),portableMasterSha256:sha(decode(master)),actualStemMixEquality:true,ordinaryAudioMixControls:{mutedVoicePeak,audibleAmbiencePeak,undoReopen:true},
  cancellation:{firstStemBytes:witness.firstStemBytes,clean:true},unsupportedSourceRejected:true,subtitleBlock:true,historicalReceipt:true,sourceUnchanged:true,providerGeneration:false},null,2));
 console.log(JSON.stringify({ok:true,nativeWindow:true,actualFrames:actualIds.length,samples,actualStemMixEquality:true,ordinaryAudioMixControls:true,cancelled:true,history:true,providerGeneration:false}));
} catch(error){
 if(page)await page.screenshot({path:join(evidence,"handoff-failure.png"),timeout:5000}).catch(()=>undefined);
 throw error;
} finally{if(app)await app.close();await rm(root,{recursive:true,force:true});}
