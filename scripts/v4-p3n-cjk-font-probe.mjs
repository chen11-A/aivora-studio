// Read-only packaged-font diagnosis, Linux only. No production UI, resources, system fonts or renderer policy changed.
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {spawnSync} from "node:child_process";
import {mkdtemp,mkdir,readFile,writeFile,copyFile,stat,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {basename,dirname,join,resolve} from "node:path";
import {_electron as electron} from "playwright-core";
assert.equal(process.platform,"linux");
const root=await mkdtemp(join(tmpdir(),"aivora-p3n-font-probe-"));
const output=resolve("artifacts/v4-font-probe");await mkdir(output,{recursive:true});
const original=resolve("resources/fonts/NotoSansCJK-Regular.ttc"),license=resolve("resources/fonts/OFL-1.1-LICENSE.txt");
const phrase="中文界面原地重拍字幕配音";
const sha=bytes=>createHash("sha256").update(bytes).digest("hex");
function cmd(bin,args,env=process.env){
 const r=spawnSync(bin,args,{env,encoding:"utf8",timeout:300000,maxBuffer:8*1024*1024});
 if(r.status!==0)throw Error(`${bin}: ${r.error??r.stderr??r.status}`);return r.stdout.trim();
}
const metadata=async path=>({path:basename(path),size:(await stat(path)).size,sha256:sha(await readFile(path))});
const xml=s=>s.replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;");
async function configs(fontDir){
 const latin=join(root,"latin"),cache=join(root,"font-cache");await mkdir(latin);await mkdir(cache);
 const latinSource=cmd("fc-match",["-f","%{file}\n","sans-serif:lang=en"]).split("\n")[0];
 assert.ok(latinSource.startsWith("/usr/share/fonts/"),"need ordinary system Latin-font file");
 await copyFile(latinSource,join(latin,basename(latinSource)));
 const path=async(name,dirs)=>{const f=join(root,name+".conf");await writeFile(f,`<?xml version="1.0"?>
<!DOCTYPE fontconfig SYSTEM "urn:fontconfig:fonts.dtd">
<fontconfig>${dirs.map(d=>`<dir>${xml(d)}</dir>`).join("")}<cachedir>${xml(cache)}</cachedir></fontconfig>`);return f;};
 const minimal=await path("latin-only",[latin]),bundled=await path("latin-plus-package",[latin,fontDir]);
 const env=p=>({...process.env,FONTCONFIG_FILE:p});
 const noChinese=cmd("fc-list",[":lang=zh-cn","family"],env(minimal));
 const withChinese=cmd("fc-list",[":lang=zh-cn","family"],env(bundled));
 assert.equal(noChinese,"","isolated baseline unexpectedly contains a Chinese-capable system font");
 assert.match(withChinese,/Noto Sans CJK SC/);
 return {minimal,bundled,latin:basename(latinSource),noChinese,withChinese:withChinese.split("\n")};
}
async function fontEvidence(page,selector){
 await page.locator(selector).waitFor();
 await page.evaluate(async()=>{await document.fonts.ready;await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));});
 const session=await page.context().newCDPSession(page);
 try{
  await session.send("DOM.enable");await session.send("CSS.enable");
  const {root:{nodeId}}=await session.send("DOM.getDocument");
  const hit=await session.send("DOM.querySelector",{nodeId,selector});
  assert.ok(hit.nodeId>0,selector+" missing");
  const {fonts}=await session.send("CSS.getPlatformFontsForNode",{nodeId:hit.nodeId});
  return {text:await page.locator(selector).innerText(),fonts};
 }finally{await session.detach();}
}
function scGlyphs(evidence,custom){
 return evidence.fonts.filter(font=>font.postScriptName==="NotoSansCJKsc-Regular"&&font.isCustomFont===custom).reduce((sum,font)=>sum+font.glyphCount,0);
}
async function packagedEvidence(executable,config,name){
 const app=await electron.launch({executablePath:executable,args:["--use-angle=swiftshader"],
  env:{...process.env,FONTCONFIG_FILE:config,AIVORA_V4_USER_DATA:join(root,"profile-"+name)},timeout:60000});
 try{
  const page=await app.firstWindow();page.setDefaultTimeout(60000);
  const actual=await fontEvidence(page,".welcome h1");
  assert.equal(actual.text,"从剧本到成片");
  await page.screenshot({path:join(output,name+".png")});
  return {...actual,scGlyphs:scGlyphs(actual,false)};
 }finally{await app.close();}
}
// Separate synthetic page, same Electron binary version. The handler only serves exactly one
// known font from the test launcher, never accepts a file path or a URL from renderer content.
const probeMain=join(root,"font-probe.cjs"),probeHtml=join(root,"font-probe.html");
await writeFile(probeMain,`
const {app,BrowserWindow,protocol}=require("electron");
const fs=require("node:fs/promises");
const allowed=process.env.P3N_PROBE_FONT;
protocol.registerSchemesAsPrivileged([{scheme:"aivora-font-probe",privileges:{standard:true,secure:true,corsEnabled:true,supportFetchAPI:true}}]);
app.setPath("userData",process.env.P3N_PROBE_PROFILE);
app.whenReady().then(async()=>{
 protocol.handle("aivora-font-probe",async request=>{
  const u=new URL(request.url);
  if(request.method!=="GET"||u.hostname!=="local"||u.pathname!=="/cjk"||u.search||u.port||u.username||u.password||
      (u.hash&&u.hash!=="#NotoSansCJKsc-Regular"))return new Response("Not found",{status:404});
  const bytes=await fs.readFile(allowed);
  return new Response(bytes,{headers:{"Content-Type":process.env.P3N_PROBE_MIME,"Access-Control-Allow-Origin":"*","Cache-Control":"no-store"}});
 });
 const win=new BrowserWindow({width:1120,height:700,webPreferences:{contextIsolation:true,sandbox:true,nodeIntegration:false}});
 await win.loadFile(process.env.P3N_PROBE_HTML);
});
app.on("window-all-closed",()=>app.quit());
`);
async function webTest(font,config,variant){
 const definitions=variant==="ttc"?[
  {id:"fragment-format",family:"ProbeSCFormat",src:'url("aivora-font-probe://local/cjk#NotoSansCJKsc-Regular") format("collection")'},
  {id:"fragment-nohint",family:"ProbeSCNoHint",src:'url("aivora-font-probe://local/cjk#NotoSansCJKsc-Regular")'},
  {id:"plain-ttc",family:"ProbePlain",src:'url("aivora-font-probe://local/cjk")'}
 ]:[{id:"standalone-sc",family:"ProbeStandalone",src:'url("aivora-font-probe://local/cjk") format("opentype")'}];
 const fontFaces=definitions.map(d=>`@font-face{font-family:"${d.family}";src:${d.src};font-weight:400;font-style:normal;font-display:swap;}`).join("\n");
 const rows=definitions.map(d=>`<section><label>${d.id}</label><div class="sample" id="${d.id}" style="font-family:'${d.family}',sans-serif">${phrase}</div></section>`).join("");
 await writeFile(probeHtml,`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; font-src aivora-font-probe:"><style>${fontFaces}
 body{background:#161d28;color:#fff;font-family:sans-serif;margin:30px}section{border-bottom:1px solid #425065;padding:20px}label{display:block;color:#adbecf;font-size:15px}.sample{font-size:34px;line-height:1.6}</style></head>
 <body><h1>Native local font probe: ${variant}</h1><section><label>system baseline</label><div class="sample" id="system">${phrase}</div></section>${rows}</body></html>`);
 const app=await electron.launch({args:["--use-angle=swiftshader",probeMain],
  env:{...process.env,FONTCONFIG_FILE:config,P3N_PROBE_FONT:font,P3N_PROBE_MIME:variant==="ttc"?"font/collection":"font/otf",
       P3N_PROBE_HTML:probeHtml,P3N_PROBE_PROFILE:join(root,"profile-probe-"+variant)},timeout:60000});
 try{
  const page=await app.firstWindow();page.setDefaultTimeout(60000);const errors=[];
  page.on("console",msg=>{if(msg.type()==="warning"||msg.type()==="error")errors.push(msg.text());});
  const loads=await page.evaluate(async(defs)=>{
   const results={};for(const d of defs){try{const fonts=await document.fonts.load('34px "'+d.family+'"',document.getElementById(d.id).innerText);
     results[d.id]={count:fonts.length,status:fonts.map(f=>f.status)};}catch(error){results[d.id]={error:String(error)};}}
   await document.fonts.ready;return results;
  },definitions);
  const result={system:await fontEvidence(page,"#system")};
  for(const d of definitions){const used=await fontEvidence(page,"#"+d.id);result[d.id]={...used,load:loads[d.id],scCustomGlyphs:scGlyphs(used,true)};}
  await page.screenshot({path:join(output,"probe-"+variant+".png")});
  return {result,errors};
 }finally{await app.close();}
}
try{
 // The existing package builder copies the exact original TTC/license once to resources/fonts.
 const receiptText=cmd(process.execPath,["scripts/v4-package.mjs","--dir"]);
 const receipt=JSON.parse(receiptText.split(/\r?\n/).at(-1));assert.equal(receipt.ok,true);
 const fontDir=join(receipt.output,"linux-unpacked","resources","fonts"),packagedFont=join(fontDir,basename(original)),packagedLicense=join(fontDir,basename(license));
 const sourceFont=await metadata(original),packageFont=await metadata(packagedFont);
 assert.equal(sourceFont.sha256,packageFont.sha256);assert.equal(sha(await readFile(license)),sha(await readFile(packagedLicense)));
 const config=await configs(fontDir);
 const baseline=await packagedEvidence(receipt.executable,config.minimal,"packaged-latin-only");
 const privateConfig=await packagedEvidence(receipt.executable,config.bundled,"packaged-existing-fontconfig");
 const ttc=await webTest(packagedFont,config.minimal,"ttc");
 // A transient SC face extracted from the same licensed collection for comparison only.
 // Never copied into the package; downstream choice must account for OFL/size/other locale faces.
 const extracted=join(root,"diagnostic-sc.otf");
 cmd("/usr/bin/python3",["-c",'from fontTools.ttLib import TTCollection; import sys; c=TTCollection(sys.argv[1]); faces=[f for f in c.fonts if f["name"].getDebugName(6)=="NotoSansCJKsc-Regular"]; assert len(faces)==1; faces[0].save(sys.argv[2])',packagedFont,extracted]);
 const standalone=await webTest(extracted,config.minimal,"standalone");
 const directSC=Object.values(ttc.result).some(r=>r.scCustomGlyphs>=phrase.length);
 const results={diagnosticCompleted:true,productionFix:false,nativePackagedBaseline:true,sourceFont,packageFont,licenseSha256:sha(await readFile(packagedLicense)),
  fontEnvironment:{latin:config.latin,minimalChineseFonts:config.noChinese,bundledChineseFonts:config.withChinese},
  baseline,privateConfig,ttc,standalone,temporaryStandalone:await metadata(extracted),directSC,
  privateConfigSC:privateConfig.scGlyphs>=baseline.text.length,standaloneSC:standalone.result["standalone-sc"].scCustomGlyphs>=phrase.length};
 await writeFile(join(output,"result.json"),JSON.stringify(results,null,2));console.log(JSON.stringify(results));
}catch(error){await writeFile(join(output,"failure.json"),JSON.stringify({diagnosticCompleted:false,error:String(error.stack??error)},null,2));throw error;}
finally{await rm(root,{recursive:true,force:true});}
