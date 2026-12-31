/** Hosted-CI-only installation and launch of unsigned isolated v4 candidates. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, existsSync, copyFileSync, writeFileSync, statSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { tmpdir, homedir } from "node:os";
import { createHash } from "node:crypto";

if (process.env.CI !== "true" || process.env.GITHUB_ACTIONS !== "true") throw Error("Installer smoke is reserved for an isolated hosted CI runner.");
const run=(bin,args,options={})=>{const result=spawnSync(bin,args,{encoding:"utf8",timeout:300000,windowsHide:true,maxBuffer:4*1024*1024,...options});if(result.status!==0)throw Error(`${bin}: ${result.error??result.stderr??result.status}`);return result.stdout;};
const build=run(process.execPath,["scripts/v4-package.mjs","--installer"]);
process.stdout.write(build);
const receipt=JSON.parse(build.trim().split(/\r?\n/).at(-1));
assert.equal(receipt.ok,true);assert.ok(receipt.artifacts.length>0);
const evidence=resolve("artifacts/v4-installers");mkdirSync(evidence,{recursive:true});
const sha=file=>createHash("sha256").update(readFileSync(file)).digest("hex");
for(const artifact of receipt.artifacts){assert.equal(sha(artifact.path),artifact.sha256);const dest=join(evidence,artifact.path.split(/[\\/]/).at(-1));copyFileSync(artifact.path,dest);assert.equal(sha(dest),artifact.sha256);}
const details=JSON.parse(readFileSync(join(receipt.dir,"candidate.json"),"utf8"));
const sandbox=mkdtempSync(join(tmpdir(),"aivora-v4-installer-"));
const results=[];
const projectBytes=dir=>{
 const out={}; const walk=(path,prefix)=>{for(const file of readdirSync(path,{withFileTypes:true})){
  const name=prefix+file.name,full=join(path,file.name);
  if(file.isDirectory())walk(full,name+"/");else if(file.isFile())out[name]=sha(full);else throw Error("Unexpected link in synthetic project");
 }};walk(dir,"");return out;
};
const remainingPayload=(dir)=>{
 const leaves=[];
 const walk=(path,prefix)=>{
  let entries;try{entries=readdirSync(path,{withFileTypes:true});}catch(error){if(error.code==="ENOENT")return;throw error;}
  for(const entry of entries){
   const name=prefix+entry.name;
   if(entry.isDirectory())walk(join(path,entry.name),name+"/");else leaves.push(name);
  }
 };
 walk(dir,"");return leaves.sort();
};
const waitForRemoved=async dir=>{
 let remaining=remainingPayload(dir);
 for(let i=0;i<40&&remaining.length;i++){
  await new Promise(resolve=>setTimeout(resolve,500));remaining=remainingPayload(dir);
 }
 assert.deepEqual(remaining,[],"uninstall must remove all installed payload files before sandbox cleanup");
};
const verifyAndLaunch=(binary,label,capture)=>{
 assert.ok(existsSync(binary),`Missing ${label} executable`);
 const payload=join(dirname(binary),"resources","app.asar");assert.equal(sha(payload),receipt.payload.sha256);
 const smoke=spawnSync(process.execPath,["scripts/v4-desktop-smoke.mjs"],{env:{...process.env,AIVORA_V4_PACKAGED_EXECUTABLE:binary,...(capture?{AIVORA_V4_SMOKE_PROJECT_CAPTURE:capture}:{})},stdio:"inherit",timeout:240000,windowsHide:true});
 if(smoke.status!==0)throw Error(smoke.error??`${label} smoke failed ${smoke.status}`);
 results.push({label,payloadSha256:sha(payload),actualSoftwareEntry:true});
};
let primaryFailed=false;
try{
 if(process.platform==="win32"){
  const installer=receipt.artifacts.find(a=>a.path.toLowerCase().endsWith(".exe"));assert.ok(installer);
  const installed=join(sandbox,"install");
  const appData=join(process.env.APPDATA??homedir(),"AIVORA Studio v4");mkdirSync(appData,{recursive:true});
  const marker=join(appData,"hosted-ci-preserve-project.txt");writeFileSync(marker,"preserve v4 project on uninstall",{flag:"wx"});
  const keptProject=join(appData,"projects","hosted-ci-synthetic");mkdirSync(dirname(keptProject),{recursive:true});assert.equal(existsSync(keptProject),false);
  let windowsFailed=false;
  try{
   run(installer.path,["/S",`/D=${installed}`]);
   const binary=join(installed,"AIVORA Studio v4 Preview.exe");verifyAndLaunch(binary,"Windows NSIS installed",keptProject);
   const before=projectBytes(keptProject);assert.ok(Object.keys(before).includes("project.v4.sqlite"));
   const uninstaller=readdirSync(installed).find(name=>/^uninstall.*\.exe$/i.test(name));assert.ok(uninstaller);
   run(join(installed,uninstaller),["/S"]);
   await waitForRemoved(installed);
   assert.equal(existsSync(binary),false,"uninstall must actually remove the candidate executable");
   assert.equal(readFileSync(marker,"utf8"),"preserve v4 project on uninstall");assert.deepEqual(projectBytes(keptProject),before);
   results.push({label:"Windows uninstall preserved actual synthetic project bytes",actualSoftwareEntry:false});
  }catch(error){windowsFailed=true;throw error;}
  finally{
   try{if(existsSync(marker))rmSync(marker);if(existsSync(keptProject))rmSync(keptProject,{recursive:true,force:true});}
   catch(error){if(!windowsFailed)throw error;console.error("Additional Windows synthetic project cleanup failure:",error);}
  }
 }else if(process.platform==="linux"){
  const deb=receipt.artifacts.find(a=>a.path.endsWith(".deb")),appimage=receipt.artifacts.find(a=>a.path.endsWith(".AppImage"));assert.ok(deb&&appimage);
  const packageName=run("dpkg-deb",["-f",deb.path,"Package"]).trim();assert.equal(packageName,"aivora-studio-v4");
  const appData=join(process.env.XDG_CONFIG_HOME??join(homedir(),".config"),"AIVORA Studio v4");mkdirSync(appData,{recursive:true});
  const marker=join(appData,"hosted-ci-preserve-project.txt");writeFileSync(marker,"preserve v4 project on uninstall",{flag:"wx"});
  const keptProject=join(appData,"projects","hosted-ci-synthetic");mkdirSync(dirname(keptProject),{recursive:true});assert.equal(existsSync(keptProject),false);
  try{
   run("sudo",["apt-get","install","-y",deb.path]);
   const path=run("dpkg",["-L",packageName]).split("\n").find(p=>p.endsWith("/aivora-v4-preview")&&existsSync(p)&&statSync(p).isFile());assert.ok(path);
   verifyAndLaunch(path,"Linux deb installed",keptProject);
   const before=projectBytes(keptProject);assert.ok(Object.keys(before).includes("project.v4.sqlite"));
   run("sudo",["apt-get","remove","-y",packageName]);assert.equal(existsSync(path),false);assert.equal(readFileSync(marker,"utf8"),"preserve v4 project on uninstall");assert.deepEqual(projectBytes(keptProject),before);
   results.push({label:"Linux deb removal preserved actual synthetic project bytes",actualSoftwareEntry:false});
  }finally{if(existsSync(marker))rmSync(marker);if(existsSync(keptProject))rmSync(keptProject,{recursive:true,force:true});}
  const imageExtract=join(sandbox,"appimage");mkdirSync(imageExtract);run(appimage.path,["--appimage-extract"],{cwd:imageExtract});
  verifyAndLaunch(join(imageExtract,"squashfs-root","aivora-v4-preview"),"Linux AppImage extracted entry (not FUSE mount)");
 }else throw Error("Unsupported runner platform");
}catch(error){primaryFailed=true;throw error;}
finally{
 try{rmSync(sandbox,{recursive:true,force:true,...(process.platform==="win32"?{maxRetries:5,retryDelay:150}:{})});}
 catch(error){if(!primaryFailed)throw error;console.error("Additional sandbox cleanup failure:",error);}
}
writeFileSync(join(evidence,"installer-verification.json"),JSON.stringify({ok:true,...details,results,requiresExternalFfmpeg:true},null,2));
console.log(JSON.stringify({installerSmoke:true,commit:details.commit,results,externalFfmpeg:true,release:false}));
