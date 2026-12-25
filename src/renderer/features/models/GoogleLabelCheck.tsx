import { useState } from "react";
import { getDesktopClient } from "../../lib/desktop-client";

export function GoogleLabelCheck({ providerId }: { providerId: string }) {
  const [message, setMessage] = useState("");
  return <details className="w-full text-[11px] text-[var(--text-secondary)]" onToggle={event => {
    if (!event.currentTarget.open) { event.currentTarget.querySelector("form")?.reset(); setMessage(""); }
  }}>
    <summary className="cursor-pointer">核对 AI Studio 项目</summary>
    <p className="my-1">只填密钥列表显示的末四位。请勿复制完整密钥。仅在本机比对，不保存。</p>
    <form className="flex gap-2 items-center" autoComplete="off" onSubmit={async event => {
      event.preventDefault();
      const form = event.currentTarget;
      const label = form.querySelector("input")!.value;
      form.reset();
      try {
        const result = await getDesktopClient().testProviderConnection(providerId, label);
        setMessage(result.message);
      } catch { setMessage("无法核对，请检查本机凭据库。"); }
    }}>
      <input aria-label="AI Studio 末四位" className="input-base w-24" type="text" autoComplete="off"
        spellCheck={false} minLength={4} maxLength={4} required onChange={() => setMessage("")} />
      <button type="submit" className="btn-secondary">本地核对</button>
    </form>
    <p role="status">{message}</p>
  </details>;
}
