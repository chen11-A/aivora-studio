import { useEffect, useRef, useState } from "react";
import { Eraser, Paintbrush, Sparkles, X } from "lucide-react";
import { ModalShell } from "../../components/ui/OverlayShell";

/**
 * Interactive brush mask editor for surgical first-frame inpainting (`/images/edits`).
 * Transparent pixels on the exported mask PNG mark regions to regenerate; opaque pixels stay locked.
 */
export function MaskInpaintModal(props: {
  open: boolean;
  imageUrl: string | null;
  shotTitle: string;
  onClose: () => void;
  onSubmit: (maskPngDataUrl: string, prompt: string) => Promise<boolean>;
}) {
  const { open, imageUrl, shotTitle, onClose, onSubmit } = props;
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const drawingRef = useRef(false);
  const [size, setSize] = useState<{ width: number; height: number } | null>(null);
  const [warning, setWarning] = useState("");
  const [brushSize, setBrushSize] = useState(28);
  const [prompt, setPrompt] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    drawingRef.current = false;
    setSize(null);
    setWarning("");
    setPrompt("");
    if (!open || !imageUrl) return;
    let stale = false;
    const image = new Image();
    image.onload = () => {
      if (stale) return;
      const width = image.naturalWidth, height = image.naturalHeight;
      if (!width || !height || width * height > 16_000_000) {
        setWarning("请选用不超过 1600 万像素的有效首帧。");
        return;
      }
      setSize({ width, height });
    };
    image.onerror = () => { if (!stale) setWarning("首帧无法读取，请重选原图。"); };
    image.src = imageUrl;
    return () => { stale = true; };
  }, [open, imageUrl]);

  function drawAt(e: React.PointerEvent<HTMLCanvasElement>) {
    const canvas = canvasRef.current;
    if (!canvas || busy) return;
    setWarning("");
    const rect = canvas.getBoundingClientRect();
    const x = ((e.clientX - rect.left) / rect.width) * canvas.width;
    const y = ((e.clientY - rect.top) / rect.height) * canvas.height;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.fillStyle = "rgba(239, 68, 68, 0.72)";
    ctx.beginPath();
    ctx.arc(x, y, brushSize * canvas.width / rect.width, 0, Math.PI * 2);
    ctx.fill();
  }

  async function handleSubmit() {
    const canvas = canvasRef.current;
    if (busy || !canvas || !size || !prompt.trim()) return;
    setBusy(true);
    try {
      // Convert painted overlay into OpenAI `/images/edits` RGBA mask: painted -> alpha=0 (edit), unpainted -> alpha=255 (keep)
      const out = document.createElement("canvas");
      out.width = canvas.width;
      out.height = canvas.height;
      const octx = out.getContext("2d")!;
      const srcCtx = canvas.getContext("2d")!;
      const srcData = srcCtx.getImageData(0, 0, canvas.width, canvas.height);
      const dst = octx.createImageData(canvas.width, canvas.height);
      let count = 0;
      for (let i = 0; i < srcData.data.length; i += 4) {
        const painted = srcData.data[i + 3]! > 10;
        if (painted) count++;
        dst.data[i] = 255;
        dst.data[i + 1] = 255;
        dst.data[i + 2] = 255;
        dst.data[i + 3] = painted ? 0 : 255;
      }
      if (!count || count === canvas.width * canvas.height) {
        setWarning("请涂抹局部区域，并保留一部分原图。");
        return;
      }
      octx.putImageData(dst, 0, 0);
      if (!(await onSubmit(out.toDataURL("image/png"), prompt.trim()))) {
        setWarning("未保存候选。已保留涂抹和描述，请先核对任务与费用。");
        return;
      }
      setPrompt("");
      onClose();
    } catch {
      setWarning("未确认保存结果，请先核对任务，避免重复提交。");
    } finally {
      setBusy(false);
    }
  }

  return (
    <ModalShell open={open} onClose={onClose} ariaLabel="蒙版局部重绘" maxWidthClass="max-w-[720px]" className="p-4 flex flex-col gap-3">
      <div className="flex items-center justify-between">
        <div className="text-[14px] font-semibold text-[var(--text-primary)] flex items-center gap-1.5">
          <Paintbrush className="w-4 h-4 text-[var(--accent-primary-text)]" />
          <span>局部涂抹重绘 · {shotTitle}</span>
        </div>
        <button type="button" onClick={onClose} className="p-1 rounded hover:bg-[var(--bg-hover)] cursor-pointer">
          <X className="w-4 h-4" />
        </button>
      </div>
      <p className="text-xs">只修改红色区域。确认后将原图、蒙版和描述发送给所选服务，回片只加入候选。</p>
      {warning && <p role="alert" className="text-xs text-[var(--accent-amber-text)]">{warning}</p>}
      {size && imageUrl && <div className="relative self-center max-w-full overflow-hidden rounded-lg bg-black" style={{
        width: `min(100%, ${size.width / size.height * 48}vh)`, aspectRatio: `${size.width}/${size.height}`,
      }}>
        <img src={imageUrl} alt={shotTitle} className="absolute inset-0 w-full h-full pointer-events-none select-none" />
        <canvas
          ref={canvasRef}
          width={size.width}
          height={size.height}
          className="absolute inset-0 w-full h-full cursor-crosshair touch-none"
          onPointerDown={(e) => { drawingRef.current = true; drawAt(e); }}
          onPointerMove={(e) => { if (drawingRef.current) drawAt(e); }}
          onPointerUp={() => { drawingRef.current = false; }}
          onPointerLeave={() => { drawingRef.current = false; }}
        />
      </div>}
      <div className="flex flex-wrap items-center gap-3 text-[11px]">
        <label className="inline-flex items-center gap-2 shrink-0 text-[var(--text-secondary)]">
          画笔粗细
          <input type="range" min={10} max={80} value={brushSize} onChange={(e) => setBrushSize(Number(e.target.value))} className="w-24 accent-[var(--accent-primary)]" />
        </label>
        <button
          type="button"
          disabled={busy || !size}
          onClick={() => { const c = canvasRef.current; c?.getContext("2d")?.clearRect(0, 0, c.width, c.height); }}
          className="btn-secondary !py-1"
        >
          <Eraser className="w-3.5 h-3.5" /> 清空涂抹
        </button>
        <input
          maxLength={4000} disabled={busy} value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          placeholder="描述涂抹区域的修正内容（如：五指自然握住青铜剑柄）"
          className="aivora-input flex-1 !py-1 !text-[12px]"
        />
        <button type="button" disabled={busy || !size || !prompt.trim()} onClick={() => void handleSubmit()} className="btn-primary !py-1">
          <Sparkles className="w-3.5 h-3.5" /> {busy ? "重绘中…" : "核对并重绘"}
        </button>
      </div>
    </ModalShell>
  );
}
