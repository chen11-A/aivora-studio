import { isOpenAiProject, matchesOpenAiEndpoint } from "@shared/openai-catalog";
import type { OAuthAccountView, ProviderConfigView } from "@shared/types/provider";

export function ConnectionBoundaries({ account, providers = [], model }: {
  account?: OAuthAccountView; providers?: ProviderConfigView[]; model?: string;
}) {
  const listed = !!(account?.catalog && model && account.models.includes(model));
  const images = providers.filter(p => p.protocol === "openai-image" && isOpenAiProject(p.protocol, p.baseUrl));
  return <details className="text-xs leading-relaxed text-[var(--text-secondary)]">
    <summary className="cursor-pointer">核对账号、权限与计费渠道</summary>
    <p>本机可独立创作，无需登录。登录仅使用本应用发起的官方授权，不读取其他应用或浏览器的登录会话。</p>
    <p>ChatGPT 会员用于文字；读图另看目录声明和逐次同意。不能用会员登录生成图片、视频或音频。</p>
    {account && <p>当前授权 · {account.accountLabel || "ChatGPT"} · {account.note || "请另行核对授权工作区。"}
      {account.catalog?.fetchedAt ? " 目录读取于 " + new Date(account.catalog.fetchedAt).toLocaleString() : " 尚无目录证据。"}
      目录可见不保证本次可用，邮箱相同也不能证明工作区相同。</p>}
    <section className="my-2 space-y-1" aria-label="GPT 限时资格与费用">
      <strong>GPT 限时资格未核实 · 仅读取本机已有记录</strong>
      <p>会员文字 · {listed ? "当前模型在账号目录中 " + model : "缺少已选会员模型的目录依据"}。
        图片输入 · {listed && model && account?.catalog?.imageInputs?.[model] === "declared"
          ? "目录声明可读图，发送前仍要批准" : "无当前模型读图依据"}。套餐余量与到期时间未知。</p>
      {!images.length && <p>OpenAI 生图 API · 暂无官方图片连接。</p>}
      {images.map(p => <p key={p.id}>生图 API · {p.name} · {p.catalogCheckedAt
        ? "目录检查于 " + new Date(p.catalogCheckedAt).toLocaleString() : "无目录时间"} · {p.catalogError
          ? "目录读取失败" : p.catalogModels?.filter(id => matchesOpenAiEndpoint(p.protocol, p.baseUrl, id)).join("、") || "未核实模型"}</p>)}
      <p>生图、带参考编辑、局部蒙版分别需要 API 权限，当前均未验证执行资格。局部编辑会上传整张底图。</p>
      <p>API 独立计费。工作区权益、赠金余额、适用范围、有效期及超额停扣均未证实。项目预算只约束本机估算。
        若只能使用赠金，请在作品预算启用“仅用赠金”，无法证明实付隔离时会暂停新请求。</p>
    </section>
    <p>API 按每个连接、具体模型和用途核对。xAI API 与旧 Grok 登录独立，旧登录只可查已受理任务或退出。</p>
    <p>Flow 由作者在网页核对账号和点数，异常时不会自动改投付费 API。商业账号和未接入的控制方式不计入可用能力。</p>
  </details>;
}
