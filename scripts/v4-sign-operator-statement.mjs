// Run only on the independently trusted operator's machine. Never put an
// actual API key, signing private key, or an operator profile in the app/CI.
import {createPrivateKey,sign} from "node:crypto";
import {readFileSync,writeFileSync} from "node:fs";
const [statementFile,privateKeyFile,output,...extra]=process.argv.slice(2);
if(!statementFile||!privateKeyFile||!output||extra.length)throw Error("usage: node v4-sign-operator-statement.mjs reviewed-statement.json operator-private.pem signed-statement.json");
function normalize(value){
 if(Array.isArray(value))return value.map(normalize);
 if(value&&typeof value==="object")return Object.fromEntries(Object.keys(value).sort().map(key=>[key,normalize(value[key])]));
 if(typeof value==="number"&&!Number.isFinite(value))throw Error("nonfinite statement");
 return value;
}
// Facts must be authored by the actual operator after directly checking the
// official organization, current grant, account and project credential. This
// tool supplies no factual defaults and makes no provider requests.
const statement=JSON.parse(readFileSync(statementFile,"utf8"));
if(!statement.challenge||statement.source!=="official-openai-platform-human-review")throw Error("reviewed exact statement required");
const key=createPrivateKey(readFileSync(privateKeyFile));
if(key.asymmetricKeyType!=="ed25519")throw Error("independent Ed25519 private key required");
const signature=sign(null,Buffer.from(JSON.stringify(normalize(statement))),key).toString("base64");
writeFileSync(output,JSON.stringify({statement,signature},null,2),{flag:"wx",mode:0o600});
