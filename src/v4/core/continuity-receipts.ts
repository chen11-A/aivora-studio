import type {DatabaseSync} from "node:sqlite";

/** Project-local ledger of actual Worker-exported tail receipts only. No
 * paths, preview bytes, remote approval, timeline edit, or undo state. */
export class ContinuityReceiptStore{
 constructor(private readonly db:DatabaseSync){}
 remember(id:string,digest:string):void{
  if(!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id)||!/^[a-f0-9]{64}$/.test(digest))throw Error("尾帧校验凭据格式无效。");
  this.db.prepare("INSERT INTO continuity_receipts(reference_id,digest) VALUES(?,?)").run(id,digest);
 }
 digest(id:string):string|undefined{
  const row=this.db.prepare("SELECT digest FROM continuity_receipts WHERE reference_id=?").get(id);
  return typeof row?.digest==="string"?row.digest:undefined;
 }
}
