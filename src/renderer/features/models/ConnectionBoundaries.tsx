import type { OAuthAccountView } from "@shared/types/provider";

export function ConnectionBoundaries({ account }: { account?: OAuthAccountView }) {
  return <details className="text-xs leading-relaxed text-[var(--text-secondary)]">
    <summary className="cursor-pointer">核对账号、权限与计费渠道</summary>
    <p>本机可独立创作，无需登录。登录仅使用本应用发起的官方授权，不读取其他应用或浏览器的登录会话。</p>
    <p>ChatGPT 会员用于文字；读图另看目录声明和逐次同意。不能用会员登录生成图片、视频或音频。</p>
    {account && <p>当前授权 · {account.accountLabel || "ChatGPT"} · {account.note || "请另行核对授权工作区。"}
      {account.catalog?.fetchedAt ? " 目录读取于 " + new Date(account.catalog.fetchedAt).toLocaleString() : " 尚无目录证据。"}
      目录可见不保证本次可用，邮箱相同也不能证明工作区相同。</p>}
    <p>API 按每个连接、具体模型和用途核对。xAI API 与旧 Grok 登录独立，旧登录只可查已受理任务或退出。</p>
    <p>Flow 由作者在网页核对账号和点数，异常时不会自动改投付费 API。商业账号和未接入的控制方式不计入可用能力。</p>
  </details>;
}
