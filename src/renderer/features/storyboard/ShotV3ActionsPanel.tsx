import { RetakeWindowEditor } from "./RetakeWindowEditor";
import { RepairTriage } from "./RepairTriage";
import { ShotFrameReview } from "./ShotFrameReview";
import { FirstFrameCriticalPanel } from "./FirstFrameCriticalPanel";

import { AlertTriangle, AudioLines, Eye, Paintbrush, Palette, Scissors, Sparkles, Wand2 } from "lucide-react";

import { AuxiliaryApprovalCard } from "../editor/ExportV3ExtrasPanelApprovalCard";
import { MaskInpaintModal } from "./MaskInpaintModal";
import { useShotV3ActionsPanel } from "./useShotV3ActionsPanel";

export function ShotV3ActionsPanel(props: Parameters<typeof useShotV3ActionsPanel>[0]) {
  const model = useShotV3ActionsPanel(props);
  const {
    workspace, shot, editShot, omni, draft, busyKey, inpaintOpen, setInpaintOpen,
    reviewPlaybackOpen, setReviewPlaybackOpen, reviewApproval, setReviewApproval, syncPreview,
    setSyncPreview, retakeIn, setRetakeIn, retakeOut, setRetakeOut, visualKey, lintIssues, client,
    firstFrameTake, firstFrameUrl, visualTake, reviewVideoUrl, reviewWindow, activeReviewNote,
    runAction, handleVisualReview, prepareVisualReview, previewSync, confirmSync,
  } = model;

  return (
    <div className="rounded-xl bg-[var(--bg-inset)] border border-[var(--border-subtle)] p-2.5 flex flex-col gap-2 text-[11px]">
      <FirstFrameCriticalPanel workspace={workspace} shot={shot} />
      <div className="flex items-center justify-between gap-2">
        <span className="font-semibold text-[var(--text-primary)] inline-flex items-center gap-1">
          <Sparkles className="w-3.5 h-3.5 text-[var(--accent-primary-text)]" />
          v3 精修与质检工具箱
        </span>
        <label className="inline-flex items-center gap-1 text-[10px] text-[var(--text-secondary)] cursor-pointer">
          <input
            type="checkbox"
            data-testid="shot-draft-quality"
            aria-describedby="shot-draft-billing"
            checked={draft}
            onChange={(e) =>
              void editShot({
                shotId: shot.id,
                modelOverride: { ...(shot.modelOverride ?? {}), draftQuality: e.target.checked },
              })
            }
          />
          {omni ? "草稿 360p（取消勾选用 720p）" : "草稿快验（画质见提交前预览）"}
        </label>
      </div>

      <p id="shot-draft-billing" className="text-[10px] text-[var(--text-secondary)]">
        本地播放和导出预览不调用生成服务。在线生成草稿也可能计费，提交前请核对执行方和费用。
      </p>

      <ShotFrameReview workspace={workspace} shot={shot}
        onSelect={(start, end) => { setRetakeIn(start); setRetakeOut(end); }} />
      {reviewVideoUrl && (
        <div className="border-t border-[var(--border-subtle)] pt-2">
          <button
            type="button"
            className="btn-secondary !py-1 !px-2"
            onClick={() => setReviewPlaybackOpen((open) => !open)}
          >
            {reviewPlaybackOpen ? "收起动作复核" : "原速复核裁后源片"}
          </button>
          {reviewPlaybackOpen && (
            <div className="mt-1 space-y-1">
              <p className="text-[10px] text-[var(--text-secondary)]">
                原速检查关键动作（区间 {reviewWindow.trimInSec.toFixed(2)}–
                {reviewWindow.trimOutSec.toFixed(2)} 秒）；这是裁后的源片，调色和最终混音请在成片中复核。
              </p>
              <video
                key={`${shot.id}:${reviewVideoUrl}:${reviewWindow.trimInSec}:${reviewWindow.trimOutSec}`}
                controls
                preload="metadata"
                className="w-full rounded"
                src={reviewVideoUrl}
                onLoadedMetadata={(event) => {
                  event.currentTarget.currentTime = reviewWindow.trimInSec;
                }}
                onTimeUpdate={(event) => {
                  const video = event.currentTarget;
                  if (video.currentTime < reviewWindow.trimInSec) {
                    video.currentTime = reviewWindow.trimInSec;
                  }
                  if (video.currentTime >= reviewWindow.trimOutSec) {
                    video.pause();
                  }
                }}
              />
            </div>
          )}
        </div>
      )}

      {lintIssues.length > 0 && (
        <div className="rounded-md bg-[var(--accent-amber-soft)] border border-[var(--accent-amber-border)] px-2 py-1 text-[10px] text-[var(--accent-amber-text)] flex flex-col gap-0.5">
          {lintIssues.slice(0, 3).map((it, idx) => (
            <div key={idx} className="inline-flex items-start gap-1">
              <AlertTriangle className="w-3 h-3 shrink-0 mt-0.5" />
              <span>{it.message}</span>
            </div>
          ))}
        </div>
      )}

      <div className="grid grid-cols-2 gap-1.5">
        <button
          type="button"
          disabled={busyKey !== null}
          onClick={() => void handleVisualReview()}
          className="btn-secondary !py-1 !px-2 justify-start"
        >
          <Eye className="w-3 h-3 shrink-0" /> {busyKey === "vlm" ? "初筛中…" : "本地视觉初筛"}
        </button>
        <button
          type="button"
          disabled={busyKey !== null}
          onClick={() => void prepareVisualReview()}
          className="btn-secondary !py-1 !px-2 justify-start"
        >
          <Eye className="w-3 h-3 shrink-0" /> {busyKey === "prepare-vlm" ? "准备中…" : "联网视觉审片"}
        </button>
        <button
          type="button"
          disabled={busyKey !== null || !firstFrameUrl}
          onClick={() => setInpaintOpen(true)}
          className="btn-secondary !py-1 !px-2 justify-start"
        >
          <Paintbrush className="w-3 h-3 shrink-0" /> 蒙版局部重绘
        </button>
        <button
          type="button"
          disabled={busyKey !== null}
          onClick={() =>
            void runAction("cm", () =>
              client.applyColorMatch({ projectId: workspace.project.id, shotId: shot.id }),
            )
          }
          className="btn-secondary !py-1 !px-2 justify-start"
        >
          <Palette className="w-3 h-3 shrink-0" /> {busyKey === "cm" ? "校色中…" : "同场主镜校色"}
        </button>
        <button
          type="button"
          disabled={busyKey !== null}
          onClick={() =>
            void runAction("lip", () =>
              client.runLipSyncJob({ projectId: workspace.project.id, shotId: shot.id }),
            )
          }
          className="btn-secondary !py-1 !px-2 justify-start"
        >
          <Wand2 className="w-3 h-3 shrink-0" /> {busyKey === "lip" ? "同步中…" : "Lip-Sync 对口型"}
        </button>
        <button
          type="button"
          disabled={busyKey !== null}
          onClick={() =>
            void runAction("sts", () =>
              client.runStsVoiceSwap({ projectId: workspace.project.id, shotId: shot.id }),
            )
          }
          className="btn-secondary !py-1 !px-2 justify-start"
        >
          <AudioLines className="w-3 h-3 shrink-0" /> {busyKey === "sts" ? "换声中…" : "STS 原声换音色"}
        </button>
        <button
          type="button"
          disabled={busyKey !== null}
          onClick={() => void previewSync()}
          className="btn-secondary !py-1 !px-2 justify-start"
        >
          <AudioLines className="w-3 h-3 shrink-0" />{" "}
          {busyKey === "sync" ? "计算中…" : "预览本镜音频对齐"}
        </button>
      </div>

      {reviewApproval && (
        <div className="space-y-1.5">
          <p className="text-[10px] text-[var(--text-secondary)]">
            当前审片选版：
            {visualTake ? `${visualTake.id} · 摘要 ${visualTake.mediaSha256 ?? "未知"}` : "未知"}；
            当前选中首帧：
            {firstFrameTake
              ? `${firstFrameTake.id} · 摘要 ${firstFrameTake.mediaSha256 ?? "未知"}`
              : "无"}
            。首帧与上镜出帧仅用于本地初筛，实际上传内容以以下清单为准。
          </p>
          <p className="text-[10px] text-[var(--text-muted)]">
            本次不会直接发送 3D 场景或轨迹；服务是否实际理解所发送的抽帧仍需验证。
          </p>
          <p className="text-[11px]">
            {reviewApproval.observationOnly
              ? "独立看图。创作说明留在本机，画面里的文字仍会随图发送。"
              : "附带创作说明，结果仅供对照。"}
            <button type="button" className="btn-secondary ml-2"
              disabled={busyKey !== null || reviewApproval.key !== visualKey}
              onClick={() => { setReviewApproval(null); void prepareVisualReview(!reviewApproval.observationOnly); }}>
              {reviewApproval.observationOnly ? "带创作说明重新预览" : "改为独立看图并重新预览"}
            </button>
          </p>
          <AuxiliaryApprovalCard
            preview={reviewApproval.preview}
            disabled={busyKey !== null || reviewApproval.key !== visualKey}
            onCancel={() => setReviewApproval(null)}
            onConfirm={() => {
              const id = reviewApproval.preview.approvalId;
              setReviewApproval(null);
              void handleVisualReview(id, reviewApproval.observationOnly);
            }}
          />
        </div>
      )}

      {syncPreview && (
        <div className="border rounded-md p-2" role="status">
          有效对白 {syncPreview.speechDurationSec.toFixed(2)} 秒，改后需复核字幕、接缝和音量曲线。口型需另验。
          本镜时长 {syncPreview.oldDurationSec}s → {syncPreview.newDurationSec}s
          {syncPreview.autoTrimmedOutSec !== undefined
            ? `，出点 → ${syncPreview.autoTrimmedOutSec}s`
            : ""}
          <button
            type="button"
            disabled={busyKey !== null}
            onClick={() => void confirmSync()}
            className="btn-secondary ml-2"
          >
            确认对齐本镜
          </button>
          <button type="button" onClick={() => setSyncPreview(null)} className="btn-secondary ml-2">
            取消
          </button>
        </div>
      )}

      <div className="flex flex-wrap items-center gap-1.5 pt-1 border-t border-[var(--border-subtle)] text-[10px]">
        <Scissors className="w-3 h-3 text-[var(--text-muted)] shrink-0" />
        <span className="text-[var(--text-secondary)] shrink-0">局部补拍</span>
        <input
          type="number"
          step={0.000001}
          min={0}
          max={visualTake?.durationSec ?? undefined}
          value={retakeIn}
          onChange={(e) => setRetakeIn(Number(e.target.value))}
          className="aivora-input w-20 !py-0.5 !px-1 !text-[10px] tabular-nums"
        />
        <span>–</span>
        <input
          type="number"
          step={0.000001}
          min={0}
          max={visualTake?.durationSec ?? undefined}
          value={retakeOut}
          onChange={(e) => setRetakeOut(Number(e.target.value))}
          className="aivora-input w-20 !py-0.5 !px-1 !text-[10px] tabular-nums"
        />
        <span className="text-[var(--text-muted)]">s</span>
        <RetakeWindowEditor model={model}
          key={JSON.stringify([workspace.dirPath, workspace.project.id, shot.id, shot.updatedAt, visualTake?.id,
            workspace.shots.filter(s => s.episodeId === shot.episodeId)
              .map(s => [s.id, s.orderIndex, s.seamTransitionType, s.seamTransitionSec]),
            visualTake?.mediaSha256, retakeIn, retakeOut, workspace.takes.filter(t => t.shotId === shot.id &&
              t.kind === "video").map(t => [t.id, t.mediaSha256, t.rejected, t.candidateReview?.revision])])} />
      </div>

      <p>按原片秒数，含入点、不含出点。可从逐帧复核带入范围。支持恒定 24、25、30 帧/秒。
        可从本镜审过的版本或本地补片选原速窗口，仅加入候选。保留底片音轨，忽略补片声音，另在整场核对实际混音。</p>

      {activeReviewNote && (
        <div
          data-testid="shot-visual-review-card"
          className={`rounded-md border px-2 py-1.5 text-[10px] flex flex-col gap-1 ${
            activeReviewNote.stale
              ? "bg-[var(--accent-amber-soft)] border-[var(--accent-amber-border)] text-[var(--accent-amber-ink)]"
              : "bg-[var(--bg-surface)] border-[var(--border-subtle)] text-[var(--text-secondary)]"
          }`}
        >
          {activeReviewNote.stale && (
            <div
              data-testid="shot-visual-review-stale"
              className="inline-flex items-center gap-1 font-semibold text-[var(--accent-amber-text)]"
            >
              <AlertTriangle className="w-3 h-3 shrink-0" />
              <span>已过期 · {activeReviewNote.staleReason}</span>
            </div>
          )}
          <div className="font-medium text-[var(--text-primary)]">
            {activeReviewNote.stale ? "【已过期】" : ""}审片评分：{activeReviewNote.score ?? "—"} ·{" "}
            {activeReviewNote.summary}
          </div>
          <details>
            <summary>在本机对照当前镜头要求</summary>
            <p className="whitespace-pre-wrap">{shot.visualPrompt}</p>
            {shot.dialogue && <p>{shot.speaker} {shot.dialogue}</p>}
          </details>
          {activeReviewNote.coverage && <p>逐帧筛查覆盖源片 {activeReviewNote.coverage.startSec}–
            {activeReviewNote.coverage.endSec} 秒，共 {activeReviewNote.coverage.ptsSec.length} 帧。
            遮挡状态未知。{activeReviewNote.coverage.warning}</p>}
          {activeReviewNote.sampleTimesSec.length > 0 && (
            <div>
              {activeReviewNote.coverage ? "实际抽样源时间：" : "计划抽样源时间："}
              {activeReviewNote.sampleTimesSec.map((time) => `${time.toFixed(activeReviewNote.coverage ? 6 : 2)}秒`).join("、")}
              ；实际帧号及成片映射待核验。
            </div>
          )}
          {!activeReviewNote.stale && activeReviewNote.issues.length > 0 &&
            <RepairTriage projectId={workspace.project.id} shot={shot} issues={activeReviewNote.issues} />}
          {activeReviewNote.issues.map((item, i) => (
            <div key={i} className="text-[var(--accent-amber-text)]">
              • {item}
            </div>
          ))}
        </div>
      )}

      <MaskInpaintModal
        key={JSON.stringify([workspace.dirPath, shot.id, firstFrameTake?.id, firstFrameTake?.mediaSha256])}
        open={inpaintOpen}
        imageUrl={firstFrameUrl}
        shotTitle={shot.title}
        onClose={() => setInpaintOpen(false)}
        onSubmit={async (maskPngDataUrl, prompt) => {
          if (!firstFrameTake) return false;
          let success = false;
          await runAction("inpaint", async () => {
            const result = await client.inpaintFirstFrame({
              sourceTakeId: firstFrameTake.id,
              sourceDigest: firstFrameTake.mediaSha256,
              projectId: workspace.project.id,
              shotId: shot.id,
              maskPngDataUrl,
              prompt,
            });
            success = result.ok;
            return result;
          });
          return success;
        }}
      />
    </div>
  );
}
