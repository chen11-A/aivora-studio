import { randomUUID } from "node:crypto";
import { openSync, readSync, fstatSync, closeSync, lstatSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { KEY_PROJECT, projectHeaders } from "../providers/project-header";
import type { RuntimeStore } from "../providers/runtime-store";

type Provider = "google" | "openai";
type Vault = {
  isEncryptionAvailable(): boolean;
  encryptString(value:string): Buffer;
  decryptString(value:Buffer): string;
};

// The renderer only chooses a source type. The main process owns paths,
// account identity, encryption, and the fixed official endpoints.
function fileKey(path:string,provider:Provider,paired:boolean):string {
  const invalid = "请指定仅含一条对应服务密钥的 UTF-8 文本。";
  const bytes=Buffer.alloc(4097);
  try {
    if (!lstatSync(path).isFile() || !path.toLowerCase().endsWith(".txt")) throw Error();
    const fd=openSync(path,"r");
    try {
      const info=fstatSync(fd);
      if (!info.isFile() || info.size>4096 || info.size===0) throw Error();
      const n=readSync(fd,bytes,0,bytes.length,0);
      if(n!==info.size) throw Error();
      const lines=new TextDecoder("utf-8",{fatal:true}).decode(bytes.subarray(0,n))
        .split(/\r\n?|\n/).map(s=>s.trim()).filter(Boolean);
      if(lines.length!==(paired?2:1))throw Error();
      const found=new Map<Provider,string>();
      for (const line of lines) {
        const google=/^(?:(?:GOOGLE_API_KEY|GEMINI_API_KEY)\s*=\s*)?(["']?)((?:AIza|AQ\.)[\w.-]{24,})\1$/.exec(line);
        const match=google ?? /^(?:OPENAI_API_KEY\s*=\s*)?(["']?)(sk-proj-[\w-]{16,})\1$/.exec(line);
        const key=google?"google":"openai";
        if(!match||found.has(key))throw Error();
        found.set(key,match[2]!);
      }
      const selected=found.get(provider);
      if(!selected)throw Error();
      return selected;
    } finally { closeSync(fd); }
  } catch { throw Error(invalid); }
  finally { bytes.fill(0); }
}

class MigrationIssue extends Error {}
function oldConnection(path:string,provider:Provider,vault:Vault) {
  if (!lstatSync(path).isFile()) throw Error();
  const db=new DatabaseSync(path,{ readOnly:true });
  try {
    db.exec("PRAGMA trusted_schema=OFF; PRAGMA query_only=ON");
    if(!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='provider_configs'").get()) throw Error();
    const query=provider==="google"
      ? "protocol='gemini-official' AND rtrim(base_url,'/')='https://generativelanguage.googleapis.com'"
      : "protocol IN ('openai-chat','openai-image') AND rtrim(base_url,'/') IN ('https://api.openai.com/v1','https://api.openai.com') AND purpose='general'";
    const rows=db.prepare("SELECT purpose,secret_cipher_b64 FROM provider_configs WHERE enabled=1 AND purpose IN ('general','video-only') AND length(secret_cipher_b64) BETWEEN 1 AND 32768 AND "+query+" LIMIT 2").all();
    if(rows.length!==1 || typeof rows[0]!.secret_cipher_b64!=="string")
      throw new MigrationIssue(rows.length>1?"未导入。旧版有多个符合条件的连接。":"未导入。旧版没有符合条件且已启用的官方连接。");
    try {
      const apiKey=vault.decryptString(Buffer.from(rows[0]!.secret_cipher_b64,"base64"));
      if(!apiKey)throw Error();
      return apiKey;
    } catch {
      throw new MigrationIssue("未导入。已找到唯一旧连接，但 v4 本机密钥库无法读取旧版加密内容。请使用原始 API 文件或手动录入，旧连接保留。");
    }
  } finally { db.close(); }
}

export type ImportOrigin="v3-google"|"v3-openai"|"file-openai"|"file-google"|"file-pair-openai"|"file-pair-google";
export function importProvider(origin:ImportOrigin):Provider {
  if(origin==="v3-google"||origin==="file-google"||origin==="file-pair-google")return "google";
  if(origin==="v3-openai"||origin==="file-openai"||origin==="file-pair-openai")return "openai";
  throw Error("不支持此来源。");
}
export function importConnection(store:RuntimeStore,vault:Vault,origin:ImportOrigin,path:string) {
  if(!vault.isEncryptionAvailable()) throw Error("系统密钥库不可用，未导入。");
  const provider=importProvider(origin);
  let cipher:string;
  try {
    const secret=origin.startsWith("file-")?fileKey(path,provider,origin.startsWith("file-pair-")):oldConnection(path,provider,vault);
    if(!secret || /\s/.test(secret) || secret.length>4096) throw Error();
    if(provider==="openai") projectHeaders(KEY_PROJECT,secret);
    const encrypted=vault.encryptString(secret);
    if(!encrypted.length || vault.decryptString(encrypted)!==secret)throw Error();
    cipher=encrypted.toString("base64");
  } catch(error) {
    if(error instanceof MigrationIssue)throw error;
    if(origin.startsWith("file-pair-")) throw Error("未导入。合并文本需各一条 OpenAI 项目和 Google API 密钥，每条单独一行，不含其他文字。请同时检查系统密钥库。");
    if(origin==="file-google") throw Error("未导入。请使用仅含 Google 视频连接的 UTF-8 文本，或手动录入。");
    throw Error(origin==="file-openai"?"未导入。请核对项目密钥格式或系统密钥库。":
      "未导入。需同一系统用户、唯一启用的官方 API 连接、有效的旧版系统密钥库。OpenAI 仅支持项目密钥。");
  }
  store.importIfMissing({
    scope:{provider,accountId:randomUUID(),credentialRevision:randomUUID(),billingScope:"unverified",
      remoteProjectId:provider==="openai"?KEY_PROJECT:"unverified"},
    label:provider==="google"?(origin.startsWith("file-")?"Google Gemini · 视频文件导入":"Google Gemini · 旧版视频"):origin.startsWith("file-")?"OpenAI · 项目文件":"OpenAI · 旧版项目",
    fundingTier:"tier3_unverified",grantCeilingMicrosUsd:0,models:[],cooldownUntilMs:0,
    videoOnly:provider==="google",keyCipher:cipher,
  });
}
