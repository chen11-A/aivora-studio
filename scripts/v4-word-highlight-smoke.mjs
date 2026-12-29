import assert from "node:assert/strict";
import {mkdtemp,mkdir,readdir,rm,writeFile,copyFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join,resolve} from "node:path";
import {spawnSync} from "node:child_process";
import {_electron as electron} from "playwright-core";
const root=await mkdtemp(join(tmpdir(),"aivora-v4-word-highlight-"));
const evidence=resolve("artifacts/v4-smoke/word-highlight");await mkdir(evidence,{recursive:true});
const fixture=join(root,"fixture"),profile=join(root,"profile"),ffmpeg=process.env.AIVORA_V4_FFMPEG||"ffmpeg",ffprobe=process.env.AIVORA_V4_FFPROBE||"ffprobe";
function count(path){const r=spawnSync(ffmpeg,["-v","error","-threads","1","-i",path,"-frames:v","1","-pix_fmt","rgb24","-f","rawvideo","-"],{maxBuffer:2*1024*1024,windowsHide:true});assert.equal(r.status,0,r.stderr.toString());assert.equal(r.stdout.length,640*360*3);let yellow=0,white=0,xsum=0;for(let i=0;i<r.stdout.length;i+=3){const [red,green,blue]=r.stdout.subarray(i,i+3);if(red>160&&green>160&&blue<85){yellow++;xsum+=(i/3)%640;}if(red>160&&green>160&&blue>160)white++;}return{yellow,white,centroid:yellow?xsum/yellow:null};}
try{
 // Real local project/audio and injected provider protocol, intentionally not actual ASR.
 const seeded=spawnSync(process.execPath,[resolve("node_modules/vitest/vitest.mjs"),"run","src/v4/app/word-highlight.test.ts"],{env:{...process.env,AIVORA_TEST_WORD_HIGHLIGHT_FIXTURE_DIR:fixture,AIVORA_V4_FFMPEG:ffmpeg,AIVORA_V4_FFPROBE:ffprobe},encoding:"utf8",windowsHide:true,timeout:150000});assert.equal(seeded.status,0,`${seeded.stdout}\n${seeded.stderr}`);
 const app=await electron.launch({args:["--use-angle=swiftshader",resolve("out-v4/main/index.js")],env:{...process.env,AIVORA_V4_USER_DATA:profile,AIVORA_V4_FFMPEG:ffmpeg,AIVORA_V4_FFPROBE:ffprobe},timeout:60000});
 try{
  const page=await app.firstWindow();page.setDefaultTimeout(60000);
  await app.evaluate(({dialog},project)=>{dialog.showOpenDialog=async()=>({canceled:false,filePaths:[project]});},join(fixture,"project"));
  const status=text=>page.getByRole("status").filter({hasText:text}).waitFor({timeout:180000});
  const snapshot=async()=>{const r=await page.evaluate(()=>window.aivoraV4.request({kind:"snapshot"}));assert.equal(r.kind,"project");return r.snapshot;};
  await page.getByRole("button",{name:"打开工程"}).click();await status("打开工程完成");await page.getByRole("navigation",{name:"制作阶段"}).getByRole("button",{name:/剪辑/}).click();
  const original=await snapshot();
  await page.getByText(/^字幕 · /).click();const subtitle=page.locator(".subtitle-panel");await subtitle.getByRole("combobox",{name:"选择字幕条目"}).selectOption("line");
  const review=page.locator(".speech-review");const refresh=async()=>{if((await review.getAttribute("open"))===null)await review.getByText("语音识别证据 / 人工字幕卡点",{exact:true}).click();await review.getByRole("button",{name:"查看已保存语音证据"}).click();await review.getByRole("combobox",{name:"语音证据记录"}).selectOption({index:1});await review.getByTestId("speech-evidence").waitFor();};
  await refresh();const approve=review.getByRole("button",{name:"批准逐词高亮（保留原字幕）"});assert.equal(await approve.isDisabled(),true);await review.getByRole("combobox",{name:"确认语音台词角色"}).selectOption("actor");await approve.click();await status("批准逐词高亮完成");
  const approved=await snapshot();assert.equal(approved.revision,original.revision+1);assert.deepEqual(approved.production.subtitleDocuments[0].document.lines,original.production.subtitleDocuments[0].document.lines);assert.equal(approved.production.subtitleDocuments[0].document.wordHighlightApprovals.length,1);
  await page.getByRole("button",{name:"关闭工程"}).click();await status("工程已关闭");await page.getByRole("button",{name:"重新打开"}).click();await status("恢复工程完成");assert.deepEqual((await snapshot()).production.subtitleDocuments,approved.production.subtitleDocuments);await page.getByRole("navigation",{name:"制作阶段"}).getByRole("button",{name:/剪辑/}).click();
  const session=(await readdir(profile)).find(name=>name.startsWith("preview-session-"));assert.ok(session);const cache=join(profile,session);
  const locate=async(frame,label)=>{const old=new Set(await readdir(cache));const code=page.getByRole("textbox",{name:"主时间码（非丢帧）"});await code.fill(`00:00:00:${String(frame).padStart(2,"0")}`);await code.press("Enter");await page.waitForFunction(f=>{const im=document.querySelector('img[alt="实际解码预览帧"]');return im?.complete&&im.naturalWidth===640&&im.getAttribute("data-frame")===String(f);},frame);const added=(await readdir(cache)).filter(name=>name.endsWith(".png")&&!old.has(name));assert.equal(added.length,1);const path=join(cache,added[0]);await copyFile(path,join(evidence,`${label}.png`));return count(path);};
  const first=await locate(6,"word-one"),gap=await locate(13,"plain-gap"),second=await locate(20,"word-two");assert.ok(first.yellow>12&&second.yellow>12&&first.centroid<second.centroid);assert.equal(gap.yellow,0);assert.ok(gap.white>30);
  await page.screenshot({path:join(evidence,"actual-approved-ui.png")});
  await page.getByRole("spinbutton",{name:"源起点帧"}).fill("1");await page.getByRole("button",{name:"应用裁切"}).click();await status("应用裁切完成");const stale=await locate(6,"stale-plain");assert.equal(stale.yellow,0);assert.ok(stale.white>30);await status("逐词高亮回退普通字幕");
  await page.getByRole("button",{name:"撤销",exact:true}).click();await status("撤销完成");const restored=await locate(6,"undo-highlight");assert.ok(restored.yellow>12);assert.deepEqual((await snapshot()).production.subtitleDocuments[0].document.lines,original.production.subtitleDocuments[0].document.lines);
  await writeFile(join(evidence,"evidence.json"),JSON.stringify({injectedProtocol:true,actualPixelCounts:{first,gap,second,stale,restored},approvedRevision:approved.revision,originalManualTextUnchanged:true},null,2));console.log(JSON.stringify({ok:true,actualWordPixels:true,staleFallback:true,manualTextPreserved:true}));
 }finally{await app.close();}
}finally{await rm(root,{recursive:true,force:true});}
