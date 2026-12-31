import { useState } from "react";
import type { DesktopResponse, HandoffFormat, Snapshot } from "../app/contracts";
import { isRetimed, TICKS_PER_AUDIO_SAMPLE, ticksPerFrame, type RenderPlan } from "../timeline";

type Props = {
  plan: RenderPlan;
  snapshot: Snapshot;
  blockedSubtitles: boolean;
  blockedOverlay: boolean;
  overlayStale?: boolean;
  busy: boolean;
  receipt?: Extract<DesktopResponse, { kind: "handoff" }>;
  onExport(format: HandoffFormat): void;
};

const formatLabels: Record<HandoffFormat, string> = {
  otio: "普通 OTIO",
  kdenlive: "Kdenlive 精确兼容",
  all: "多 NLE 预烘焙全套包",
  fcpxml: "Final Cut / DaVinci FCPXML",
  premiere: "Premiere Pro XML",
  jianying: "剪映本地草稿",
};

/** Static impossibility only. Actual stream formats, PCM and storage are
 * authoritative in the selected Worker export, never guessed in the renderer. */
function blocked(props: Props, format: HandoffFormat): string | undefined {
  const { plan } = props;
  if (!plan.totalFrames) return "请先采用至少一个视频镜头。";
  if (format !== "otio" && format !== "kdenlive") {
    if (props.overlayStale) return "V2 叠加记录待重新绑定，无法导出交付包。";
    return undefined;
  }
  if (plan.videoSpans.some(s=>s.lockedSource)) return "局部保声换画请改选多格式预烘焙包，以免接收端换用候选原声。";
  if (props.blockedSubtitles) {
    return "当前字幕或字幕时序需保留，不支持此可编辑交付。核对字幕后，可导出成片 MP4，或使用本页「多语言可移植交付（字幕与代表音轨分开）」，获取视频母版、各语种 SRT/ASS 和已有独立 WAV 音轨；这是文件交付，不是可编辑原剪辑工程。";
  }
  if (props.blockedOverlay) return "V2 叠加需保留，不支持此可编辑交付。";
  if (plan.transitions.length || plan.videoSpans.some((span) => isRetimed(span.retime))) return "不支持叠化、变速或定格交接。";
  if (plan.dialogueDucking || plan.audioSpans.some((s) => s.gain !== 1 || (s.pan ?? 0) !== 0)) {
    return "不支持音轨静音、对白优先、非单位增益或声道平衡的可编辑交接；可使用成片 MP4，或有字幕时使用本页多语言可移植交付。";
  }
  if (plan.audioMode === "mixed" && plan.videoSpans.some((span) => span.nativeAudio)) return "当前画面有参与原声的混音，不支持交接；不会自动静音。";
  if (format === "kdenlive") {
    if (plan.audioMode === "native") return "兼容交付仅支持明确无参与原声的画面与独立声音。";
    if (plan.audioSpans.length && ticksPerFrame(plan.frameRate) % TICKS_PER_AUDIO_SAMPLE !== 0) {
      return "工程每帧的音频样本数不是整数，不支持整轨兼容交付。";
    }
  }
  return undefined;
}

const mb = (bytes: number) => `${(bytes / 1_000_000).toFixed(1)} MB`;

export function HandoffPanel(props: Props) {
  const [format, setFormat] = useState<HandoffFormat>("otio");
  const reason = blocked(props, format);
  const receipt = props.receipt;

  const describeReceipt = (r: NonNullable<Props["receipt"]>) => {
    if ("proxyCount" in r.result) {
      const stemCount = "stemCount" in r.result ? r.result.stemCount : 0;
      const stemBytes = "stemBytes" in r.result ? r.result.stemBytes : 0;
      return `${r.result.proxyCount} 个画面代理 · ${stemCount} 个整轨声音 · 原素材 ${mb(r.result.originalMediaBytes)} · 代理和整轨 ${mb(r.result.proxyBytes + stemBytes)}`;
    }
    const bakedNote = "baked" in r.result && r.result.baked ? ` · 已本地预烘焙（${r.result.bakedEffects?.join("、")}）` : "";
    return `${r.result.mediaCount} 个原始素材${bakedNote}`;
  };

  return (
    <details className="panel qc-panel">
      <summary>可编辑交付（OTIO）</summary>
      <label className="field">
        交付格式
        <select aria-label="可编辑交付格式" disabled={props.busy} value={format} onChange={(e) => setFormat(e.target.value as HandoffFormat)}>
          <option value="otio">普通 OTIO（原片段）</option>
          <option value="kdenlive">Kdenlive 精确兼容（整轨音频）</option>
          <option value="all">全套多 NLE 预烘焙包（OTIO + FCPXML + Premiere + 剪映）</option>
          <option value="fcpxml">Final Cut / DaVinci (.fcpxml · 预烘焙兼容)</option>
          <option value="premiere">Premiere Pro (.premiere.xml · 预烘焙兼容)</option>
          <option value="jianying">剪映本地草稿 (draft_content.json · 预烘焙兼容)</option>
        </select>
      </label>
      {format === "otio" ? (
        <p className="hint">仅支持可表达的简单剪切和音轨；不含 3D、字幕、特效、叠化、V2、变速定格或混音转换。本交付包的接收客户端未验证。</p>
      ) : format === "kdenlive" ? (
        <>
          <p className="hint">保留原始 OTIO 与素材。无损画面代理只包含已选区间，不能直接向外延长；独立声音按整轨交接，原片段仍在原包。实际兼容性在导出时核验。</p>
          <p className="hint">
            仅同画幅、同 CFR、无音轨的画面硬切；48kHz 双声道 WAV PCM 或 24kHz 单声道 s16 配音按现有 48kHz 双声道规范化裁切。额外约 23.04 MB/轨/分钟，另有无损画面代理。Kdenlive 26.12 已验证有限合成样本，不保证任意浮点音频的接收端位级一致。26.12.0 重开项目后混音器可能误显示为未静音；本工程仍须在接收端试听或渲染核对。
          </p>
        </>
      ) : (
        <p className="hint">
          叠化、变速、混音、保声换画、V2 或字幕将预烘焙为整片，原始素材另存。剪映草稿不再叠加已烧入的字幕。SRT 仅供校对。客户端重开、编辑与导出需另行核对。
        </p>
      )}
      {reason && (
        <p className="hint" data-testid="handoff-block-reason">
          {reason}
        </p>
      )}
      <button disabled={props.busy || !!reason} onClick={() => props.onExport(format)}>
        导出可编辑素材包
      </button>
      {receipt && (
        <p className="tabular" data-testid="handoff-result" data-format={receipt.format} data-directory={receipt.result.directory}>
          {formatLabels[receipt.format] ?? receipt.format} · 修订 {receipt.revision}
          {receipt.revision !== props.snapshot.revision || (receipt.episodeId !== undefined && receipt.episodeId !== props.snapshot.production.activeEpisodeId)
            ? "（历史版本）"
            : ""}{" "}
          · {describeReceipt(receipt)} · {receipt.result.directory} · {receipt.format === "kdenlive" ? "需在接收端核对" : "客户端未验证"}
        </p>
      )}
    </details>
  );
}
