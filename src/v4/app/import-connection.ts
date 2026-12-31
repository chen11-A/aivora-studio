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
export function fileProjectKey(path:string):string {
  const invalid = "请选择仅含一条 OpenAI 项目密钥的 UTF-8 文本，支持 OPENAI_API_KEY= 格式。";
  const bytes=Buffer.alloc(4097);
  try {
    if (!lstatSync(path).isFile() || !path.toLowerCase().endsWith(".txt")) throw Error();
    const fd=openSync(path,"r");
    try {
      const info=fstatSync(fd);
      if (!info.isFile() || info.size>4096 || info.size===0) throw Error();
      const n=readSync(fd,bytes,0,bytes.length,0);
      if(n!==info.size) throw Error();
      const match=/^(?:OPENAI_API_KEY\s*=\s*)?(["']?)(sk-proj-[\w-]{16,})\1$/.exec(bytes.toString("utf8",0,n).trim());
      if(!match) throw Error();
      return match[2]!;
    } finally { closeSync(fd); }
  } catch { throw Error(invalid); }
  finally { bytes.fill(0); }
}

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
    if(rows.length!==1 || typeof rows[0]!.secret_cipher_b64!=="string") throw Error();
    return vault.decryptString(Buffer.from(rows[0]!.secret_cipher_b64,"base64"));
  } finally { db.close(); }
}

export type ImportOrigin="v3-google"|"v3-openai"|"file-openai";
export function importConnection(store:RuntimeStore,vault:Vault,origin:ImportOrigin,path:string) {
  if(!vault.isEncryptionAvailable()) throw Error("系统密钥库不可用，未导入。");
  if(!["v3-google","v3-openai","file-openai"].includes(origin))throw Error("不支持此来源。");
  const provider=origin==="v3-google"?"google":"openai";
  let cipher:string;
  try {
    const secret=origin==="file-openai"?fileProjectKey(path):oldConnection(path,provider,vault);
    if(!secret || /\s/.test(secret) || secret.length>4096) throw Error();
    if(provider==="openai") projectHeaders(KEY_PROJECT,secret);
    const encrypted=vault.encryptString(secret);
    if(!encrypted.length || vault.decryptString(encrypted)!==secret)throw Error();
    cipher=encrypted.toString("base64");
  } catch {
    throw Error(origin==="file-openai"?"未导入。请核对项目密钥格式或系统密钥库。":
      "未导入。需同一系统用户、唯一启用的官方 API 连接、有效的旧版系统密钥库。OpenAI 仅支持项目密钥。");
  }
  store.importIfMissing({
    scope:{provider,accountId:randomUUID(),credentialRevision:randomUUID(),billingScope:"unverified",
      remoteProjectId:provider==="openai"?KEY_PROJECT:"unverified"},
    label:provider==="google"?"Google Gemini · 旧版视频":origin==="file-openai"?"OpenAI · 项目文件":"OpenAI · 旧版项目",
    fundingTier:"tier3_unverified",grantCeilingMicrosUsd:0,models:[],cooldownUntilMs:0,
    videoOnly:provider==="google",keyCipher:cipher,
  });
}
