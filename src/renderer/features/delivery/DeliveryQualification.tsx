import { useState } from "react";
import { resolvePreviewVisualTake } from "@shared/media-selection";
import type { EpisodeDeliveryTruth } from "@shared/studio-truth";
import type { ProjectWorkspace } from "@shared/types/domain";
import type { EpisodeContentQcResult } from "@shared/types/delivery";
import { getDesktopClient } from "../../lib/desktop-client";

export function DeliveryQualification({ ws, truth }: { ws: ProjectWorkspace; truth: EpisodeDeliveryTruth }) {
  const { episodeId, snapshotDigest } = truth;
  const shots = ws.shots.filter(s => s.episodeId === episodeId);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");
  const [result, setResult] = useState<EpisodeContentQcResult["verification"]>();
  const review = shots.length > 0 && shots.every(s => resolvePreviewVisualTake(s, ws.takes));
  async function verify() {
    setBusy(true);
    setFailure("");
    setResult(undefined);
    try {
      const value = await getDesktopClient().runEpisodeContentQc({ projectId: ws.project.id, episodeId, verifyDelivery: true });
      if (value.snapshotDigest !== snapshotDigest || !value.verification) setFailure("版本不一致或暂时无法核对，请刷新后重试。");
      else setResult(value.verification);
    } catch { setFailure("核对失败，请检查作品与文件是否可读。"); }
    finally { setBusy(false); }
  }
  return <div className="text-[11px] space-y-1">
    <div className="flex flex-wrap gap-2 items-center">
      <span>可审看 {review ? "是" : "缺画面"}</span>
      <span>可试片 {result ? result.preview ? "是" : "否" : truth.canPreviewExport ? "待核" : "否"}</span>
      <span>可交付 {result ? result.formal ? "是" : "否" : truth.humanReviewed ? "待核" : "待审"}</span>
      <span>已交付 {result ? result.delivered ? "是" : "否" : "待核"}</span>
      <button type="button" disabled={busy} className="btn-secondary" onClick={() => void verify()}>
        {busy ? "核对中…" : "核对文件"}
      </button>
    </div>
    <p role="status">{failure || result?.reason || "以本次核对时的素材、签核和输出文件为准。"}</p>
  </div>;
}
