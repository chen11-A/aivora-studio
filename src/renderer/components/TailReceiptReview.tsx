import { useState } from "react";
import type { TailReceipt } from "@shared/types/external-pack";

export function TailReceiptReview({ receipt }: { receipt: TailReceipt }) {
  const [loaded, setLoaded] = useState(0);
  const [status, setStatus] = useState("");
  return <section className="space-y-2 rounded-lg bg-[var(--bg-inset)] p-3" data-testid="tail-receipt">
    <strong>末两拍 · 将保留 v{receipt.version} 的前 {receipt.lockedFrames} 帧 · 网页选 {receipt.flowSec} 秒</strong>
    <div className="grid grid-cols-2 gap-3 text-center">
      {[receipt.firstImage, receipt.lastImage].map((src, i) => <figure key={i}>
        <img src={src} className="h-48 w-full object-contain" alt={i ? "目标尾帧" : "续接首帧"}
          onLoad={e => { if (e.currentTarget.naturalWidth) setLoaded(n => n | (1 << i)); }}
          onError={() => setStatus("图片无法显示，请重新核对导出文件。")} />
        <figcaption>{i ? "03 · 结束" : "02 · 开始"}</figcaption>
      </figure>)}
    </div>
    <p>{receipt.contact
      ? "已把局部预演位移 " + receipt.contact.distanceCm + " 厘米和末态露出比例写入文字。"
      : "没有可核对的预演位移，本包仅使用末两拍文字和首尾图。"}未附 3D 视频。</p>
    <pre className="whitespace-pre-wrap break-words text-xs">{receipt.prompt}</pre>
    <button type="button" disabled={loaded !== 3} className="btn-secondary" onClick={async () => {
      try {
        await navigator.clipboard.writeText(receipt.prompt);
        setStatus("已复制末段原文。请核对开始、结束两槽和点数。");
      } catch { setStatus("复制失败，请打开包内的提示词文件。"); }
    }}>复制末段原文</button>
    <span role="status" className="ml-2">{status}</span>
  </section>;
}

