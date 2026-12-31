import { Scissors } from "lucide-react";
import { useState } from "react";
import type { RevisionEdit, Snapshot } from "../app/contracts";
import { groupShotOptions, validateShotGroup } from "../app/shot-group";
import { frameToTick, ticksToSeconds } from "../timeline";
import { GroupCutReview } from "./GroupCutReview";
import { GroupSemanticReview } from "./GroupSemanticReview";

export function ShotGroupPanel({
  snapshot,
  busy,
  active = true,
  edit,
}: {
  snapshot: Snapshot;
  busy: boolean;
  active?: boolean;
  edit(command: RevisionEdit, description: string): void;
}) {
  const shots = groupShotOptions(snapshot);
  const [assetId, setAssetId] = useState("");
  const [ranges, setRanges] = useState<Record<string, { start: string; end: string }>>({});
  const [autoDetected, setAutoDetected] = useState(false);
  const [detecting, setDetecting] = useState(false);
  const [detectNote, setDetectNote] = useState("");
  const [boundaries,setBoundaries]=useState<Record<string,{start:number;end:number;detected:number[]}>>({});
  function provenance(id:string,side:"start"|"end",value:string){
    const basis=boundaries[id],frame=Number(value);
    if(value===""||!basis||frame!==basis[side])return "人工";
    return frame===0||frame===maxFrame?"素材边界":basis.detected.includes(frame)?"检测":"等分推算，需核对";
  }

  const asset = snapshot.assets.find((item) => item.id === assetId && item.kind === "video");
  const frameTick = frameToTick(1, snapshot.timeline.frameRate);
  const maxFrame = Math.floor((asset?.durationTick ?? 0) / frameTick);
  const selected = shots.filter((shot) => ranges[shot.id] !== undefined).map((shot) => shot.id);
  const rows = shots
    .filter((shot) => ranges[shot.id] !== undefined)
    .map((shot) => ({
      shotId: shot.id,
      startFrame: ranges[shot.id]!.start.trim() === "" ? NaN : Number(ranges[shot.id]!.start),
      endFrame: ranges[shot.id]!.end.trim() === "" ? NaN : Number(ranges[shot.id]!.end),
    }));

  let error = "";
  try {
    validateShotGroup(snapshot, assetId, rows);
  } catch (e) {
    error = e instanceof Error ? e.message : String(e);
  }

  if (shots.length < 2 || !snapshot.assets.some((item) => item.kind === "video")) return null;

  function toggle(id: string, checked: boolean) {
    setAutoDetected(false);
    setRanges((old) => {
      const next = { ...old };
      if (checked) next[id] = { start: "", end: "" };
      else delete next[id];
      return next;
    });
  }

  function change(id: string, key: "start" | "end", value: string) {
    setAutoDetected(false);
    setRanges((old) => ({ ...old, [id]: { ...old[id]!, [key]: value } }));
  }

  async function autoDetectCuts() {
    if (!asset) return;
    const chosenIds = selected.length >= 2 ? selected : shots.map((s) => s.id);
    setDetecting(true);
    setDetectNote("");
    try {
      const res = await window.aivoraV4.request({
        kind: "detectShotGroupCuts",
        projectId: snapshot.project.id,
        revision: snapshot.revision,
        assetId: asset.id,
        shotIds: chosenIds,
      });
      if (res.kind === "detectedShotGroupCuts") {
        const next: Record<string, { start: string; end: string }> = {};
        for (const seg of res.detection.suggestedSegments) {
          next[seg.shotId] = { start: String(seg.startFrame), end: String(seg.endFrame) };
        }
        setRanges(next);
        setBoundaries(Object.fromEntries(res.detection.suggestedSegments.map(s=>[s.shotId,
          {start:s.startFrame,end:s.endFrame,detected:res.detection.cutFrames}])));
        setAutoDetected(true);
        setDetectNote(`FFmpeg 检测到 ${res.detection.cutFrames.length} 处硬切点（预填 ${Object.keys(next).length} 镜），请人工复核后勾选确认。`);
      }
    } catch (e) {
      setDetectNote(e instanceof Error ? e.message : String(e));
    } finally {
      setDetecting(false);
    }
  }

  return (
    <details className="panel batch-panel">
      <summary>长视频按镜头分段登记（候选）</summary>
      <p className="hint">
        同一已导入原片可分配给多个当前分集镜头。手动核对切点，登记一次即可形成独立候选；不裁毁原片、不采用候选、不改变锁定状态。切点依据为人工复核，不代表模型已识别剧情或镜头匹配。
      </p>
      <label className="field">
        已导入原片
        <select
          aria-label="镜头组原片"
          value={assetId}
          disabled={busy || detecting}
          onChange={(e) => {
            setAssetId(e.target.value);
            setRanges({});
            setBoundaries({});
            setAutoDetected(false);
            setDetectNote("");
          }}
        >
          <option value="">选择视频</option>
          {snapshot.assets
            .filter((item) => item.kind === "video" && item.durationTick)
            .map((item) => (
              <option key={item.id} value={item.id}>
                {item.name} · {ticksToSeconds(item.durationTick!).toFixed(3)}s
              </option>
            ))}
        </select>
      </label>

      {asset && (
        <>
          <div className="row between wrap">
            <p className="hint tabular">
              实际时长 {ticksToSeconds(asset.durationTick!).toFixed(3)}s · 项目时间格 {snapshot.timeline.frameRate.num}/{snapshot.timeline.frameRate.den} FPS · 结束帧最多 {maxFrame}（不含）。使用项目时间格换算原片时间，不假定原片帧率相同。
            </p>
            <button disabled={busy || detecting} onClick={() => void autoDetectCuts()}>
              <Scissors size={14} strokeWidth={1.75} aria-hidden="true" /> 自动检测切点 (FFmpeg)
            </button>
          </div>
          {detectNote && <small>{detectNote}</small>}
          <GroupCutReview key={asset.id} snapshot={snapshot} assetId={asset.id} busy={busy || detecting} />
          <GroupSemanticReview
            key={JSON.stringify([snapshot.project.id, snapshot.revision, snapshot.production.activeEpisodeId, asset.id, selected])}
            snapshot={snapshot}
            assetId={asset.id}
            shotIds={selected}
            maxFrame={maxFrame}
            busy={busy || detecting}
          />
          {shots.map((shot, index) => {
            const range = ranges[shot.id];
            const locked = snapshot.production.takeSelections.some((item) => item.shotId === shot.id && item.locked);
            return (
              <div className="candidate-row" key={shot.id}>
                <label className="row">
                  <input
                    aria-label={`登记组镜头 ${index + 1}`}
                    type="checkbox"
                    checked={!!range}
                    disabled={busy || detecting}
                    onChange={(e) => toggle(shot.id, e.target.checked)}
                  />
                  镜头 {index + 1} · {shot.title}
                  {locked ? " · 已锁定（只加入候选）" : ""}
                </label>
                {range && (
                  <div className="row wrap">
                    <label className="field">
                      源起点（项目帧）
                      <input
                        aria-label={`镜头组 ${index + 1} 源起帧`}
                        type="number"
                        min="0"
                        max={maxFrame - 1}
                        step="1"
                        value={range.start}
                        disabled={busy || detecting}
                        onChange={(e) => change(shot.id, "start", e.target.value)}
                      />
                    </label>
                    <label className="field">
                      源终点（不含）
                      <input
                        aria-label={`镜头组 ${index + 1} 源终帧`}
                        type="number"
                        min="1"
                        max={maxFrame}
                        step="1"
                        value={range.end}
                        disabled={busy || detecting}
                        onChange={(e) => change(shot.id, "end", e.target.value)}
                      />
                    </label>
                    {range.start !== "" && range.end !== "" && (
                      <small className="tabular">
                        入点 · {provenance(shot.id,"start",range.start)} 出点 · {provenance(shot.id,"end",range.end)} 
                        {ticksToSeconds(Number(range.start) * frameTick).toFixed(3)}–{ticksToSeconds(Number(range.end) * frameTick).toFixed(3)}s
                      </small>
                    )}
                  </div>
                )}
              </div>
            );
          })}
          {error && <p className="hint" role="status">{error}</p>}
          {active && <GroupRegistration
            key={JSON.stringify([assetId, ranges, autoDetected, detecting])}
            busy={busy || detecting} error={error} count={rows.length}
            register={() => edit({
              type: "registerShotGroup", assetId, rows, manualReviewed: true,
              ...(autoDetected ? { boundarySource: "auto-detected-reviewed" as const } : {}),
            }, "登记镜头组候选")}
          />}
        </>
      )}
    </details>
  );
}

// Confirmation is view-local: leaving the stage unmounts it, while draft
// ranges and actual read-only evidence remain with the one scoped parent.
function GroupRegistration({busy,error,count,register}:{busy:boolean;error:string;count:number;register():void}) {
  const [reviewed,setReviewed] = useState(false);
  return <>
    <label className="row">
      <input aria-label="人工确认镜头组切点" type="checkbox" checked={reviewed}
        disabled={busy || !!error} onChange={e => setReviewed(e.target.checked)} />
      我已人工核对原片与上述镜头切点，不自动采用。
    </label>
    <button className="primary" disabled={busy || !!error || !reviewed}
      onClick={register}>登记 {count} 个候选片段</button>
  </>;
}
