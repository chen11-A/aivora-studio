import { audienceLabels } from "@shared/audience-cues";
import { Check, Copy, Plus, Sparkles, Trash2 } from "lucide-react";
import {
  MOTION_AMPLITUDE_LABELS,
  PERFORMANCE_PROFILE_META,
  type MotionAmplitude,
  type PerformanceProfile,
  type ShotPerformanceBeat,
  type ShotPerformanceSheet,
} from "@shared/types/performance-sheet";

const PROFILES: PerformanceProfile[] = ["standard", "micro_closeup", "action_sequence"];
const AMPLITUDES: MotionAmplitude[] = ["restrained", "moderate", "expressive"];

export function PerformanceProfileStrip(props: {
  selectedProfile: PerformanceProfile;
  recommendedProfile: PerformanceProfile;
  onSelect: (profile: PerformanceProfile) => void;
}) {
  const { selectedProfile, recommendedProfile, onSelect } = props;
  return (
    <div className="flex items-center gap-1 flex-wrap" data-testid="perf-profile-strip">
      {PROFILES.map((p) => {
        const meta = PERFORMANCE_PROFILE_META[p];
        const active = selectedProfile === p;
        const isRec = recommendedProfile === p;
        return (
          <button
            key={p}
            type="button"
            data-testid={`perf-profile-btn-${p}`}
            onClick={() => onSelect(p)}
            title={meta.hint}
            className={`aivora-pressable px-2 py-0.5 rounded-md text-[10px] border cursor-pointer ${
              active
                ? "bg-[var(--accent-primary-soft)] border-[var(--accent-primary-border)] text-[var(--accent-primary-text)] font-medium"
                : "bg-[var(--bg-surface)] border-[var(--border-subtle)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
            }`}
          >
            {meta.label}
            {isRec ? " · 推荐" : ""}
          </button>
        );
      })}
    </div>
  );
}

