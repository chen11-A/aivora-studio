import { readingHint } from "@shared/reading-plan";
import { ChevronDown } from "lucide-react";
import { resolveShotAntiDriftRules } from "@shared/prompt-compiler";
import type { Shot } from "@shared/types/domain";
import { CollapsibleRegion } from "../../components/ui/CollapsibleRegion";
import { useStudioStore } from "../../store/useStudioStore";

export function ShotAdvancedPromptBox(props: {
  currentShot: Shot;
  open: boolean;
  onToggle: () => void;
}) {
  const { currentShot, open, onToggle } = props;
  const editShot = useStudioStore((s) => s.editShot);

  function handleAutofillAntiDrift() {
    const ws = useStudioStore.getState().workspace;
    if (!ws) return;
    const rules = resolveShotAntiDriftRules(ws, currentShot);
    const existing = currentShot.negativePrompt
      .split(/[,，、;；\n]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    const merged = Array.from(new Set([...existing, ...rules.negativeTokens])).join("，");
    editShot({ shotId: currentShot.id, negativePrompt: merged });
  }

  return (
    <div className="border-t border-[var(--border-subtle)] pt-2">
      <button
        type="button"
        onClick={onToggle}
        className="aivora-pressable w-full flex items-center justify-between text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer py-0.5"
      >
        <span>字幕与反向词微调</span>
        <ChevronDown
          className="w-3.5 h-3.5 transition-transform duration-[var(--dur-fast)] ease-[var(--ease-standard)]"
          style={{ transform: open ? "rotate(180deg)" : "rotate(0deg)" }}
        />
      </button>
      <CollapsibleRegion open={open}>
        <div className="pt-2 flex flex-col gap-2">
          <div className="flex flex-col gap-1">
            <label className="text-[11px] text-[var(--text-muted)]">画面字幕（单独微调不改台词）</label>
            <input
              className="input-field h-8 text-[11px]"
              value={currentShot.subtitle}
              onChange={(e) => editShot({ shotId: currentShot.id, subtitle: e.target.value })}
            />
          </div>
          <div className="flex flex-col gap-1">
            <div className="flex items-center justify-between gap-2">
              <label className="text-[11px] text-[var(--text-muted)]">画面排除元素（可选）</label>
              <button
                type="button"
                data-testid="btn-autofill-antidrift"
                onClick={handleAutofillAntiDrift}
                className="aivora-pressable text-[10px] text-[var(--accent-primary-text)] hover:underline cursor-pointer"
                title="按当前景别、运镜与台词状态自动填入高命中防漂移排除词"
              >
                智能填防漂移
              </button>
            </div>
            <input
              data-testid="shot-negative-prompt-input"
              className="input-field h-8 text-[11px]"
              value={currentShot.negativePrompt}
              onChange={(e) => editShot({ shotId: currentShot.id, negativePrompt: e.target.value })}
              placeholder="例如：畸形手指、多余文字、画面闪烁"
            />
            <span className="text-[10px] text-[var(--text-muted)] leading-snug">
              可灵/ComfyUI 走独立负面通道自动合入防漂移词；Flow/Veo/即梦自动编译为精简正向守恒。
            </span>
          </div>
          <div className="flex flex-col gap-1">
            <label className="text-[11px] text-[var(--text-muted)]">
              画面文字护栏（招牌/信件/书名精准约束，可选）
            </label>
            <input
              data-testid="shot-visible-text-constraint-input"
              className="input-field h-8 text-[11px]"
              value={currentShot.visibleTextConstraint ?? ""}
              maxLength={240}
              onChange={(e) => editShot({ shotId: currentShot.id, visibleTextConstraint: e.target.value })}
              placeholder="例如：招牌「晚照书店」四字正楷无变形；信纸仅露页角无乱码"
            />
            {currentShot.visibleTextConstraint && <p className="text-xs">{readingHint(currentShot)}</p>}
          </div>
        </div>
      </CollapsibleRegion>
    </div>
  );
}
