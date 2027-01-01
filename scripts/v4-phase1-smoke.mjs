import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, readdir, copyFile, readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { _electron as electron } from "playwright-core";

const root = await mkdtemp(join(tmpdir(), "aivora-v4-phase1-"));
const evidence = resolve("artifacts/v4-smoke");
const profile = join(root, "isolated-v4");
const ffmpeg = process.env.AIVORA_V4_FFMPEG || "ffmpeg";
const ffprobe = process.env.AIVORA_V4_FFPROBE || "ffprobe";
const actionExcerpt = "她去门边找钥匙。";
const actionTail = "口袋是空的。她只好翻窗出去。";
const actionText = actionExcerpt + actionTail;
const script = `场次1：书店\n阿宁：你好。\n${actionText}\n场次2：街道\n阿宁：再见。\n她走了。`;
const reference = join(root, "reference.png");
const alternate = join(root, "alternate", "reference.png");
const footage = join(root, "real-video.mp4");
const guideWav=join(root,"local-guide.wav");
const exportPath = join(evidence, `phase1-footage-${Date.now()}.mp4`);
function run(executable, args) {
  const result = spawnSync(executable, args, { encoding: "utf8", windowsHide: true, timeout: 120000 });
  if (result.status !== 0) throw new Error(`${executable}: ${result.error ?? result.stderr ?? result.status}`);
  return result.stdout;
}
const probe = path => JSON.parse(run(ffprobe, ["-v","error","-count_frames","-show_streams","-show_format","-of","json",path]));
await mkdir(evidence, { recursive: true });
try {
  run(ffmpeg, ["-v","error","-f","lavfi","-i","color=blue:s=320x180","-frames:v","1","-threads","1",reference]);
  await mkdir(join(root,"alternate"));
  run(ffmpeg, ["-v","error","-f","lavfi","-i","color=red:s=320x180","-frames:v","1","-threads","1",alternate]);
  run(ffmpeg, ["-v","error","-f","lavfi","-i","testsrc2=s=320x180:r=30:d=1.2","-f","lavfi","-i","sine=frequency=620:sample_rate=48000:duration=1.2","-c:v","libx264","-threads","2","-pix_fmt","yuv420p","-c:a","aac","-shortest",footage]);
  // Local engineering diagnostic tone, not a claim of spoken dialogue.
  run(ffmpeg,["-v","error","-f","lavfi","-i","sine=frequency=870:sample_rate=48000:duration=0.1","-c:a","pcm_f32le",guideWav]);
  const app = await electron.launch({ args:[resolve("out-v4/main/index.js")], env:{...process.env,AIVORA_V4_USER_DATA:profile,AIVORA_V4_FFMPEG:ffmpeg,AIVORA_V4_FFPROBE:ffprobe}, timeout:60000 });
  try {
    // Only native choosers are substituted. All project editing uses actual clicks and renderer IPC.
    const choose = paths => app.evaluate(({dialog},paths) => {dialog.showOpenDialog=async()=>({canceled:false,filePaths:paths});},paths);
    await app.evaluate(({dialog},path) => {dialog.showSaveDialog=async()=>({canceled:false,filePath:path});},exportPath);
    const page = await app.firstWindow();
    page.setDefaultTimeout(60000);
    const stage = name => page.getByRole("navigation",{name:"制作阶段"}).getByRole("button",{name:new RegExp(name)}).click();
    const status = text => page.getByRole("status").filter({hasText:text}).waitFor();
    await page.getByRole("textbox",{name:"新工程剧名"}).fill("Phase1 从故事到本地预演");
    await page.getByRole("button",{name:"创建空工程"}).click();
    const projectSnapshot=async()=>(await page.evaluate(()=>window.aivoraV4.request({kind:"snapshot"}))).snapshot;
    await status("创建工程完成");
    assert.equal(await page.evaluate(async()=>{try{await window.aivoraV4.request({kind:"operatorSeed",seed:{}});return false;}catch{return true;}}),true,
      "normal renderer cannot supply a private independent-operator grant");
    await stage("角色场景");
    for(const name of ["误加空场","保留空场"]){
      await page.getByRole("textbox",{name:"新场次名称"}).fill(name);await page.getByRole("button",{name:"添加场次",exact:true}).click();await status("添加场次完成");
    }
    await stage("剧本");await page.getByRole("textbox",{name:"剧名",exact:true}).fill("Phase1 保留剧名");
    await page.getByRole("button",{name:"保存剧名",exact:true}).click();await status("保存剧名完成");
    const beforeScene=await projectSnapshot();assert.deepEqual(beforeScene.scenes.map(s=>s.title),["误加空场","保留空场"]);
    await stage("分镜");const addShotScene=page.getByRole("combobox",{name:"新增镜头所在场次"});await addShotScene.selectOption(beforeScene.scenes[1].id);await addShotScene.selectOption(beforeScene.scenes[0].id);
    await stage("角色场景");
    page.once("dialog",d=>d.dismiss());await page.getByRole("button",{name:"删除空场次 误加空场",exact:true}).click();
    assert.deepEqual(await projectSnapshot(),beforeScene,"cancel must not make an edit");
    page.once("dialog",d=>d.accept());await page.getByRole("button",{name:"删除空场次 误加空场",exact:true}).click();await status("删除空场次完成");
    const removedScene=await projectSnapshot();assert.equal(removedScene.revision,beforeScene.revision+1);assert.deepEqual(removedScene.scenes,[beforeScene.scenes[1]]);assert.deepEqual(removedScene.project,beforeScene.project);
    await stage("分镜");assert.equal(await addShotScene.inputValue(),beforeScene.scenes[1].id);
    await page.getByRole("textbox",{name:"新镜头名称"}).fill("删除后仍能添加");await page.getByRole("button",{name:"添加镜头",exact:true}).click();await status("添加镜头完成");
    assert.equal((await projectSnapshot()).shots[0].sceneId,beforeScene.scenes[1].id);
    await page.getByRole("button",{name:"撤销",exact:true}).click();await status("撤销完成");const removedAfterShotUndo=await projectSnapshot();assert.deepEqual(removedAfterShotUndo.scenes,removedScene.scenes);assert.deepEqual(removedAfterShotUndo.shots,[]);
    await page.getByRole("button",{name:"关闭工程"}).click();await page.getByRole("heading",{name:"从剧本到成片"}).waitFor();
    await page.getByRole("button",{name:"重新打开"}).click();await status("恢复工程完成");assert.deepEqual(await projectSnapshot(),removedAfterShotUndo);
    await page.getByRole("button",{name:"撤销",exact:true}).click();await status("撤销完成");
    const restoredScene=await projectSnapshot();assert.deepEqual(restoredScene.scenes,beforeScene.scenes);assert.deepEqual(restoredScene.project,beforeScene.project);
    await page.getByRole("button",{name:"重做",exact:true}).click();await status("重做完成");assert.deepEqual((await projectSnapshot()).scenes,removedScene.scenes);
    await stage("角色场景");page.once("dialog",d=>d.accept());await page.getByRole("button",{name:"删除空场次 保留空场",exact:true}).click();await status("删除空场次完成");
    assert.deepEqual((await projectSnapshot()).scenes,[]);
    await stage("剧本");await page.getByRole("textbox",{name:"剧名",exact:true}).fill("Phase1 从故事到本地预演");
    await page.getByRole("button",{name:"保存剧名",exact:true}).click();await status("保存剧名完成");
    await page.getByRole("textbox",{name:"剧本原文"}).fill(script);
    await page.getByRole("button",{name:"保存剧本",exact:true}).click();
    await status("保存剧本完成");
    assert.equal(await page.locator(".beat-row").count(),6);
    // An accidental empty draft row cannot strand unrelated draft editing.
    const draftScope=await projectSnapshot(),firstTitle=page.getByRole("textbox",{name:"场次 1 名称",exact:true});
    await firstTitle.fill("书店 人工草稿");await page.getByRole("button",{name:"添加节拍场次",exact:true}).click();
    assert.equal(await page.locator(".outline-scenes input").count(),3);
    assert.equal(await page.getByRole("button",{name:"移除草稿空场次 书店 人工草稿",exact:true}).count(),0);
    const emptyDraft=(await page.getByRole("textbox",{name:"场次 3 名称",exact:true}).inputValue());
    await page.getByRole("button",{name:"移除草稿空场次 "+emptyDraft,exact:true}).click();
    assert.equal(await page.locator(".outline-scenes input").count(),2);assert.equal(await firstTitle.inputValue(),"书店 人工草稿");assert.equal(await page.locator(".beat-row").count(),6);
    assert.deepEqual(await projectSnapshot(),draftScope);await firstTitle.fill("书店");
    // Packaged Worker has no trustworthy remote authority: actual local story
    // request review is available, but no generation control or mutation.
    const beforeStory=(await page.evaluate(()=>window.aivoraV4.request({kind:"snapshot"}))).snapshot;
    const story=page.locator(".story-review").filter({has:page.getByText("长篇原文分块与模型请求审查",{exact:true})});
    await story.locator("summary").click();
    await story.getByRole("button",{name:"审查完整原文分块",exact:true}).click();
    await story.getByRole("button",{name:"确认这些原文分块",exact:true}).click();
    await story.getByRole("button",{name:"编译本地纲要请求",exact:true}).click();
    const preview=story.getByTestId("compiled-story-request");await preview.waitFor();
    assert.ok((await preview.textContent()).includes("不可派发"));
    assert.equal(await story.getByRole("button",{name:"核对本次授权并生成分块候选",exact:true}).count(),0);
    assert.deepEqual((await page.evaluate(()=>window.aivoraV4.request({kind:"snapshot"}))).snapshot,beforeStory);
    await story.locator("summary").first().click();
    const addEntity = async (kind,name) => {
      await page.getByRole("combobox",{name:"实体种类"}).selectOption(kind);
      await page.getByRole("textbox",{name:"实体名称"}).fill(name);
      await page.getByRole("button",{name:"添加实体",exact:true}).click();
    };
    await addEntity("location","书店");
    await addEntity("location","街道");
    await addEntity("prop","钥匙");
    await page.getByRole("combobox",{name:"场次 1 场景实体"}).selectOption({label:"书店"});
    await page.getByRole("combobox",{name:"场次 2 场景实体"}).selectOption({label:"街道"});
    await page.locator(".beat-row").nth(2).getByRole("checkbox",{name:"钥匙"}).check();
    await page.locator(".beat-row").nth(2).getByRole("checkbox",{name:"阿宁"}).check();
    // Real author edit within the original line's wider quote. The literal
    // review is advice only: the existing confirmation still writes the draft.
    const actionField=page.getByRole("textbox",{name:"节拍 3 内容",exact:true});
    const confirmOutline=page.getByRole("button",{name:"确认故事节拍",exact:true});
    const actionReview=page.getByTestId("action-text-review");
    const confirmedHint=page.getByText("已确认本稿的节拍。原文引用范围不代表因果完整或已经拍出；可以修改节拍并重新确认。",{exact:true});
    const omittedStart=script.indexOf(actionText)+actionExcerpt.length,omittedEnd=omittedStart+actionTail.length;
    const omittedRange=`[${omittedStart}, ${omittedEnd})`;
    assert.equal(await actionField.inputValue(),actionText);
    assert.equal(await actionReview.count(),0);
    await actionField.fill(actionExcerpt);
    await actionReview.waitFor();
    const literalReview=await actionReview.textContent();
    assert.ok(literalReview.includes(omittedRange)&&literalReview.includes(actionTail)&&literalReview.includes("不能据此认定漏拍"));
    // Scope the quotation to its original source range. The same beat also
    // contains editable continuity notes in separate paragraphs.
    const sourceRange = `节拍 03 · 原文 [${script.indexOf(actionText)}, ${omittedEnd})`;
    const sourceBlock = page.locator(".beat-row").nth(2).locator(":scope > div").filter({
      has:page.getByText(sourceRange,{exact:true}),
    });
    assert.equal(await sourceBlock.count(),1,"原文范围必须唯一定位到第 3 拍的引文");
    const quotation = sourceBlock.locator(":scope > p");
    assert.equal(await quotation.textContent(),actionText,"原文引文不应被草稿缩写改变");
    assert.equal(await confirmOutline.isEnabled(),true);
    await confirmOutline.click();
    await status("确认故事节拍完成");
    await confirmedHint.waitFor();
    assert.equal(await actionField.inputValue(),actionExcerpt);
    assert.ok((await actionReview.textContent()).includes(omittedRange));
    assert.equal(await confirmOutline.isEnabled(),false);
    await actionReview.scrollIntoViewIfNeeded();
    await page.screenshot({path:join(evidence,"v4-phase1-action-review.png")});
    await actionField.fill("她找钥匙未果，从窗出去。");
    await actionReview.filter({hasText:"改写或无法唯一定位原文"}).waitFor();
    assert.ok(!(await actionReview.textContent()).includes("未逐字摘入"),"意译不可被误判为已证实的字面缺失");
    assert.equal(await confirmOutline.isEnabled(),true);
    await actionField.fill(actionText);
    await actionReview.waitFor({state:"detached"});
    assert.equal(await confirmOutline.isEnabled(),true);
    await confirmOutline.click();
    await status("确认故事节拍完成");
    await confirmedHint.waitFor();
    assert.equal(await actionField.inputValue(),actionText);
    assert.equal(await actionReview.count(),0);
    assert.equal(await page.getByRole("textbox",{name:"剧本原文"}).inputValue(),script);
    await page.screenshot({path:join(evidence,"v4-phase1-outline.png")});
    await stage("角色场景");
    assert.equal(await page.getByRole("button",{name:"删除空场次 书店",exact:true}).count(),0,"confirmed outline scene is protected even before adoption");
    assert.ok((await page.locator(".list-item").filter({hasText:"书店"}).textContent()).includes("确认的提纲"));
    await choose([reference]);
    await page.getByRole("button",{name:"导入参考图片"}).click();
    await status("导入参考图片完成");
    const actor = page.locator(".entity-card").filter({has:page.getByText("阿宁",{exact:true})});
    await actor.getByRole("combobox",{name:"阿宁 参考素材"}).selectOption({label:"reference.png"});
    await actor.getByRole("button",{name:"添加参考候选"}).click();
    await status("添加参考候选完成");
    assert.equal(await actor.getByRole("button",{name:"已采用参考"}).count(),0);
    await actor.getByRole("button",{name:"查看图片"}).click();
    await page.waitForFunction(()=>{const img=document.querySelector('img[alt="阿宁 参考图片"]');return img?.complete&&img.naturalWidth===320;});
    await actor.getByRole("button",{name:"采用参考",exact:true}).click();
    await status("采用参考完成");
    await actor.getByRole("button",{name:"已采用参考"}).waitFor();
    await actor.getByRole("button",{name:"查看图片"}).click();
    await page.waitForFunction(()=>{const img=document.querySelector('img[alt="阿宁 参考图片"]');return img?.complete&&img.naturalWidth===320;});
    await page.screenshot({path:join(evidence,"v4-phase1-references.png")});
    // Additional manual purposes and separate versions use the same software
    // entry, actual imported images and explicit independent adoption slots.
    const thumbLabel=async path=>`reference.png (${createHash("sha256").update(await readFile(path)).digest("hex").slice(0,12)})`;
    const blueLabel=await thumbLabel(reference),redLabel=await thumbLabel(alternate);
    assert.notEqual(blueLabel,redLabel);
    await choose([alternate]);await page.getByRole("button",{name:"导入参考图片"}).click();await status("导入参考图片完成");
    const roleSelect=actor.getByRole("combobox",{name:"阿宁 参考用途"}),assetSelect=actor.getByRole("combobox",{name:"阿宁 参考素材"});
    assert.equal(await roleSelect.inputValue(),"primary");
    const candidate=(purpose,label)=>actor.locator(".candidate-row").filter({hasText:`${purpose} · ${label}`});
    async function adoptPurpose(role,purpose,label){
      await roleSelect.selectOption(role);await assetSelect.selectOption({label});
      await actor.getByRole("button",{name:"添加参考候选"}).click();await status("添加参考候选完成");
      await candidate(purpose,label).getByRole("button",{name:"采用参考",exact:true}).click();await status("采用参考完成");
      await candidate(purpose,label).getByRole("button",{name:"已采用参考"}).waitFor();
    }
    await adoptPurpose("face","正脸",redLabel);await adoptPurpose("full-body","全身",blueLabel);
    assert.equal(await actor.getByRole("button",{name:"已采用参考"}).count(),3);
    await actor.getByText("母资产 / 版本",{exact:true}).click();
    await actor.getByRole("textbox",{name:"阿宁 新版本名称"}).fill("雨夜");await actor.getByRole("button",{name:"新增资产版本"}).click();await status("新增资产版本完成");
    const variantSelect=actor.getByRole("combobox",{name:"阿宁 参考版本"});await variantSelect.selectOption({label:"版本 雨夜"});
    assert.equal(await actor.getByRole("button",{name:"已采用参考"}).count(),0);
    await adoptPurpose("face","正脸",blueLabel);await adoptPurpose("side-view","侧面",redLabel);
    await page.getByRole("button",{name:"撤销",exact:true}).click();await status("撤销完成");
    await candidate("侧面",redLabel).getByRole("button",{name:"采用参考",exact:true}).waitFor();
    await page.getByRole("button",{name:"重做",exact:true}).click();await status("重做完成");
    await candidate("侧面",redLabel).getByRole("button",{name:"已采用参考"}).waitFor();
    await variantSelect.selectOption("");assert.equal(await actor.getByRole("button",{name:"已采用参考"}).count(),3);
    await candidate("主要参考",blueLabel).getByRole("button",{name:"已采用参考"}).waitFor();
    await candidate("正脸",redLabel).getByRole("button",{name:"已采用参考"}).waitFor();
    await page.getByText("已采用参考 · 真实像素检查",{exact:true}).click();
    await page.getByRole("button",{name:"检查当前已采用参考"}).click();
    const qc=page.getByTestId("reference-qc-results");await qc.getByText("5 个已采用参考 · 身份一致性未评估",{exact:true}).waitFor();
    await qc.getByText(`阿宁 · 母资产 · 正脸 · ${redLabel} · 像素检查有效`,{exact:true}).waitFor();
    await qc.getByText(`阿宁 · 版本 雨夜 · 正脸 · ${blueLabel} · 像素检查有效`,{exact:true}).waitFor();
    assert.equal(await qc.locator("article").count(),5);
    await qc.scrollIntoViewIfNeeded();await page.screenshot({path:join(evidence,"v4-phase1-reference-purpose.png")});
    await stage("分镜");
    await page.locator(".planning-panel").getByText("根据已确认节拍估算时长并按节拍顺序编排。引用范围或节拍齐全不证明原文因果完整，也不代表 AI 导演或真实动作、对白表现。",{exact:true}).waitFor();
    const beforeDirector=(await page.evaluate(()=>window.aivoraV4.request({kind:"snapshot"}))).snapshot;
    const directorRequest=page.locator(".story-review").filter({has:page.getByText("导演模型结构化请求",{exact:true})});
    await directorRequest.locator("summary").first().click();
    await directorRequest.getByRole("button",{name:"编译当前导演请求",exact:true}).click();
    const directorPreview=directorRequest.getByTestId("compiled-story-request");await directorPreview.waitFor();
    assert.ok((await directorPreview.textContent()).includes("不可派发"));
    assert.equal(await directorRequest.getByRole("button",{name:"核对本次授权并生成导演候选",exact:true}).count(),0);
    assert.deepEqual((await page.evaluate(()=>window.aivoraV4.request({kind:"snapshot"}))).snapshot,beforeDirector);
    await directorRequest.locator("summary").first().click();
    await page.getByRole("button",{name:"生成本地导演计划"}).click();
    await status("生成本地导演计划完成");
    assert.equal(await page.getByRole("button",{name:"生成故事卷预演"}).count(),0,"不得预演未采用的计划");
    await page.getByRole("button",{name:"采用导演计划",exact:true}).click();
    await status("采用导演计划完成");
    const frames = Number(await page.getByTestId("planned-time").getAttribute("data-frames"));
    // P3P's real Linux and Windows smoke both rendered 302 planned frames.
    // This fixture still has the same six beats, two lines and action timing.
    assert.equal(frames,302,"文字定位回归不应改变既有故事卷时长");
    await page.getByRole("button",{name:"生成故事卷预演"}).click();
    await page.getByRole("status").filter({hasText:"故事卷预演完成"}).waitFor({timeout:120000});
    await page.waitForFunction(()=>{const video=document.querySelector('video[aria-label="本地故事卷预演"]');return video?.readyState>=2&&video.videoWidth>0;});
    await page.getByText("故事卷粗预演 · 非正式成片",{exact:true}).waitFor();
    const session = (await readdir(profile)).find(name=>name.startsWith("preview-session-"));
    assert.ok(session);
    const cache = join(profile,session);
    const mp4 = (await readdir(cache)).find(name=>name.endsWith(".mp4"));
    assert.ok(mp4);
    const animaticPath=join(evidence,`phase1-animatic-${Date.now()}.mp4`);
    await copyFile(join(cache,mp4),animaticPath);
    const rendered = probe(animaticPath);
    assert.equal(Number(rendered.streams.find(stream=>stream.codec_type==="video").nb_read_frames),frames);
    assert.ok(rendered.streams.some(stream=>stream.codec_type==="audio"),"静音预演仍有实际音轨容器");
    await page.screenshot({path:join(evidence,"v4-phase1-animatic.png")});
    await page.getByText("本地临时对白（仅故事卷指引）",{exact:true}).click();
    await choose([guideWav]);await page.getByRole("button",{name:"导入临时对白 WAV"}).click();await status("导入临时对白音频完成");
    const guideSelect=page.getByRole("combobox",{name:/临时对白 .* 素材/}).first();
    if(!await guideSelect.isVisible())await page.getByText("本地临时对白（仅故事卷指引）",{exact:true}).click();
    const guideOption=guideSelect.getByRole("option",{name:/local-guide.wav/});
    await guideSelect.selectOption(await guideOption.getAttribute("value"));
    const previousFiles=new Set(await readdir(cache));
    await page.getByRole("button",{name:"生成含临时对白预演"}).click();
    await page.getByRole("status").filter({hasText:"本地临时对白，非成片"}).waitFor({timeout:120000});
    await page.waitForFunction(()=>{const video=document.querySelector('video[aria-label="本地故事卷预演"]');return video?.readyState>=2&&video.videoWidth>0;});
    await page.getByText("本地临时录音 / 非正式",{exact:true}).waitFor();
    const guidedFile=(await readdir(cache)).find(name=>name.endsWith(".mp4")&&!previousFiles.has(name));assert.ok(guidedFile);
    const guidedPath=join(evidence,`phase1-guide-${Date.now()}.mp4`);await copyFile(join(cache,guidedFile),guidedPath);
    assert.equal(Number(probe(guidedPath).streams.find(stream=>stream.codec_type==="video").nb_read_frames),frames);
    const decoded=spawnSync(ffmpeg,["-v","error","-i",guidedPath,"-map","0:a","-c:a","pcm_f32le","-f","f32le","pipe:1"],{windowsHide:true,maxBuffer:32*1024*1024,timeout:120000});
    assert.equal(decoded.status,0);let peak=0,silentCount=0;for(let i=0;i<decoded.stdout.length;i+=4){const v=Math.abs(decoded.stdout.readFloatLE(i));peak=Math.max(peak,v);if(v<.001)silentCount++;}
    assert.ok(peak>.03&&silentCount>decoded.stdout.length/8,"实际录音标记与其余静音都需解码证明");
    await page.screenshot({path:join(evidence,"v4-phase1-guide-preview.png")});

    await page.getByRole("button",{name:"进入剪辑"}).click();
    assert.equal(await page.getByTestId("timeline-clips").getByRole("button").count(),0,"粗预演不得自动进入实际剪辑轨");
    assert.equal(await page.getByTestId("audio-track").count(),0,"临时对白不得写入正式声音轨");
    assert.equal(await page.getByRole("button",{name:"导出 MP4"}).isEnabled(),false);
    await stage("角色场景");
    await choose([footage]);
    await page.getByRole("button",{name:"导入视频",exact:true}).click();
    await status("导入视频完成");
    await stage("分镜");
    await page.getByRole("combobox",{name:/采用视频/}).first().selectOption({label:"real-video.mp4"});
    await status("采用镜头完成");
    await stage("剪辑");
    assert.equal(await page.getByTestId("timeline-clips").getByRole("button").count(),1);
    await page.getByRole("alert").filter({hasText:"不代表完整成片"}).waitFor();
    await page.getByRole("button",{name:"导出 MP4"}).click();
    await page.getByRole("status").filter({hasText:"MP4 已导出"}).waitFor({timeout:120000});
    const exported=probe(exportPath);
    assert.equal(Number(exported.streams.find(stream=>stream.codec_type==="video").nb_read_frames),36);
    assert.ok(exported.streams.some(stream=>stream.codec_type==="audio"));
    // Modify author source after adoption. It cannot authorize old director plan,
    // yet neither historical adopted source nor actual timeline/audio disappears.
    await stage("剧本");
    await page.getByRole("textbox",{name:"剧本原文"}).fill(script+"\n她回头。");
    await page.getByRole("button",{name:"保存剧本",exact:true}).click();
    await status("保存剧本完成");
    await stage("分镜");
    assert.equal(await page.getByRole("button",{name:"生成本地导演计划"}).isEnabled(),false);
    assert.equal(await page.getByRole("button",{name:"生成故事卷预演"}).count(),0);
    assert.equal(await page.getByRole("button",{name:"采用导演计划",exact:true}).count(),0);
    await stage("剪辑");
    assert.equal(await page.getByTestId("timeline-clips").getByRole("button").count(),1);
    await page.getByRole("button",{name:"关闭工程"}).click();
    await page.getByRole("heading",{name:"从剧本到成片"}).waitFor();
    await page.getByRole("button",{name:"重新打开"}).click();
    await status("恢复工程完成");
    const restoredStage=page.getByRole("navigation",{name:"制作阶段"}).getByRole("button",{name:/剪辑/});
    assert.equal(await restoredStage.getAttribute("aria-current"),"step");
    await stage("剧本");
    assert.equal(await page.getByRole("textbox",{name:"剧本原文"}).inputValue(),script+"\n她回头。");
    await stage("剪辑");
    assert.equal(await page.getByTestId("timeline-clips").getByRole("button").count(),1);
    await page.getByRole("button",{name:"撤销",exact:true}).click();
    await status("撤销完成");
    await stage("分镜");
    await page.getByRole("button",{name:"当前计划已采用"}).waitFor();
    assert.equal(await page.locator('video[aria-label="本地故事卷预演"]').count(),0);
    await stage("剪辑");
    await page.getByRole("button",{name:"定位预览帧"}).click();
    await page.waitForFunction(()=>{const img=document.querySelector('img[alt="实际解码预览帧"]');return img?.complete&&img.naturalWidth>0;});
    await page.screenshot({path:join(evidence,"v4-phase1-actual-edit.png")});
    console.log(JSON.stringify({ok:true,animaticPath,guidedPath,plannedFrames:frames,exportPath,actualVideoFrames:36,
      referencePurposes:{mother:3,variant:2,pixelChecked:5,sameNameDistinctBytes:true,undoRedo:true},
      actionTextReview:{omittedStart,omittedEnd,excerpt:actionTail,confirmedWithoutGate:true,paraphraseUncertain:true,restored:true,directorCreativeCompletionClaim:false}}));
  } catch(error) {
    const failedWindow=app.windows()[0];
    if(failedWindow)await failedWindow.screenshot({path:join(evidence,"v4-phase1-failure.png"),timeout:5000}).catch(()=>undefined);
    throw error;
  } finally { await app.close(); }
} finally { await rm(root,{recursive:true,force:true}); }