export function ShotPerformanceSheetFields(props: {
  draft: ShotPerformanceSheet;
  copiedMode?: string | null;
  onUpdateDraft: (patch: Partial<ShotPerformanceSheet>) => void;
  onUpdateBeat: (index: number, patch: Partial<ShotPerformanceBeat>) => void;
  onAddBeat: () => void;
  onRemoveBeat: (index: number) => void;
  onGenerateEndFrame?: () => void;
  onCopyEndFramePrompt?: () => void;
}) {
  const {
    draft,
    copiedMode,
    onUpdateDraft,
    onUpdateBeat,
    onAddBeat,
    onRemoveBeat,
    onGenerateEndFrame,
    onCopyEndFramePrompt,
  } = props;
  const activeProfile: PerformanceProfile = draft.profile ?? "standard";
  const activeAmp: MotionAmplitude =
    draft.amplitude ?? PERFORMANCE_PROFILE_META[activeProfile].defaultAmplitude;

  return (
    <>
      {draft.technique && <div className="text-xs space-y-1">
        <p>本镜技法 · {draft.technique.instruction}</p>
        <p>空间复核 · {draft.technique.spatialCheck}</p>
        <button type="button" className="btn-secondary" onClick={() => onUpdateDraft({ technique: undefined })}>
          解除技法关联并保留现有节拍
        </button>
      </div>}
      <div className="grid grid-cols-2 gap-1.5 rounded-lg bg-[var(--bg-surface)] border border-[var(--border-subtle)] p-1.5">
        <label className="flex flex-col gap-0.5">
          <span className="text-[10px] font-medium text-[var(--text-secondary)]">表演档位</span>
          <select
            data-testid="perf-profile-select"
            value={activeProfile}
            onChange={(e) => {
              const nextProfile = e.target.value as PerformanceProfile;
              onUpdateDraft({
                profile: nextProfile,
                amplitude: PERFORMANCE_PROFILE_META[nextProfile].defaultAmplitude,
              });
            }}
            className="input-field h-7 py-0 px-1.5 text-[11px]"
          >
            {PROFILES.map((p) => (
              <option key={p} value={p}>
                {PERFORMANCE_PROFILE_META[p].label}
              </option>
            ))}
          </select>
        </label>
        <label className="flex flex-col gap-0.5">
          <span className="text-[10px] font-medium text-[var(--text-secondary)]">动作幅度上限</span>
          <select
            data-testid="perf-amplitude-select"
            value={activeAmp}
            onChange={(e) => onUpdateDraft({ amplitude: e.target.value as MotionAmplitude })}
            className="input-field h-7 py-0 px-1.5 text-[11px]"
          >
            {AMPLITUDES.map((a) => (
              <option key={a} value={a}>
                {MOTION_AMPLITUDE_LABELS[a]}
              </option>
            ))}
          </select>
        </label>
      </div>

      <label className="flex flex-col gap-0.5">
        <span className="text-[10px] font-medium text-[var(--text-secondary)]">1. 表演意图</span>
        <textarea
          data-testid="perf-intent-input"
          rows={2}
          value={draft.intent}
          onChange={(e) => onUpdateDraft({ intent: e.target.value })}
          className="input-field px-2 py-1 text-[11px] leading-snug resize-y"
          placeholder="观众通过可见动作感受到什么心理或事件推进"
        />
      </label>

      <label className="flex flex-col gap-0.5">
        <span className="text-[10px] font-medium text-[var(--text-secondary)]">2. 开场状态</span>
        <textarea
          data-testid="perf-opening-input"
          rows={2}
          value={draft.openingState}
          onChange={(e) => onUpdateDraft({ openingState: e.target.value })}
          className="input-field px-2 py-1 text-[11px] leading-snug resize-y"
          placeholder="开拍瞬间人物姿态、朝向、手部与道具位置"
        />
      </label>

      <div className="flex flex-col gap-1">
        <div className="flex items-center justify-between gap-2">
          <span className="text-[10px] font-medium text-[var(--text-secondary)]">
            3. 顺序动作节拍（先局部/留白 → 主体 → 滞后跟随）
          </span>
          <button
            type="button"
            onClick={onAddBeat}
            className="text-[10px] text-[var(--accent-primary-text)] hover:underline inline-flex items-center gap-0.5 cursor-pointer whitespace-nowrap shrink-0"
          >
            <Plus className="w-3 h-3 shrink-0" />
            加一拍
          </button>
        </div>
        {draft.beats.map((beat, idx) => (
          <div key={idx} className="flex items-start gap-1">
            <input
              type="text"
              value={beat.timeRange ?? ""}
              onChange={(e) => onUpdateBeat(idx, { timeRange: e.target.value })}
              placeholder={`拍${idx + 1}`}
              className="input-field w-20 h-7 px-1.5 text-[10px] tabular-nums shrink-0"
            />
            <textarea
              rows={2}
              value={beat.action}
              onChange={(e) => onUpdateBeat(idx, { action: e.target.value })}
              className="input-field flex-1 px-2 py-1 text-[11px] leading-snug resize-y"
              placeholder="写能看见的动作变化、先后因果与停顿留白"
            />
            {draft.beats.length > 1 && (
              <button
                type="button"
                aria-label="删除此拍"
                onClick={() => onRemoveBeat(idx)}
                className="p-1 text-[var(--text-muted)] hover:text-[var(--accent-danger-text)] cursor-pointer"
              >
                <Trash2 className="w-3 h-3" />
              </button>
            )}
          </div>
        ))}
      </div>

      <fieldset className="space-y-1 text-xs">
        <legend>本镜给观众的信息 · 保存进下方守恒约束</legend>
        {audienceLabels.map((key, i) => {
          const prefix = key + "：";
          const index = draft.keepConstraints.findIndex(k => k.trimStart().startsWith(prefix));
          return <label className="block" key={key}>{key}
            <input className="input-field w-full" maxLength={180}
              placeholder={["信从旧书中抽出", "署名内容", "「林静」"][i]}
              value={index < 0 ? "" : draft.keepConstraints[index]!.trimStart().slice(prefix.length)}
              onChange={e => {
                const keepConstraints = [...draft.keepConstraints];
                const value = e.target.value;
                if (index >= 0) keepConstraints.splice(index, 1);
                if (value) keepConstraints.splice(index < 0 ? keepConstraints.length : index, 0, prefix + value);
                onUpdateDraft({ keepConstraints });
              }} />
          </label>;
        })}
        <p>随表演单发给视频模型。禁止提前项用「」标出需拦截的原词。请同时核对画面文字、字幕、对白和原声，剧情不会自动改写。</p>
      </fieldset>
      <label className="flex flex-col gap-0.5">
        <span className="text-[10px] font-medium text-[var(--text-secondary)]">
          4a. 必须保持（每行一条：固定机位、对焦锁眼、闭口、主光连续等）
        </span>
        <textarea
          data-testid="perf-keep-input"
          rows={2}
          value={draft.keepConstraints.join("\n")}
          onChange={(e) =>
            onUpdateDraft({
              keepConstraints: e.target.value.split(/\r?\n/),
            })
          }
          className="input-field px-2 py-1 text-[11px] leading-snug resize-y"
        />
      </label>

      <div className="flex flex-col gap-1">
        <div className="flex items-center justify-between gap-1.5 flex-wrap">
          <span className="text-[10px] font-medium text-[var(--text-secondary)]">
            4b. 收镜状态（可直接驱动首尾帧目标尾帧）
          </span>
          <div className="flex items-center gap-1 shrink-0">
            {onCopyEndFramePrompt && (
              <button
                type="button"
                data-testid="btn-copy-end-frame-prompt"
                onClick={onCopyEndFramePrompt}
                className="aivora-pressable px-1.5 py-0.5 rounded bg-[var(--bg-surface)] hover:bg-[var(--bg-hover)] border border-[var(--border-subtle)] text-[10px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] inline-flex items-center gap-0.5 cursor-pointer"
                title="复制按当前收镜状态编译的目标尾帧生图提示词"
              >
                {copiedMode === "end-frame" ? <Check className="w-2.5 h-2.5" /> : <Copy className="w-2.5 h-2.5" />}
                <span>{copiedMode === "end-frame" ? "已复制" : "复制尾帧词"}</span>
              </button>
            )}
            {onGenerateEndFrame && (
              <button
                type="button"
                data-testid="btn-generate-end-frame-from-sheet"
                onClick={onGenerateEndFrame}
                className="aivora-pressable px-1.5 py-0.5 rounded bg-[var(--accent-primary-soft)] hover:bg-[var(--accent-primary)]/20 border border-[var(--accent-primary-border)] text-[10px] text-[var(--accent-primary-text)] font-medium inline-flex items-center gap-0.5 cursor-pointer"
                title="以首帧+锁定形象为参考，按收镜状态 AI 生成尾帧候选，选作尾帧后才切换模式"
              >
                <Sparkles className="w-2.5 h-2.5" />
                <span>AI 生尾帧</span>
              </button>
            )}
          </div>
        </div>
        <textarea
          data-testid="perf-ending-input"
          rows={2}
          value={draft.endingState}
          onChange={(e) => onUpdateDraft({ endingState: e.target.value })}
          className="input-field px-2 py-1 text-[11px] leading-snug resize-y"
          placeholder="结束瞬间人物姿态、视线或道具落点"
        />
      </div>
    </>
  );
}
