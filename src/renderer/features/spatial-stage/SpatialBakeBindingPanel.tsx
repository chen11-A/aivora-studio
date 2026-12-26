import { Info } from "lucide-react";
import type { SpatialRenderPass } from "@shared/types/spatial-stage";

export type VideoRefRouteSupport = {
  hasDirectVideoRoute: boolean;
  supportsDirectRefVideo: boolean;
  supportsFirstLast: boolean;
  providerLabel: string;
};

type Props = {
  renderPass: SpatialRenderPass;
  routeSupport: VideoRefRouteSupport;
  bindReferenceVideo: boolean;
  bindFirstFrameTake: boolean;
  bindEndFrame: boolean;
  /** 本镜已有确认的真实首帧：3D 预演帧只追加为候选 */
  hasRealFirstFrame?: boolean;
  onToggleBindRefVideo: (v: boolean) => void;
  onToggleBindFirstFrame: (v: boolean) => void;
  onToggleBindEndFrame: (v: boolean) => void;
};

/**
 * 烘焙后绑定选项（审计 P0-1 / P0-2）：
 * - 参考视频：只有当前直连视频模型支持参考视频输入（Seedance / ComfyUI）时才允许切换生成模式；
 *   否则 MP4 仅存档到本镜 3D 方案，并随网页外采包导出，不会把镜头锁死在不支持的模式上。
 * - 首帧垫图：灰盒白模画面不能当首帧（会让模型照抄灰模），仅「场景背景 + 走位合成」通道可用。
 * - 尾帧：当前直连模型需支持首尾帧。
 */
export function SpatialBakeBindingPanel(props: Props) {
  const { renderPass, routeSupport } = props;
  const refVideoAllowed = routeSupport.supportsDirectRefVideo;
  const firstFrameAllowed = renderPass === "backdrop_composite";
  const endFrameAllowed = routeSupport.supportsFirstLast && renderPass === "backdrop_composite";

  const row = (
    testId: string,
    checked: boolean,
    allowed: boolean,
    onChange: (v: boolean) => void,
    label: string,
    hint: string | null,
  ) => (
    <div className="flex flex-col gap-0.5">
      <label
        className={`flex items-center gap-2 ${allowed ? "cursor-pointer" : "cursor-not-allowed opacity-60"}`}
      >
        <input
          type="checkbox"
          data-testid={testId}
          checked={allowed && checked}
          disabled={!allowed}
          onChange={(e) => onChange(e.target.checked)}
          className="accent-[var(--accent-primary)]"
        />
        <span>{label}</span>
      </label>
      {hint && <span className="pl-5 text-[10px] leading-snug text-[var(--text-muted)]">{hint}</span>}
    </div>
  );

  return (
    <div
      data-testid="spatial-bake-binding-panel"
      className="rounded-lg bg-[var(--bg-inset)] border border-[var(--border-subtle)] p-2.5 flex flex-col gap-1.5"
    >
      <span className="font-medium text-[var(--text-secondary)]">选择本镜生成输入（可选）</span>
      <span
        data-testid="spatial-active-video-route"
        className="inline-flex items-start gap-1 text-[10px] text-[var(--text-muted)]"
      >
        <Info className="w-3 h-3 mt-px shrink-0" />
        <span>直连配置 · {routeSupport.providerLabel}</span>
      </span>
      <p className="text-[10px] text-[var(--text-muted)]">
        选运镜视频或尾帧会切换到付费视频计划，二选一，生成前仍需确认。未选时保留原计划。
        Flow 单镜包只带文字和选定图片，沙盘视频留在本地。请在网页核对首尾帧槽位和积分，网页不会自动改用 API。
      </p>
      {row(
        "spatial-bind-ref-video",
        props.bindReferenceVideo,
        refVideoAllowed,
        (checked) => {
          if (checked) props.onToggleBindEndFrame(false);
          props.onToggleBindRefVideo(checked);
        },
        "绑定为多参考运镜视频",
        refVideoAllowed
          ? "直连多参考模式可用预演视频。首尾帧模式需另选，最终输入见生成确认页。"
          : "当前接入方式不会发送沙盘视频。可先核对机位，再选择合适的首帧。实际输入见生成确认页。",
      )}
      {row(
        "spatial-bind-first-frame",
        props.bindFirstFrameTake,
        firstFrameAllowed,
        props.onToggleBindFirstFrame,
        props.hasRealFirstFrame
          ? "允许构图试验（追加候选，保留已选首帧）"
          : "允许构图试验（用占位图作视频首帧）",
        firstFrameAllowed
          ? "仅验证机位、遮挡和走位。占位图不能代表演员外貌。生成仍需单独确认，可能收费；制作成片请换用真实首帧。"
          : "灰盒/深度画面不宜作首帧；切换到「场景背景 + 走位合成」通道后可用。",
      )}
      {row(
        "spatial-bind-end-frame",
        props.bindEndFrame,
        endFrameAllowed,
        (checked) => {
          if (checked) props.onToggleBindRefVideo(false);
          props.onToggleBindEndFrame(checked);
        },
        "绑定为目标尾帧图",
        endFrameAllowed
          ? null
          : !routeSupport.supportsFirstLast
            ? "尚未确认当前直连配置能接收首尾帧。"
            : "仅「场景背景 + 走位合成」通道可作为尾帧。",
      )}
    </div>
  );
}
