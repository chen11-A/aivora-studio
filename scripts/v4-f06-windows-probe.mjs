/**
 * Standalone, optional Windows qualification diagnostic. Not imported by the
 * application, not run by CI, never downloads or loads models. This only
 * qualifies the native --offline CLI probes, not actual video inference.
 */
import {createHash} from "node:crypto";
import {spawnSync} from "node:child_process";
import {copyFileSync,constants,lstatSync,mkdtempSync,readFileSync,realpathSync,rmSync} from "node:fs";
import {join,sep} from "node:path";
import {tmpdir} from "node:os";

const hash = p => createHash("sha256").update(readFileSync(p)).digest("hex");
const archiveHash = "c6d1879e9a408fc00db48ab6059a3d40fab4e6b6939f051e049366747f611ad0";
const files = {
  "ggml-base.dll": [892416, "24e796d129472cb952819072d4ce97e0328e0df93a7a8ff41844a0305345c28d"],
  "ggml-cpu-alderlake.dll": [1546752, "a1c4d7729d89718f49dde46fbfcf3b02072639f5d51287eeba275b16aecf6b97"],
  "ggml-cpu-cannonlake.dll": [1784320, "5b135d89e4eb8a1db16c417b4d9aa5c767a4dbf86c431711687545baecc4a564"],
  "ggml-cpu-cascadelake.dll": [1752064, "2d32cb56c9d99d9102f11c45e64fb102ffd8d41dcfea1f7b2a18bbc76a43d544"],
  "ggml-cpu-cooperlake.dll": [1761280, "24f5592b5a3ddc4ae98817bc5ef81ecc7c9aa24aedec0ed19cf3636ff76eb5c9"],
  "ggml-cpu-haswell.dll": [1555456, "221378276dd04510c315152460753857abfae95af503a06b9a3688d993681376"],
  "ggml-cpu-icelake.dll": [1762816, "518eca93fa99338cea434a631bf0417f4701849b15dbad26dbbd25bc15b1f63f"],
  "ggml-cpu-ivybridge.dll": [1421824, "e6ac19c252c2dd9952ee694f8ce4792bdd679e79c45755b95cc42aeed4e99cf8"],
  "ggml-cpu-piledriver.dll": [1416704, "b543768b3182c009e76eeb4d47ad0e73b776dc2d05ab9af42da13f31bcc93995"],
  "ggml-cpu-sandybridge.dll": [1393152, "403067f55e6bfcdc4feaffa6c19775d88e7da1c8a397b628dd2552809d2c77cf"],
  "ggml-cpu-sapphirerapids.dll": [2041344, "8663c3dc9006647d2f324d64de18106f0ef1a72a6d72e2c97149fa8f69b6a4c5"],
  "ggml-cpu-skylakex.dll": [1776128, "4293fcaa3037217c3a1905b1b642c4b77e5243b7e0d7adea573aa6e61bbb8544"],
  "ggml-cpu-sse42.dll": [1015808, "53665daf8b28859f48c1296b624537834ba0c5e0604c010a7c36d747a61f24e1"],
  "ggml-cpu-x64.dll": [1003008, "399e908c0db57163770d25576bd05ce365e0a828dad5f734ae9dfeb155c3fd65"],
  "ggml-cpu-zen4.dll": [1772032, "562870e32989d6ae43e8e917994cfb09f8badede23d19567e4dcb48d1db53848"],
  "ggml-vulkan.dll": [8625152, "b409fdef74f797786463da20489f9f7515f4aa78d92a5ac1908b7fc8dab2ffa1"],
  "ggml.dll": [78848, "dac82e3deec1377317aa5e4caa92fc8878173242cc078fbe77e4ee94deca48f4"],
  "libomp.dll": [856064, "1e4222f195d84e7355109d778e751dfe3c085e42c947f7fe3d7853181329dd40"],
  "llama-common.dll": [8999936, "0eed64283aba996169943b4f77b329d481aaa51d6d07a19b166ee72174523660"],
  "llama-mtmd-cli.exe": [99840, "df34299e3295853d1a645b3fa5b289c2d04019ba42819e37b6a086137edc32a3"],
  "llama.dll": [4795904, "fbb038328131099562e7c3dc868414a91931c9d26d08df4fa30fe9bcdf4dcd87"],
  "mtmd.dll": [3543040, "101e369b1f9c0320a6257838bcdcff04276573b9b08519ba9a69abab7ed8dd3e"],
};
function verify(file, size, expectedHash) {
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.size !== size || hash(file) !== expectedHash) throw Error("Official release bytes do not match: " + file);
}
function stageVerifiedBundle(archive, extracted, stage) {
  verify(archive, 31257280, archiveHash);
  const root = realpathSync(extracted);
  for (const [name, [size,expectedHash]] of Object.entries(files)) {
    const file = join(root, name);
    if (!realpathSync(file).startsWith(root + sep) || !lstatSync(file).isFile()) throw Error("Missing ordinary allowlisted file: " + name);
    const target = join(stage, name);
    copyFileSync(file, target, constants.COPYFILE_EXCL);
    verify(target, size, expectedHash);
  }
}
function probe(stage) {
  if (process.platform !== "win32" || process.arch !== "x64") throw Error("Native Windows x64 required; do not substitute Wine or a simulator.");
  const systemRoot = process.env.SystemRoot;
  if (!systemRoot || !/^[A-Za-z]:\\/.test(systemRoot)) throw Error("No absolute Windows SystemRoot.");
  const env = {SystemRoot:systemRoot,WINDIR:systemRoot,PATH:"",HOME:stage,USERPROFILE:stage,APPDATA:stage,LOCALAPPDATA:stage,TEMP:stage,TMP:stage,TMPDIR:stage};
  function run(flag) {
    // These three official flags are direct information-only entry points.
    // No video/weights, arbitrary arguments, DLL directories or shell.
    const r = spawnSync(join(stage,"llama-mtmd-cli.exe"),["--offline",flag],{env,cwd:stage,stdio:["ignore","pipe","pipe"],encoding:"utf8",windowsHide:true,timeout:15_000,maxBuffer:1024*1024});
    if (r.error || r.status !== 0) throw Error("Native CLI probe failed: " + flag + " (" + (r.error?.message ?? r.status) + ")");
    return {stdout:r.stdout,stderr:r.stderr,all:r.stdout+r.stderr};
  }
  const version=run("--version");
  if (!version.all.includes("build 13844, commit 4a1463166")) throw Error("Unexpected native CLI version.");
  const help=run("--help");
  for (const flag of ["--offline","--list-devices","--device","--video","--mmproj-offload","--mmproj-device","--json-schema-file","--video-ffmpeg-dir"]) {
    if (!help.all.includes(flag)) throw Error("Missing official native flag: "+flag);
  }
  const {stdout}=run("--list-devices");
  const header=stdout.replace(/\r\n/g,"\n").split(/^Available devices:\s*$/m);
  if(header.length!==2)throw Error("Native device list missing or ambiguous.");
  const rows=header[1].trim().split("\n").map(s=>s.trim()).filter(Boolean);
  if(rows.length===1&&rows[0]==="(none)")return {nativeProbesPassed:true,listedVulkan:[],noDeviceListed:true};
  if(!rows.length)throw Error("Native device list unexpectedly empty.");
  const listedVulkan=[];
  for(const line of rows){
    const m=/^(Vulkan\d+): ([^\r\n]+) \((\d+) MiB, (\d+) MiB free\)$/.exec(line);
    if(!m||Number(m[4])>Number(m[3]))throw Error("Unexpected/native non-Vulkan device entry: "+line);
    if(Number(m[4])>0&&!/(?:llvmpipe|lavapipe|swiftshader|software rasterizer)/i.test(m[2]))listedVulkan.push(m[1]);
  }
  return {nativeProbesPassed:true,listedVulkan,noDeviceListed:false};
}
const [mode,archive,extracted,...extra]=process.argv.slice(2);
if(!["--inspect","--probe"].includes(mode)||!archive||!extracted||extra.length)throw Error("Usage: node scripts/v4-f06-windows-probe.mjs --inspect|--probe <official zip> <extracted-directory>");
if(mode==="--probe"&&(process.platform!=="win32"||process.arch!=="x64"))throw Error("Native Windows x64 required; executable NOT launched.");
const stage=mkdtempSync(join(tmpdir(),"aivora-f06-win-verify-"));
try{
  stageVerifiedBundle(archive,extracted,stage);
  const result=mode==="--probe"?probe(stage):{nativeProbesPassed:false};
  console.log(JSON.stringify({mode,verifiedOfficialFiles:Object.keys(files).length,...result,weightsLoaded:false,modelQualityVerified:false,productionWindowsSupported:false}));
}finally{rmSync(stage,{recursive:true,force:true});}
