import { useEffect, useRef, useState } from "react";
import type { JoinProbe } from "@shared/hybrid-join";
import { HybridJoinReview } from "./HybridJoinReview";
import type { SeamContinuityAudit } from "@shared/seam-continuity-audit";
import type { ReviewConfirmation } from "@shared/seam-evidence";
import type { SeamVisualReviewStatus } from "@shared/types/continuity";
import { getDesktopClient } from "../../lib/desktop-client";
import { flushPendingSaves } from "../../store/useStudioStore";

export function AdoptedSeamReview({ projectId, episodeId, audit, onReview }: {
  projectId: string;
  episodeId: string;
  audit: SeamContinuityAudit;
  onReview: (status: SeamVisualReviewStatus, proof?: ReviewConfirmation) => void;
}) {
  const player = useRef<HTMLVideoElement>(null);
  const [probe, setProbe] = useState<JoinProbe | null>();
  const [rendering, setRendering] = useState(false);
  const [problem, setProblem] = useState("");
  const [src, setSrc] = useState("");
  const [reviewPath, setReviewPath] = useState("");
  const [notice, setNotice] = useState("");
  const request = useRef(0);
  useEffect(() => () => { request.current++; }, []);
  const [watched, setWatched] = useState(false);
  const [picture, setPicture] = useState(false);
  const [action, setAction] = useState(false);
  const digest = audit.evidence?.digest ?? "";

  function clear() {
    request.current++;
    setRendering(false);
    setReviewPath("");
    setNotice("");
    setSrc("");
    setProbe(undefined);
    setWatched(false);
    setAction(false);
    setPicture(false);
  }

  async function preview(measure = false) {
    clear();
    const token = request.current;
    setRendering(true);
    setProblem("");
    try {
      if (!await flushPendingSaves()) throw new Error("保存失败，请先重试保存。");
      if (request.current !== token) return;
      const client = getDesktopClient();
      const result = await client.previewShotSeam({ ...(measure ? {measure:true} : {}), projectId, episodeId, shotId: audit.prevShotId });
      if (request.current !== token) return;
      if (!result.ok || !result.mediaPath) throw new Error(result.message || "接缝试片渲染失败");
      if (digest && result.reviewDigest && result.reviewDigest !== digest) throw new Error("采用区间已变化，请刷新后重看。");
      if (digest && result.reviewDigest === digest) setReviewPath(result.mediaPath);
      else if (digest) setNotice(result.message.includes("普通预览") ? result.message : "普通预览。未核实所选素材与试片，不能确认通过。");
      if (measure) setProbe(result.probe ?? null);
      setSrc(client.mediaUrl(projectId, result.mediaPath));
    } catch (error) {
      if (request.current === token) setProblem(error instanceof Error ? error.message : "接缝试片渲染失败");
    } finally {
      if (request.current === token) setRendering(false);
    }
  }

  async function confirmReview() {
    if (rendering || !reviewPath || !digest || !watched || !picture || !action) return;
    const token = ++request.current;
    setRendering(true);
    try {
      if (!await flushPendingSaves()) throw new Error("保存失败，请先重试保存。");
      if (request.current !== token) return;
      // Recheck both source and output bytes after playback. A regenerated clip needs its own viewing.
      const result = await getDesktopClient().previewShotSeam({ projectId, episodeId, shotId: audit.prevShotId });
      if (request.current !== token) return;
      if (!result.ok || result.reviewDigest !== digest || result.mediaPath !== reviewPath) {
        throw new Error("素材、声音或接缝试片已变化或无法核实，未确认通过。请重新看片。");
      }
      onReview("verified", { digest, picture, action });
      clear();
    } catch (error) {
      if (request.current !== token) return;
      clear();
      setProblem(error instanceof Error ? error.message : "无法复核接缝，请重新看片。");
    }
  }

  return <div className="flex flex-col gap-1.5 text-[11px]">
    <span>{audit.evidence?.label ?? "前后镜尚未都采用视频，只能预览，不能确认动作连贯。"}</span>
    {audit.visualNote && <span>{audit.visualNote}</span>}
    {problem && <span role="alert">{problem}</span>}
    {!src ? <><button type="button" data-testid="btn-preview-seam" className="btn-secondary h-6 text-[11px]"
      disabled={rendering} onClick={() => void preview(false)}>
      {rendering ? "渲染中…" : digest ? "核对采用片段" : "渲染接缝试片"}
    </button>
      <button type="button" disabled={rendering} className="btn-secondary h-6 text-[11px]" onClick={() => void preview(true)}>
        比较接缝光影与声画间隔
      </button></> : <>
      <video ref={player} data-testid="seam-preview-player" src={src} controls autoPlay playsInline
        className="w-full max-h-[160px] object-contain bg-black"
        onError={() => { clear(); setProblem("无法播放接缝，请核对原片。"); }}
        onEnded={({ currentTarget: video }) => {
          const ranges = video.played;
          if (ranges.length === 1 && ranges.start(0) < 0.1 && ranges.end(0) >= video.duration - 0.1) setWatched(true);
          else setProblem("请从头连续播放，核对剪点前后的动作。");
        }}
        onPlay={() => setProblem("")} />
      {probe && <HybridJoinReview probe={probe} video={() => player.current} />}
      {probe === null && <p>本段取样不足或时长不符，未形成测量结果，请人工复核。</p>}
      <p>接缝试片只含局部声音，整集字幕、配乐和环境声请另看混音版。</p>
      {notice && <p role="status">{notice}</p>}
      {reviewPath && <fieldset disabled={!watched || rendering} className="flex flex-col gap-1">
        <label><input type="checkbox" checked={picture} onChange={(e) => setPicture(e.target.checked)} /> 景物、位置和方向接得上</label>
        <label><input type="checkbox" checked={action} onChange={(e) => setAction(e.target.checked)} /> 动作有来由，没有重演或倒置</label>
        <button type="button" data-testid="btn-seam-mark-verified" className="btn-secondary h-6 text-[11px]"
          disabled={rendering || !watched || !picture || !action}
          onClick={() => void confirmReview()}>{rendering ? "核对源文件中…" : "确认两项通过"}</button>
      </fieldset>}
      <button type="button" onClick={clear}>关闭接缝试片</button>
    </>}
    <div className="flex flex-wrap gap-2">
      {(["画面跳变", "动作因果不接"] as const).map((reason, i) =>
        <button key={reason} type="button" data-testid={i ? "btn-seam-action-issue" : "btn-seam-mark-issue"}
          className="btn-secondary h-6 text-[10px]"
          onClick={() => { onReview("issue", { digest, picture, action, problem: reason }); clear(); }}>标记{reason}</button>)}
    </div>
  </div>;
}
