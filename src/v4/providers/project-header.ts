// Never transmit a local marker in place of a real project ID.
export const KEY_PROJECT = "由项目密钥指定";
export function projectHeaders(project: string, secret: string, org?: string): Record<string, string> {
  if (project !== KEY_PROJECT) return { "OpenAI-Project": project };
  if (org || !/^sk-proj-[a-zA-Z0-9_-]{16,}$/.test(secret)) {
    throw new Error("此连接需要明确的 OpenAI 项目 ID，请核对后重新添加。");
  }
  return {};
}
