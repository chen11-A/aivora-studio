import assert from "node:assert/strict";
import {mkdtemp,mkdir,rm,writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join,resolve} from "node:path";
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
  async function refresh(){if((await review.getAttribute("open"))===null)await review.getByText("语音识别证据 / 人工字幕卡点",{exact:true}).click();await review.getByRole("button",{name:"查看已保存语音证据"}).click();await review.getByTestId("speech-review-list").waitFor();const options=review.getByRole("combobox",{name:"语音证据记录"});await options.selectOption({index:1});await review.getByTestId("speech-evidence").waitFor();}
  await refresh();assert.equal(await review.getByTestId("speech-evidence").getAttribute("data-status"),"current");
  const first=review.getByRole("checkbox",{name:"选择识别词 1 你好"}),second=review.getByRole("checkbox",{name:"选择识别词 2 世界"}),missing=review.getByRole("checkbox",{name:"选择识别词 3 。"});
  assert.equal(await missing.isDisabled(),true,"absent provider time cannot be invented");
  await first.check();await second.check();await review.getByRole("combobox",{name:"确认语音台词角色"}).selectOption("actor");
  const suggest=review.getByRole("button",{name:"核对所选词并生成时间建议"});assert.equal(await suggest.isDisabled(),true,"partial grouping forbids stitching intervals");
  await second.uncheck();await suggest.click();const result=review.getByTestId("speech-suggestion");await result.waitFor();assert.match(await result.innerText(),/0\.133 s – 0\.433 s/);assert.match(await result.innerText(),/未写入字幕/);
  assert.deepEqual((await snapshot()).snapshot,before.snapshot,"review did not alter real stored project or revision");
  await review.screenshot({path:join(evidence,"current-suggestion.png")});
  // Real user trim invalidates the bound picture/cue. The previously shown
  // suggestion disappears, while saved evidence remains inspectable as historical.
  await page.getByRole("spinbutton",{name:"源起点帧"}).fill("1");await page.getByRole("button",{name:"应用裁切"}).click();await status("应用裁切完成");
  assert.equal(await review.getByTestId("speech-suggestion").count(),0);
  await refresh();assert.equal(await review.getByTestId("speech-evidence").getAttribute("data-status"),"stale");assert.equal(await first.isDisabled(),true);assert.equal(await suggest.count(),0);
  await review.screenshot({path:join(evidence,"stale-after-trim.png")});
  await page.getByRole("button",{name:"撤销",exact:true}).click();await status("撤销完成");await refresh();assert.equal(await review.getByTestId("speech-evidence").getAttribute("data-status"),"current");
  const after=await snapshot();assert.deepEqual(after.snapshot.production.subtitleDocuments,before.snapshot.production.subtitleDocuments);assert.deepEqual(after.snapshot.timeline,before.snapshot.timeline);
  await writeFile(join(evidence,"evidence.json"),JSON.stringify({fixture:"injected protocol with actual silent WAV, no provider call",beforeRevision:before.snapshot.revision,afterRevision:after.snapshot.revision,suggestionTicks:[32000,104000],unchangedSubtitle:true,trimStale:true,undoCurrent:true},null,2));
  console.log(JSON.stringify({ok:true,offlineFixture:true,suggestionOnly:true,trimStale:true,undoCurrent:true}));
 }finally{await app.close();}
}finally{await rm(root,{recursive:true,force:true});}
