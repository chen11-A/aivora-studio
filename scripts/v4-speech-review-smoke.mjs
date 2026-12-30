import assert from "node:assert/strict";
import {mkdtemp,mkdir,rm,writeFile,readFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join,resolve} from "node:path";
import {createHash} from "node:crypto";
import {spawnSync} from "node:child_process";
import {_electron as electron} from "playwright-core";

const root=await mkdtemp(join(tmpdir(),"aivora-v4-speech-review-"));
const evidence=resolve("artifacts/v4-smoke/speech-review");await mkdir(evidence,{recursive:true});
const fixture=join(root,"fixture"),profile=join(root,"profile");
const ffmpeg=process.env.AIVORA_V4_FFMPEG||"ffmpeg",ffprobe=process.env.AIVORA_V4_FFPROBE||"ffprobe";
try{
 // Actual local imported WAV and video + injected provider protocol and receipt.
 // This cannot establish any real ASR capability/accuracy; no model is contacted.
 const seeded=spawnSync(process.execPath,[resolve("node_modules/vitest/vitest.mjs"),"run","src/v4/app/speech-review.test.ts"],{env:{...process.env,AIVORA_TEST_SPEECH_FIXTURE_DIR:fixture,AIVORA_V4_FFMPEG:ffmpeg,AIVORA_V4_FFPROBE:ffprobe},encoding:"utf8",windowsHide:true,timeout:120000});
 assert.equal(seeded.status,0,`${seeded.stdout}\n${seeded.stderr}`);
 const app=await electron.launch({args:["--use-angle=swiftshader",resolve("out-v4/main/index.js")],env:{...process.env,AIVORA_V4_USER_DATA:profile,AIVORA_V4_FFMPEG:ffmpeg,AIVORA_V4_FFPROBE:ffprobe},timeout:60000});
 try{
  const page=await app.firstWindow();page.setDefaultTimeout(60000);
  await app.evaluate(({dialog},project)=>{dialog.showOpenDialog=async()=>({canceled:false,filePaths:[project]});},join(fixture,"project"));
  const status=text=>page.getByRole("status").filter({hasText:text}).waitFor({timeout:180000});
  await page.getByRole("button",{name:"打开工程"}).click();await status("打开工程完成");
  await page.getByRole("navigation",{name:"制作阶段"}).getByRole("button",{name:/剪辑/}).click();
  const snapshot=()=>page.evaluate(()=>window.aivoraV4.request({kind:"snapshot"})); // evidence-only before/after assertion, no edits via IPC
  const before=await snapshot();assert.equal(before.kind,"project");
  await page.getByText(/^字幕 · /).click();const subtitles=page.locator(".subtitle-panel");await subtitles.getByRole("combobox",{name:"选择字幕条目"}).selectOption("line");
  const review=page.locator(".speech-review");
  const voiceId=before.snapshot.production.subtitleDocuments[0].document.lines[0].variants[0].voice.assetId;
  const asset=before.snapshot.assets.find(a=>a.id===voiceId);
  const sha=bytes=>createHash("sha256").update(bytes).digest("hex");
  const source=await readFile(join(fixture,"project",asset.relativePath));assert.equal(sha(source),asset.sha256);
  const audio=page.getByLabel("独立原声试听",{exact:true});
  const playback=async seconds=>{
   await audio.waitFor();
   await page.waitForFunction(duration=>{const el=document.querySelector('audio[aria-label="独立原声试听"]');return el&&el.readyState>=3&&Math.abs(el.duration-duration)<.001;},seconds);
   return audio.getAttribute("src");
  };
  const cached=async url=>app.evaluate(async({net},url)=>{const response=await net.fetch(url);return {status:response.status,bytes:Buffer.from(await response.arrayBuffer()).toString("base64")};},url);
  async function revoked(url){for(let i=0;i<40;i++){const result=await cached(url);if(result.status===404)return;await page.waitForTimeout(50);}assert.fail("released local audio URL still served");}
  await subtitles.getByRole("textbox",{name:"字幕语言代码"}).fill("zh-CN");
  await subtitles.getByRole("combobox",{name:"字幕配音素材"}).selectOption(voiceId);
  await subtitles.getByRole("spinbutton",{name:"配音源结束秒数"}).fill(".5");
  await subtitles.getByRole("button",{name:"试听待绑定音频"}).click();
  const candidateUrl=await playback(.5),candidate=await cached(candidateUrl);assert.equal(candidate.status,200);
  const auditionPath=join(root,"diagnostic-candidate.wav");await writeFile(auditionPath,Buffer.from(candidate.bytes,"base64"));
  const decoded=spawnSync(ffmpeg,["-v","error","-nostdin","-i",auditionPath,"-map","0:a:0","-c:a","pcm_s16le","-f","s16le","-"],{windowsHide:true});
  assert.equal(decoded.status,0);assert.equal(decoded.stdout.length,12000*2);assert.ok(decoded.stdout.every(b=>b===0),"silent original half-range must remain silent; no model called");
  await subtitles.getByRole("spinbutton",{name:"配音源结束秒数"}).fill(".75");assert.equal(await audio.count(),0);await revoked(candidateUrl);
  await subtitles.getByRole("spinbutton",{name:"配音源结束秒数"}).fill(".5");assert.equal(await audio.count(),0,"switching back must not resurrect audition");

  // Existing full programme player is real and initially playable; starting isolated audition pauses it.
  await page.getByRole("button",{name:"预览整集"}).click();await status("整集预览完成");
  const programme=page.getByLabel("整集真实视频预览",{exact:true});
  await page.waitForFunction(()=>{const v=document.querySelector('video[aria-label="整集真实视频预览"]');return v&&v.readyState>=2;});
  await page.getByRole("button",{name:"播放",exact:true}).click();
  await page.waitForFunction(()=>{const v=document.querySelector('video[aria-label="整集真实视频预览"]');return v&&!v.paused&&!v.ended;});
  await subtitles.getByRole("button",{name:"试听当前绑定音频"}).click();
  const boundUrl=await playback(1);assert.equal(await programme.evaluate(v=>v.paused),true);
  const bound=await cached(boundUrl);assert.equal(bound.status,200);assert.equal(sha(Buffer.from(bound.bytes,"base64")),asset.sha256);
  await page.getByRole("button",{name:"播放",exact:true}).click();assert.equal(await audio.count(),0);await revoked(boundUrl);
  if(await page.getByRole("button",{name:"暂停",exact:true}).count())await page.getByRole("button",{name:"暂停",exact:true}).click();
  assert.deepEqual((await snapshot()).snapshot,before.snapshot,"audition and playback did not modify the project");

  async function refresh(){if((await review.getAttribute("open"))===null)await review.getByText("语音识别证据 / 人工字幕卡点",{exact:true}).click();await review.getByRole("button",{name:"查看已保存语音证据"}).click();await review.getByTestId("speech-review-list").waitFor();const options=review.getByRole("combobox",{name:"语音证据记录"});await options.selectOption({index:1});await review.getByTestId("speech-evidence").waitFor();}
  await refresh();assert.equal(await review.getByTestId("speech-evidence").getAttribute("data-status"),"current");
  const first=review.getByRole("checkbox",{name:"选择识别词 1 你好"}),second=review.getByRole("checkbox",{name:"选择识别词 2 世界"}),missing=review.getByRole("checkbox",{name:"选择识别词 3 。"});
  assert.equal(await missing.isDisabled(),true,"absent provider time cannot be invented");
  await first.check();await second.check();await review.getByRole("combobox",{name:"确认语音台词角色"}).selectOption("actor");
  const suggest=review.getByRole("button",{name:"核对所选词并生成时间建议"});assert.equal(await suggest.isDisabled(),true,"partial grouping forbids stitching intervals");
  await second.uncheck();await suggest.click();const result=review.getByTestId("speech-suggestion");await result.waitFor();assert.match(await result.innerText(),/0\.133 s – 0\.433 s/);assert.match(await result.innerText(),/未写入字幕/);
  assert.deepEqual((await snapshot()).snapshot,before.snapshot,"review did not alter real stored project or revision");
  await review.screenshot({path:join(evidence,"current-suggestion.png")});
  await review.getByRole("button",{name:"试听当前证据原声"}).click();const evidenceUrl=await playback(1);
  const evidenceAudio=await cached(evidenceUrl);assert.equal(evidenceAudio.status,200);assert.equal(sha(Buffer.from(evidenceAudio.bytes,"base64")),asset.sha256);
  await subtitles.screenshot({path:join(evidence,"isolated-audio-player.png")});
  // Real user trim invalidates the bound picture/cue. The previously shown
  // suggestion disappears, while saved evidence remains inspectable as historical.
  await page.getByRole("spinbutton",{name:"源起点帧"}).fill("1");await page.getByRole("button",{name:"应用裁切"}).click();await status("应用裁切完成");
  assert.equal(await review.getByTestId("speech-suggestion").count(),0);assert.equal(await audio.count(),0);await revoked(evidenceUrl);
  await refresh();assert.equal(await review.getByTestId("speech-evidence").getAttribute("data-status"),"stale");assert.equal(await first.isDisabled(),true);assert.equal(await suggest.count(),0);assert.equal(await review.getByRole("button",{name:"试听当前证据原声"}).count(),0);
  await review.screenshot({path:join(evidence,"stale-after-trim.png")});
  await page.getByRole("button",{name:"撤销",exact:true}).click();await status("撤销完成");await refresh();assert.equal(await review.getByTestId("speech-evidence").getAttribute("data-status"),"current");
  const after=await snapshot();assert.deepEqual(after.snapshot.production.subtitleDocuments,before.snapshot.production.subtitleDocuments);assert.deepEqual(after.snapshot.timeline,before.snapshot.timeline);
  await writeFile(join(evidence,"evidence.json"),JSON.stringify({fixture:"injected protocol with actual silent WAV, no provider call",beforeRevision:before.snapshot.revision,afterRevision:after.snapshot.revision,suggestionTicks:[32000,104000],unchangedSubtitle:true,trimStale:true,undoCurrent:true,actualAudioMetadataAndCanplay:true,cutSamples:12000,originalSha256:asset.sha256,programmePaused:true,privateUrlsRevoked:true},null,2));
  console.log(JSON.stringify({ok:true,offlineFixture:true,suggestionOnly:true,trimStale:true,undoCurrent:true}));
 }finally{await app.close();}
}finally{await rm(root,{recursive:true,force:true});}
