import * as fs from "node:fs";
import {createHash} from "node:crypto";
import {dirname,basename,isAbsolute} from "node:path";
import {parseOperatorTrust,type OperatorTrust} from "../providers/operator-promo";

function protectedDirectory(path:string,uid:number,reader:typeof fs=fs){
 const stat=reader.lstatSync(path);
 if(!stat.isDirectory()||stat.isSymbolicLink()||stat.uid!==uid||(stat.mode&0o022)!==0)
  throw Error("独立操作员目录不受管理员保护。");
}
function protectedParents(path:string,uid:number,ancestor:string,reader:typeof fs=fs){
 for(let parent=dirname(path);;parent=dirname(parent)){
  protectedDirectory(parent,uid,reader);if(parent===ancestor)return;
  if(dirname(parent)===parent)throw Error("独立操作员目录不在批准的父链。");
 }
}
function protectedFile(path:string,uid:number,reader:typeof fs=fs){
 const stat=reader.lstatSync(path);
 if(!stat.isFile()||stat.isSymbolicLink()||stat.uid!==uid||(stat.mode&0o022)!==0)
  throw Error("独立操作员文件不受管理员保护。");
 return stat;
}
/** Production uses the fixed absolute /etc path, root uid and entire parent chain. */
export function readProtectedOperatorTrust(path:string,uid:number,now:number,ancestor=dirname(path)):OperatorTrust{
 protectedParents(path,uid,ancestor);
 const before=protectedFile(path,uid);
 const fd=fs.openSync(path,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
 try{
  const stat=fs.fstatSync(fd);
  if(!stat.isFile()||stat.dev!==before.dev||stat.ino!==before.ino||stat.uid!==uid||(stat.mode&0o022)!==0||stat.size<1||stat.size>16*1024)
   throw Error("独立操作员信任文件不受管理员保护。");
  return parseOperatorTrust(JSON.parse(fs.readFileSync(fd,"utf8")) as unknown,now);
 }finally{fs.closeSync(fd);}
}
export function operatorLaunchEnabled(platform:string,argv:readonly string[],profileOverride:unknown,uid?:number,env:NodeJS.ProcessEnv={}){
 return platform==="linux"&&typeof uid==="number"&&uid>0&&!profileOverride&&argv.includes("--operator-review-one-shot")&&
  !argv.some(arg=>/^--(?:inspect|remote-debugging|require|eval)/.test(arg))&&
  (env.NODE_TLS_REJECT_UNAUTHORIZED===undefined||env.NODE_TLS_REJECT_UNAUTHORIZED==="1")&&
  !["NODE_OPTIONS","NODE_PATH","LD_PRELOAD","LD_LIBRARY_PATH","ELECTRON_RUN_AS_NODE","ELECTRON_NO_ASAR","NODE_EXTRA_CA_CERTS","SSL_CERT_FILE","SSL_CERT_DIR"].some(k=>env[k]);
}
export function loadOperatorTrust():OperatorTrust{
 if(process.platform!=="linux"||!process.getuid||process.getuid()===0)throw Error("当前系统不支持受保护的独立操作员入口。");
 return readProtectedOperatorTrust("/etc/aivora-studio/operator-openai-v1.json",0,Date.now(),"/");
}
/** Checked only for the explicitly launched operator mode, not normal dev
 * or user-installed previews. Requires the exact administrator-installed
 * archive. This is not remote hardware attestation. */
export function assertProtectedOperatorRuntime(trust:OperatorTrust,packaged:boolean,execPath:string,archive:string,resources:string,reader:typeof fs=fs,uid=0,ancestor="/"){
 if(!packaged||!isAbsolute(execPath)||!isAbsolute(archive)||basename(archive)!=="app.asar"||dirname(archive)!==resources)
  throw Error("独立操作员仅允许管理员保护的正式安装包。");
 for(const path of [execPath,archive]){protectedParents(path,uid,ancestor,reader);protectedFile(path,uid,reader);}
 const fd=reader.openSync(archive,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);
 try{
  const before=reader.fstatSync(fd),expected=protectedFile(archive,uid,reader),hash=createHash("sha256"),buffer=Buffer.alloc(1024*1024);
  if(before.dev!==expected.dev||before.ino!==expected.ino)throw Error("正式安装包已替换。");
  for(let n:number;(n=reader.readSync(fd,buffer,0,buffer.length,null))>0;)hash.update(buffer.subarray(0,n));
  const after=reader.fstatSync(fd);
  if(after.size!==before.size||after.mtimeMs!==before.mtimeMs||hash.digest("hex")!==trust.applicationSha256)throw Error("正式安装包摘要不符。");
 }finally{reader.closeSync(fd);}
}
export function readSignedOperatorFile(path:string):unknown{
 const fd=fs.openSync(path,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
 try{const stat=fs.fstatSync(fd);if(!stat.isFile()||stat.size<1||stat.size>24*1024)throw Error("独立操作员签名文件无效。");
  return JSON.parse(fs.readFileSync(fd,"utf8")) as unknown;
 }finally{fs.closeSync(fd);}
}
