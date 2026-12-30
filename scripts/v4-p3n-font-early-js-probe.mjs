// Isolated Linux diagnostic. Never edits source, installed applications or system/user font settings.
import assert from "node:assert/strict";
import {createHash,randomUUID} from "node:crypto";
import {createRequire} from "node:module";
import {spawnSync} from "node:child_process";
import {mkdtemp,mkdir,readFile,writeFile,copyFile,rename,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {basename,join,resolve} from "node:path";
import {createServer} from "vite";
import {_electron as electron} from "playwright-core";
assert.equal(process.platform,"linux");
const root=await mkdtemp(join(tmpdir(),"aivora-early-font-probe-"));
const output=resolve("artifacts/v4-font-early-probe");await mkdir(output,{recursive:true});
const sha=bytes=>createHash("sha256").update(bytes).digest("hex");
const xml=s=>s.replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;");
const tools={ffmpegPath:process.env.AIVORA_V4_FFMPEG||"ffmpeg",ffprobePath:process.env.AIVORA_V4_FFPROBE||"ffprobe"};
function cmd(bin,args,env=process.env,raw=false){
 const r=spawnSync(bin,args,{env,encoding:raw?null:"utf8",timeout:300000,maxBuffer:32*1024*1024});
 if(r.status!==0)throw Error(`${bin}: ${r.error??r.stderr?.toString()??r.status}`);return raw?r.stdout:r.stdout.trim();
}
const ff=(args,env=process.env,raw=false)=>cmd(tools.ffmpegPath,["-v","error","-nostdin","-threads","1","-filter_threads","1",...args],env,raw);
const checksum=async p=>sha(await readFile(p));
const sourceFont=resolve("resources/fonts/NotoSansCJK-Regular.ttc"),sourceLicense=resolve("resources/fonts/OFL-1.1-LICENSE.txt");
const phrase="中文字体验收",tick=240000;
async function configs(fontDir){
 const latin=join(root,"latin"),cache=join(root,"cache"),search=join(root,"search");await Promise.all([latin,cache,search].map(p=>mkdir(p)));
 const latinSource=cmd("fc-match",["-f","%{file}\\n","sans-serif:lang=en"]).split("\n")[0];
 assert.ok(latinSource.startsWith("/usr/share/fonts/"));
 await copyFile(latinSource,join(latin,basename(latinSource)));
 const base=join(search,"base.conf"),merged=join(root,"merged.conf");
 const config=body=>`<?xml version="1.0"?><!DOCTYPE fontconfig SYSTEM "urn:fontconfig:fonts.dtd"><fontconfig>${body}</fontconfig>`;
 await writeFile(base,config(`<dir>${xml(latin)}</dir><cachedir>${xml(cache)}</cachedir>`));
 // The user's explicit relative config must stay resolvable using their original FONTCONFIG_PATH.
 await writeFile(merged,config(`<include ignore_missing="no">base.conf</include><dir>${xml(fontDir)}</dir>`));
 const baseEnv={...process.env,FONTCONFIG_FILE:"base.conf",FONTCONFIG_PATH:search},mergedEnv={...baseEnv,FONTCONFIG_FILE:merged};
 const cjk=env=>cmd("fc-list",[":lang=zh-cn","family"],env);
 assert.equal(cjk(baseEnv),"");assert.match(cjk(mergedEnv),/Noto Sans CJK SC/);
 const latinMatch=env=>cmd("fc-match",["-f","%{file}","sans-serif:lang=en"],env);
 // An explicit Latin family must remain available, even if the new font also covers Latin.
 const latinFamily=cmd("fc-match",["-f","%{family}","sans-serif:lang=en"],baseEnv);
 const chosenLatin=env=>cmd("fc-match",["-f","%{file}",latinFamily],env);
 assert.ok(latinMatch(baseEnv).startsWith(latin));assert.equal(chosenLatin(baseEnv),chosenLatin(mergedEnv));
 return {base,merged,baseEnv,mergedEnv,baseSha256:await checksum(base),latinFamily,latinPath:chosenLatin(baseEnv),bundledChineseFonts:cjk(mergedEnv).split("\n")};
}
async function seed(){
 const server=await createServer({configFile:false,server:{middlewareMode:true,hmr:false,watch:null}});
 const loads=paths=>Promise.all(paths.map(p=>server.ssrLoadModule("/src/v4/"+p)));
 try{
  const [{createProject},{importMedia,exportMp4},{compileTimeline},{prepareProductionComposition}]=await loads(["core/index.ts","media/index.ts","timeline/index.ts","app/production-composition.ts"]);
  const directory=join(root,"project"),empty={version:1,width:640,height:360,frameRate:{num:24,den:1},audioMode:"tracks",tracks:[]};
  const repo=createProject(directory,{title:"中文界面字体验收",episodes:[{id:"episode",title:"第一集"}],scenes:[{id:"scene",episodeId:"episode",title:"室内"}],
    shots:[{id:"shot",sceneId:"scene",title:"对白"}],timeline:empty},compileTimeline);
  const edit=command=>repo.execute({operationId:randomUUID(),expectedRevision:repo.snapshot().revision,command});
  try{
   const path=join(root,"source.mp4");ff(["-f","lavfi","-i","color=c=blue:s=320x180:r=24","-frames:v","48","-an","-c:v","libx264","-pix_fmt","yuv420p",path]);
   const {id,kind,name,relativePath,sha256,byteLength,durationTick}=await importMedia(path,directory,tools);
   edit({type:"addAsset",asset:{id,kind,name,relativePath,sha256,byteLength,durationTick}});
   edit({type:"replaceTimeline",timeline:{...empty,tracks:[{id:"v",kind:"video",clips:[{id:"shot",shotId:"shot",assetId:id,
    sourceInTick:0,sourceOutTick:2*tick,timelineStartTick:0}]}]}});
   edit({type:"setEpisodeSubtitles",episodeId:"episode",document:{version:1,language:"zh-CN",lines:[{id:"line",beatId:"beat",shotId:"shot",originClipId:"shot",videoAssetId:id,
    sourceInTick:tick/2,sourceOutTick:tick*1.5,sourceText:phrase,variants:[{language:"zh-CN",text:phrase,revision:0,manual:true}]}]}});
   const s=repo.snapshot(),c=prepareProductionComposition(s,{validateAppliedVoice:true,subtitleFontPath:sourceFont});
   assert.equal(c.plan.totalFrames,48);assert.equal(c.subtitles.cues.length,1);assert.equal(c.subtitles.cues[0].text,phrase);
   if(process.argv.includes("--seed-only")){
    const out=join(root,"seed.mp4");await exportMp4(c.plan,assetId=>repo.resolveAssetPath(assetId),out,tools,undefined,c.options);
    console.log(JSON.stringify({mode:"seed-only-not-native",media:await mediaEvidence(out,"seed-only")}));
   }
   return directory;
  }finally{repo.close();}
 }finally{await server.close();}
}
async function mediaEvidence(path,name){
 const stream=JSON.parse(cmd(tools.ffprobePath,["-v","error","-count_frames","-select_streams","v:0","-show_entries","stream=nb_read_frames,r_frame_rate,width,height","-of","json",path])).streams[0];
 assert.equal(Number(stream.nb_read_frames),48);assert.equal(stream.r_frame_rate,"24/1");
 const pixels=n=>ff(["-i",path,"-vf",`select=eq(n\\,${n})`,"-frames:v","1","-pix_fmt","rgb24","-f","rawvideo","-"],process.env,true);
 const caption=pixels(24),before=pixels(3),after=pixels(44);
 const whites=bytes=>{let n=0;for(let i=0;i<bytes.length;i+=3)if(bytes[i]>160&&bytes[i+1]>160&&bytes[i+2]>160)n++;return n;};
 const counts=[whites(before),whites(caption),whites(after)];assert.ok(counts[1]>20&&counts[0]===0&&counts[2]===0,JSON.stringify(counts));
 ff(["-i",path,"-vf","select=eq(n\\,24)","-frames:v","1","-y",join(output,name+"-caption.png")]);
 return {stream,whitePixels:counts,captionRgbSha256:sha(caption),beforeRgbSha256:sha(before),afterRgbSha256:sha(after)};
}
async function native(executable,env,name,directory,exportCaption=true){
 const app=await electron.launch({executablePath:executable,args:["--use-angle=swiftshader"],env:{...env,AIVORA_V4_USER_DATA:join(root,"profile-"+name),
  AIVORA_V4_FFMPEG:tools.ffmpegPath,AIVORA_V4_FFPROBE:tools.ffprobePath},timeout:60000});
 let page;
 try{
  page=await app.firstWindow();page.setDefaultTimeout(60000);
  await page.locator(".welcome h1").waitFor();await page.evaluate(async()=>{await document.fonts.ready;await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));});
  const session=await page.context().newCDPSession(page);let fonts;
  try{await session.send("DOM.enable");await session.send("CSS.enable");const {root:{nodeId}}=await session.send("DOM.getDocument");
   const hit=await session.send("DOM.querySelector",{nodeId,selector:".welcome h1"});assert.ok(hit.nodeId>0);
   ({fonts}=await session.send("CSS.getPlatformFontsForNode",{nodeId:hit.nodeId}));
  }finally{await session.detach();}
  const text=await page.locator(".welcome h1").innerText();assert.equal(text,"从剧本到成片");
  const scGlyphs=fonts.filter(f=>f.postScriptName==="NotoSansCJKsc-Regular"&&!f.isCustomFont).reduce((n,f)=>n+f.glyphCount,0);
  await page.screenshot({path:join(output,name+".png")});
  const result={text,fonts,scGlyphs};console.log("[native]",name,JSON.stringify(result));
  if(exportCaption){
   const status=text=>page.getByRole("status").filter({hasText:text}).waitFor({timeout:180000});
   await app.evaluate(({dialog},filePaths)=>{dialog.showOpenDialog=async()=>({canceled:false,filePaths});},[directory]);
   await page.getByRole("button",{name:"打开工程",exact:true}).click();await status("打开工程完成");
   await page.getByRole("navigation",{name:"制作阶段"}).getByRole("button",{name:/剪辑/}).click();
   const path=join(root,name+".mp4");
   await app.evaluate(({dialog},filePath)=>{dialog.showSaveDialog=async()=>({canceled:false,filePath});},path);
   await page.getByRole("button",{name:"导出 MP4",exact:true}).click();await status(path);
   result.media=await mediaEvidence(path,name);console.log("[native] export",name,JSON.stringify(result.media));
  }
  return result;
 }catch(error){if(page&&!page.isClosed()){await page.screenshot({path:join(output,name+"-failed.png"),timeout:10000}).catch(()=>{});
   await writeFile(join(output,name+"-failed-dom.txt"),await page.locator("body").innerText().catch(()=>"(unavailable)"));}throw error;
 }finally{await app.close();}
}
try{
 const directory=await seed();
 if(!process.argv.includes("--seed-only")){
  const receipt=JSON.parse(cmd(process.execPath,["scripts/v4-package.mjs","--dir"]).split(/\r?\n/).at(-1));assert.equal(receipt.ok,true);
  const resources=join(receipt.output,"linux-unpacked","resources"),fontDir=join(resources,"fonts");
  const packagedFont=join(fontDir,basename(sourceFont)),packagedLicense=join(fontDir,basename(sourceLicense));
  const fontHash=await checksum(sourceFont),licenseHash=await checksum(sourceLicense);
  assert.equal(await checksum(packagedFont),fontHash);assert.equal(await checksum(packagedLicense),licenseHash);
  const config=await configs(fontDir),originalAsar=join(resources,"app.asar"),originalHash=await checksum(originalAsar);
  assert.equal(originalHash,receipt.payload.sha256);
  const baseline=await native(receipt.executable,config.baseEnv,"baseline",directory);assert.equal(baseline.scGlyphs,0);
  const positive=await native(receipt.executable,config.mergedEnv,"startup-before-process",directory,false);assert.equal(positive.scGlyphs,positive.text.length);
  const req=createRequire(import.meta.url),eb=createRequire(req.resolve("electron-builder")),abl=createRequire(eb.resolve("app-builder-lib")),asar=abl("@electron/asar");
  const extract=join(root,"asar-extract"),modified=join(resources,"diagnostic-modified.asar"),backup=join(resources,"diagnostic-original.asar"),probeReceipt=join(root,"early-receipt.json");
  asar.extractAll(originalAsar,extract);
  const main=join(extract,"out-v4/main/index.js"),src=await readFile(main,"utf8");assert.ok(src.startsWith('"use strict";'));
  const prefix=`{
   const beforeFile=process.env.FONTCONFIG_FILE,beforePath=process.env.FONTCONFIG_PATH;
   process.env.FONTCONFIG_FILE=process.env.P3N_EARLY_MERGED_CONFIG;
   require("node:fs").writeFileSync(process.env.P3N_EARLY_PROBE_RECEIPT,JSON.stringify({beforeFile,beforePath,afterFile:process.env.FONTCONFIG_FILE,afterPath:process.env.FONTCONFIG_PATH}));
  }`;
  // The only change is a diagnostic prefix after strict directive, before any original require or executable statement.
  await writeFile(main,src.replace('"use strict";','"use strict";\n'+prefix+'\n'));
  await asar.createPackage(extract,modified);
  let early,record,modifiedHash=await checksum(modified);
  await rename(originalAsar,backup);
  try{
   await rename(modified,originalAsar);
   early=await native(receipt.executable,{...config.baseEnv,P3N_EARLY_MERGED_CONFIG:config.merged,P3N_EARLY_PROBE_RECEIPT:probeReceipt},"earliest-main-js",directory);
   record=JSON.parse(await readFile(probeReceipt,"utf8"));
   assert.deepEqual(record,{beforeFile:"base.conf",beforePath:config.baseEnv.FONTCONFIG_PATH,afterFile:config.merged,afterPath:config.baseEnv.FONTCONFIG_PATH});
  }finally{await rename(backup,originalAsar);assert.equal(await checksum(originalAsar),originalHash);}
  assert.equal(await checksum(config.base),config.baseSha256);assert.equal(await checksum(packagedFont),fontHash);assert.equal(await checksum(packagedLicense),licenseHash);
  const mediaUnchanged=JSON.stringify(baseline.media)===JSON.stringify(early.media);assert.ok(mediaUnchanged,"subtitle rendering changed under proposed runtime config");
  const result={diagnosticCompleted:true,productionFix:false,baseline,positive,early,record,
    fontConfig:{baseHash:config.baseSha256,latinFamily:config.latinFamily,latinPath:config.latinPath,bundledChineseFonts:config.bundledChineseFonts},
    hashes:{originalAsar:originalHash,modifiedAsar:modifiedHash,restoredAsar:await checksum(originalAsar),font:fontHash,license:licenseHash},
    earlyMainSC:early.scGlyphs===early.text.length,ffmpegCaptionUnchanged:mediaUnchanged};
  await writeFile(join(output,"result.json"),JSON.stringify(result,null,2));console.log(JSON.stringify(result));
 }
}catch(error){await writeFile(join(output,"failure.json"),JSON.stringify({diagnosticCompleted:false,error:String(error.stack??error)},null,2));throw error;}
finally{await rm(root,{recursive:true,force:true});}
