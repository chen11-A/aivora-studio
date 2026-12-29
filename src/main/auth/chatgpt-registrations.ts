import { ChatGptOperations } from "./chatgpt-operations";
import { z } from "zod";
import type { SqliteDriver } from "../storage/sqlite-driver";
import type { SecretVault } from "./secret-vault";

const registration = z.object({
  clientId: z.string().min(1).max(200).regex(/^[A-Za-z0-9_-]+$/).refine(id => id !== "dynamic_agent_client"),
  planAccount: z.string().min(1).max(512).optional(),
  subject: z.string().min(1).max(512), email: z.string().max(320).nullable(),
});
type Registration = z.infer<typeof registration>;

// One active account in the existing encrypted session slot. Remember registrations,
// never copies of access or refresh tokens, when switching accounts or signing out.
export class ChatGptRegistrations {
  readonly operations: ChatGptOperations;
  constructor(private db: SqliteDriver, private vault: SecretVault) {
    this.operations = new ChatGptOperations(db);
    db.exec("CREATE TABLE IF NOT EXISTS chatgpt_registrations (slot INTEGER PRIMARY KEY, value_cipher TEXT NOT NULL)");
  }

  matches(clientId: string, subject: string, planAccount?: string) {
    return this.list().some(r => r.clientId === clientId && r.subject === subject && r.planAccount === planAccount);
  }

  private list(): Registration[] {
    try {
      const row = this.db.get<{ value_cipher: string }>("SELECT value_cipher FROM chatgpt_registrations WHERE slot = 1");
      return row ? z.array(registration).parse(JSON.parse(this.vault.decryptFromBase64(row.value_cipher))) : [];
    } catch {
      throw new Error("无法读取受保护的 ChatGPT 注册记录，请检查系统凭据库。");
    }
  }

  remember(session: Record<string, unknown>) {
    const value = registration.safeParse(session);
    if (!value.success) throw new Error("缺少已验证的账号注册，无法保存。");
    const saved = this.list();
    const prior = saved.find(r => r.clientId === value.data.clientId);
    if (prior && (prior.subject !== value.data.subject || (prior.planAccount && prior.planAccount !== value.data.planAccount))) throw new Error("授权身份与工作区不一致，请另选账号。");
    const serialized = JSON.stringify([value.data, ...saved.filter(r => r.clientId !== value.data.clientId)]);
    this.db.run("INSERT OR REPLACE INTO chatgpt_registrations VALUES (1, ?)", this.vault.encryptToBase64(serialized));
  }

  flagLegacySession(rows: Array<{ provider_id: string; status: string; models_json: string; model_catalog_json: string | null; note: string | null }>) {
    const row = rows.find(r => r.provider_id === "chatgpt-web" && r.status === "connected");
    if (!row || this.db.get("SELECT slot FROM chatgpt_registrations WHERE slot = 1")) return;
    row.status = "expired";
    row.models_json = "[]";
    row.model_catalog_json = null;
    row.note = "旧版登录需重新授权以确认账号与工作区。";
  }

  async choose(): Promise<Registration | null | undefined> {
    const saved = this.list();
    if (!saved.length) return null;
    const { dialog } = await import("electron");
    for (const [index, record] of saved.entries()) {
      const more = index + 1 < saved.length;
      const { response } = await dialog.showMessageBox({
        type: "question", title: "继续使用 ChatGPT", message: "使用已登记的授权登录？",
        detail: [record.email ?? "ChatGPT", "注册尾号 " + record.clientId.slice(-6),
          record.planAccount ? "将核对已签发的账号标识。" : "未取得独立账号标识，请在官方授权页核对工作区。",
          "登录成功后切换账号，原账号待发请求需要重新确认。"].join("\n"),
        buttons: ["继续登录", "添加账号或工作区", "取消", ...(more ? ["下一项"] : [])],
        defaultId: 0, cancelId: 2, noLink: true,
      });
      if (response === 0) return record;
      if (response === 1) return null;
      if (response !== 3) return undefined;
    }
    return undefined;
  }
}
