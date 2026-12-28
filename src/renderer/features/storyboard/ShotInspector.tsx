import { ContactActionPreview } from "../spatial-stage/ContactActionPreview";
import { ActiveTakeRepair } from "./ActiveTakeRepair";
import { useState } from "react";
import { ArrowDown, ArrowUp, Plus, Sparkles, Trash2, Video } from "lucide-react";
import { evaluateShotSpeechStatus } from "@shared/media-selection";
import type { Asset, CameraMove, Scene, Shot, ShotScale, Take } from "@shared/types/domain";
import { ConfirmInlineAction } from "../../components/ui/ConfirmInlineAction";
import { SlidingSegmentedControl } from "../../components/ui/SlidingSegmentedControl";
import { useAiGenerationStore } from "../../store/useAiGenerationStore";
import { useStudioStore } from "../../store/useStudioStore";
import { SeamActionPreview } from "./SeamActionPreview";
import { ShotActionPolishBox } from "./ShotActionPolishBox";
import { ShotAdvancedPromptBox } from "./ShotAdvancedPromptBox";
import { ShotContinuityControls } from "./ShotContinuityControls";
import { ShotEntityBindingBar } from "./ShotEntityBindingBar";
import { ShotSpeakerWarning } from "./ShotSpeakerWarning";
import { ShotSpeechControlCard } from "./ShotSpeechControlCard";
import { ShotV3ActionsPanel } from "./ShotV3ActionsPanel";

const SCALES: ShotScale[] = ["远景", "全景", "中景", "近景", "特写"];
const MOVES: CameraMove[] = ["固定", "缓推", "缓拉", "横摇", "跟拍", "微摇"];
const DURATIONS = ["3", "5", "8", "12", "15"] as const;

export function ShotInspector(props: {
  currentShot: Shot | null;
  shotIndex: number;
  epScene: Scene | undefined;
  epShotsCount: number;
  castAssets: Asset[];
  speechTake: Take | null;
  rawSpeechTake?: Take | null;
  speechTakes?: Take[];
  speechSrc: string | null;
  speechPreviewRef?: React.RefObject<HTMLAudioElement | null>;
  onResizeWidthDelta?: (deltaPx: number) => void;
}) {
  const {
    currentShot,
    shotIndex,
    epScene,
    epShotsCount,
    castAssets,
    speechTake,
    rawSpeechTake,
    speechTakes = [],
    speechSrc,
  } = props;
  const workspace = useStudioStore((s) => s.workspace);
  const createShot = useStudioStore((s) => s.createShot);
  const moveShot = useStudioStore((s) => s.moveShot);
  const deleteShot = useStudioStore((s) => s.deleteShot);
  const editShot = useStudioStore((s) => s.editShot);
  const openGenerationConfirm = useAiGenerationStore((s) => s.openGenerationConfirm);

  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [toolboxOpen, setToolboxOpen] = useState(false);

  function toggleShotAsset(asset: Asset) {
    if (!currentShot) return;
    const exists = currentShot.characterAssetIds.includes(asset.id);
    const next = exists
      ? currentShot.characterAssetIds.filter((id) => id !== asset.id)
      : [...currentShot.characterAssetIds, asset.id];
    const shouldAutoSpeaker =
      !exists &&
      asset.kind === "character" &&
      Boolean(currentShot.dialogue.trim()) &&
      (!currentShot.speaker.trim() || currentShot.speakerStatus === "unconfirmed");
    editShot({
      shotId: currentShot.id,
      characterAssetIds: next,
      ...(shouldAutoSpeaker
        ? { speaker: asset.name, speakerAssetId: asset.id, speakerStatus: "confirmed" as const }
        : {}),
    });
  }

  function handleSpeakerChange(nextSpeaker: string) {
    if (!currentShot) return;
    const trimmed = nextSpeaker.trim();
    const matchedChar = castAssets.find(
      (a) => a.kind === "character" && a.name.trim() === trimmed,
    );
    const needBind = matchedChar && !currentShot.characterAssetIds.includes(matchedChar.id);
    editShot({
      shotId: currentShot.id,
      speaker: nextSpeaker,
      speakerAssetId: matchedChar?.id ?? null,
      speakerStatus: !currentShot.dialogue.trim()
        ? trimmed
          ? "confirmed"
          : "none"
        : trimmed
          ? "confirmed"
          : "unconfirmed",
      ...(needBind ? { characterAssetIds: [...currentShot.characterAssetIds, matchedChar.id] } : {}),
    });
  }

  function handleDialogueChange(nextDialogue: string) {
    if (!currentShot) return;
    const shouldSyncSub = !currentShot.subtitle.trim() || currentShot.subtitle === currentShot.dialogue;
    const hasSp = Boolean(currentShot.speaker.trim() || currentShot.speakerAssetId);
    const nextSpeakerStatus = hasSp ? "confirmed" : nextDialogue.trim() ? "unconfirmed" : "none";
    editShot({
      shotId: currentShot.id,
      dialogue: nextDialogue,
      speakerStatus: nextSpeakerStatus,
      ...(shouldSyncSub ? { subtitle: nextDialogue } : {}),
    });
  }

  const measuredSpeechSec = speechTake?.durationSec ?? null;
  const statusTake = rawSpeechTake ?? speechTake;
  const speechStatus = currentShot
    ? evaluateShotSpeechStatus(currentShot, statusTake ? [statusTake] : [], castAssets)
    : null;
  const dialogueEstSec = currentShot?.dialogue.trim()
    ? Math.min(15, Math.max(2, Math.ceil(currentShot.dialogue.replace(/\s+/g, "").length / 4.5)))
    : 0;
  const recommendedFitSec = measuredSpeechSec
    ? Math.min(15, Number(Math.max(1, Math.ceil(measuredSpeechSec * 2) / 2).toFixed(1)))
    : null;
  const needsSpeakerConfirm = Boolean(
    currentShot &&
      (currentShot.speakerStatus === "unconfirmed" ||
        (currentShot.dialogue.trim() && !currentShot.speaker.trim())),
  );
  const characterAssets = castAssets.filter((a) => a.kind === "character");
  const hasUnlinkedCustomSpeaker = Boolean(
    currentShot &&
      !needsSpeakerConfirm &&
      currentShot.dialogue.trim() &&
      currentShot.speaker.trim() &&
      currentShot.speaker.trim() !== "旁白" &&
      characterAssets.length > 0 &&
      !characterAssets.some((c) => c.name.trim() === currentShot.speaker.trim()),
  );
  const isFirst = shotIndex <= 0;
  const isLast = shotIndex >= epShotsCount - 1;
  const [resizeStartX, setResizeStartX] = useState<number | null>(null);

  return (
    <aside className="relative bg-[var(--bg-surface)] border-l border-[var(--border-subtle)] flex flex-col min-h-0 overflow-hidden">
      {props.onResizeWidthDelta && (
        <div
          role="separator"
          aria-orientation="vertical"
          data-testid="shot-inspector-resizer"
          title="左右拖拽调节检查器宽度 (280px–460px)"
          onPointerDown={(e) => {
            e.currentTarget.setPointerCapture(e.pointerId);
            setResizeStartX(e.clientX);
          }}
          onPointerMove={(e) => {
            if (resizeStartX === null || !props.onResizeWidthDelta) return;
            const dx = resizeStartX - e.clientX;
            if (Math.abs(dx) >= 2) {
              setResizeStartX(e.clientX);
              props.onResizeWidthDelta(dx);
            }
          }}
          onPointerUp={(e) => {
            setResizeStartX(null);
            if (e.currentTarget.hasPointerCapture(e.pointerId)) {
              e.currentTarget.releasePointerCapture(e.pointerId);
            }
          }}
          className="hidden lg:block absolute top-0 bottom-0 left-0 w-1.5 cursor-col-resize hover:bg-[var(--accent-primary)]/40 z-20"
        />
      )}
      <div className="h-10 px-3.5 border-b border-[var(--border-subtle)] flex items-center justify-between gap-1.5 shrink-0">
        <span
          key={currentShot?.id ?? "none"}
          className="aivora-panel-swap text-[12px] font-semibold text-[var(--text-primary)] truncate"
        >
          {currentShot?.title ?? "镜头属性"}
        </span>
        {currentShot && epScene && (
          <div className="flex items-center gap-0.5 shrink-0">
            <button
              type="button"
              data-testid="insert-shot-before-btn"
              onClick={() => void createShot(epScene.id, currentShot.id)}
              className="aivora-pressable p-1 rounded-md hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer"
              title="在当前镜前插入一镜"
            >
              <Plus className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              data-testid="move-shot-up-btn"
              disabled={isFirst}
              onClick={() => void moveShot(currentShot.id, "up")}
              className="aivora-pressable p-1 rounded-md hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer disabled:opacity-30 disabled:cursor-not-allowed"
              title={isFirst ? "已是第一镜" : "上移当前镜头"}
            >
              <ArrowUp className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              data-testid="move-shot-down-btn"
              disabled={isLast}
              onClick={() => void moveShot(currentShot.id, "down")}
              className="aivora-pressable p-1 rounded-md hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer disabled:opacity-30 disabled:cursor-not-allowed"
              title={isLast ? "已是最后一镜" : "下移当前镜头"}
            >
              <ArrowDown className="w-3.5 h-3.5" />
            </button>
            {epShotsCount > 1 && (
              <ConfirmInlineAction
                key={currentShot.id}
                testId="delete-shot-btn"
                confirmLabel="确认删镜"
                title="删除当前镜头"
                onConfirm={() => deleteShot(currentShot.id)}
                className="p-1 rounded-md hover:bg-[var(--accent-danger-soft)] text-[var(--accent-danger-text)] cursor-pointer"
              >
                <Trash2 className="w-3.5 h-3.5" />
              </ConfirmInlineAction>
            )}
          </div>
        )}
      </div>

      {currentShot && (
        <div className="panel-scroll flex-1 p-3.5 flex flex-col gap-3">
          <div className="flex flex-col gap-1">
            <label className="text-[11px] text-[var(--text-secondary)]">画面描述</label>
            <textarea
              data-testid="shot-prompt-input"
              className="input-field resize-none h-20 text-[12px]"
              value={currentShot.visualPrompt}
              onChange={(e) => editShot({ shotId: currentShot.id, visualPrompt: e.target.value })}
              placeholder="描述画面主体、动作、构图与光影……"
            />
            <SeamActionPreview shotId={currentShot.id} />
          </div>

          {workspace && <ActiveTakeRepair key={"repair-" + currentShot.id} workspace={workspace} shot={currentShot} />}
          {workspace && <ContactActionPreview key={"contact-" + currentShot.id} workspace={workspace} shot={currentShot} />}
          <ShotActionPolishBox currentShot={currentShot} />

          <ShotEntityBindingBar
            shot={currentShot}
            scene={epScene}
            assets={workspace?.assets ?? castAssets}
            onToggleCharacterOrScene={toggleShotAsset}
            onInsertMention={(token) => {
              const cur = currentShot.visualPrompt;
              const sep = cur && !/[\s，。；、]$/.test(cur) ? " " : "";
              void editShot({ shotId: currentShot.id, visualPrompt: `${cur}${sep}${token}` });
            }}
          />

          <div className="grid grid-cols-[88px_minmax(0,1fr)] gap-1.5 items-start">
            <div className="flex flex-col gap-1">
              <label className="text-[11px] text-[var(--text-secondary)]">说话人</label>
              <input
                list="aivora-character-speakers"
                className="input-field h-8 px-2 text-[11px]"
                value={currentShot.speaker}
                placeholder="角色名"
                onChange={(e) => handleSpeakerChange(e.target.value)}
              />
              {characterAssets.length > 0 && (
                <datalist id="aivora-character-speakers">
                  {characterAssets.map((c) => (
                    <option key={c.id} value={c.name} />
                  ))}
                </datalist>
              )}
            </div>
            <div className="flex flex-col gap-1">
              <label className="text-[11px] text-[var(--text-secondary)]">本镜台词</label>
              <textarea
                rows={currentShot.dialogue.length > 22 ? 2 : 1}
                className="input-field min-h-8 py-1.5 px-2 text-[11px] resize-y"
                value={currentShot.dialogue}
                placeholder="输入对白，自动同步字幕"
                onChange={(e) => handleDialogueChange(e.target.value)}
              />
            </div>
          </div>

          <ShotSpeakerWarning
            currentShot={currentShot}
            characterAssets={characterAssets}
            needsSpeakerConfirm={needsSpeakerConfirm}
            hasUnlinkedCustomSpeaker={hasUnlinkedCustomSpeaker}
            onSelectSpeaker={handleSpeakerChange}
          />

          <ShotSpeechControlCard
            currentShot={currentShot}
            speechTake={speechTake}
            speechTakes={speechTakes}
            speechSrc={speechSrc}
            speechStatus={speechStatus}
            measuredSpeechSec={measuredSpeechSec}
            recommendedFitSec={recommendedFitSec}
            speechPreviewRef={props.speechPreviewRef}
          />

          <div className="flex flex-col gap-1.5">
            <label className="text-[11px] text-[var(--text-secondary)]">景别与运镜</label>
            <SlidingSegmentedControl
              ariaLabel="镜头景别"
              size="sm"
              tone="surface"
              fullWidth
              value={currentShot.scale}
              onChange={(sc) => editShot({ shotId: currentShot.id, scale: sc })}
              buttonClassName="px-1"
              options={SCALES.map((sc) => ({
                id: sc,
                content: () => <span>{sc}</span>,
              }))}
            />
            <SlidingSegmentedControl
              ariaLabel="镜头运镜"
              size="sm"
              tone="surface"
              fullWidth
              value={currentShot.cameraMove}
              onChange={(mv) => editShot({ shotId: currentShot.id, cameraMove: mv })}
              buttonClassName="px-1"
              options={MOVES.map((mv) => ({
                id: mv,
                content: () => <span>{mv}</span>,
              }))}
            />
          </div>

          <div className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between gap-2">
              <label className="text-[11px] text-[var(--text-secondary)] tabular-nums">
                时长（当前 {currentShot.durationSec}s）
              </label>
              <input
                type="number"
                step={0.5}
                min={0.5}
                max={30}
                aria-label="自定义镜头秒数"
                value={currentShot.durationSec}
                onChange={(e) => {
                  const v = Number(e.target.value);
                  if (Number.isFinite(v) && v >= 0.5 && v <= 30) {
                    void editShot({ shotId: currentShot.id, durationSec: Number(v.toFixed(1)) });
                  }
                }}
                className="aivora-input w-16 !py-0.5 !px-1.5 !text-[11px] tabular-nums text-right"
              />
            </div>
            <SlidingSegmentedControl
              ariaLabel="镜头时长预设"
              size="sm"
              tone="surface"
              fullWidth
              value={String(currentShot.durationSec)}
              onChange={(sec) => editShot({ shotId: currentShot.id, durationSec: Number(sec) })}
              options={DURATIONS.map((sec) => ({
                id: sec,
                content: () => <span className="tabular-nums">{sec}s</span>,
              }))}
            />
            {!measuredSpeechSec && dialogueEstSec > currentShot.durationSec && (
              <div className="aivora-attention-in flex items-center justify-between gap-2 pt-0.5 text-[11px] text-[var(--accent-amber-text)] tabular-nums">
                <span>台词约需 {dialogueEstSec}s，建议适当拉长</span>
                <button
                  type="button"
                  onClick={() => editShot({ shotId: currentShot.id, durationSec: dialogueEstSec })}
                  className="aivora-pressable px-2 py-0.5 rounded-md bg-[var(--accent-amber-soft)] border border-[var(--accent-amber-border)] text-[var(--accent-amber-ink)] shrink-0 cursor-pointer font-medium"
                >
                  贴合 {dialogueEstSec}s
                </button>
              </div>
            )}
          </div>

          <div className="grid grid-cols-2 gap-2 pt-0.5">
            <button
              type="button"
              data-testid="btn-generate-image"
              className="btn-secondary"
              onClick={() => void openGenerationConfirm(currentShot.id, "image")}
            >
              <Sparkles className="w-3.5 h-3.5 text-[var(--accent-primary-text)]" />
              <span>AI 生首帧</span>
            </button>
            <button
              type="button"
              data-testid="btn-generate-video"
              className="btn-primary"
              onClick={() => void openGenerationConfirm(currentShot.id, "video")}
            >
              <Video className="w-3.5 h-3.5" />
              <span>AI 生视频</span>
            </button>
          </div>

          <ShotContinuityControls key={currentShot.id} currentShot={currentShot} shotIndex={shotIndex} />
          {workspace && (
            <div className="border-t border-[var(--border-subtle)] pt-2 flex flex-col gap-1.5">
              <button
                type="button"
                data-testid="toggle-v3-toolbox"
                onClick={() => setToolboxOpen((v) => !v)}
                className="aivora-pressable w-full flex items-center justify-between text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer py-0.5"
              >
                <span className="inline-flex items-center gap-1.5 font-medium">
                  <Sparkles className="w-3.5 h-3.5 text-[var(--accent-primary-text)]" />
                  <span>精修 · 质检 · 局部重绘工具箱</span>
                </span>
                <span className="text-[10px] text-[var(--text-muted)]">{toolboxOpen ? "收起" : "展开"}</span>
              </button>
              {toolboxOpen && <ShotV3ActionsPanel workspace={workspace} shot={currentShot} />}
            </div>
          )}
          <ShotAdvancedPromptBox currentShot={currentShot} open={advancedOpen} onToggle={() => setAdvancedOpen((v) => !v)} />
        </div>
      )}
    </aside>
  );
}
