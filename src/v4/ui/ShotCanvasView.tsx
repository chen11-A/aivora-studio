import { ArrowDown, ArrowRight, ArrowUp, CheckCircle2, Cloud, Film, GitBranch, Lock, RefreshCw, Unlock } from "lucide-react";
import { useState } from "react";
import type { DesktopRequest, RevisionEdit, Snapshot } from "../app/contracts";
import { currentDirectorProposal } from "../film";
import { ticksToSeconds } from "../timeline";
import { displayEndpoint } from "../app/continuity-basis";
import { plannedContinuity } from "../stage/studio";

interface Props {
  readonly snapshot: Snapshot;
  readonly busy: boolean;
  edit(command: RevisionEdit, description: string): void;
  act(request: DesktopRequest, description: string): Promise<void>;
}

export function ShotCanvasView({ snapshot, busy, edit, act }: Props) {
  const proposal = currentDirectorProposal(snapshot.film);
  const outline = snapshot.film.outline?.scriptRevision === snapshot.film.scriptRevision ? snapshot.film.outline : undefined;
  const activeEpisodeId = snapshot.production.activeEpisodeId;
  const scenes = (proposal ? outline?.scenes ?? [] : snapshot.scenes).filter((s) => s.episodeId === activeEpisodeId);
  const shots = (proposal ? proposal.shots : snapshot.shots).filter((s) => scenes.some((sc) => sc.id === s.sceneId));
  const videoClips = snapshot.timeline.tracks.find((t) => t.kind === "video")?.clips ?? [];
  const [reshootModes, setReshootModes] = useState<Record<string, "full" | "seam-bridge" | "tail-extend" | "shot-endpoints">>({});
  const [splits,setSplits]=useState<Record<string,string>>({});

  if (!shots.length) {
    return (
      <section className="panel">
        <h2><GitBranch size={15} strokeWidth={1.75} aria-hidden="true" /> 场景连戏与多候选画布</h2>
        <p className="hint">请先在上方生成并采用导演计划，或创建场次与镜头后再查看连戏依赖画布。</p>
      </section>
    );
  }

  const moveShot = (shotId: string, delta: -1 | 1) => {
    const allIds = snapshot.shots.map((s) => s.id);
    const idx = allIds.indexOf(shotId);
    const target = idx + delta;
    if (idx < 0 || target < 0 || target >= allIds.length) return;
    const next = [...allIds];
    [next[idx], next[target]] = [next[target]!, next[idx]!];
    edit({ type: "reorderProjectShots", shotIds: next }, "重排分镜顺序");
  };

  return (
    <section className="panel shot-canvas-panel">
      <div className="row between wrap">
        <h2>
          <GitBranch size={15} strokeWidth={1.75} aria-hidden="true" />
          场景连戏依赖与多候选对比画布
          <span>{scenes.length} 场 · {shots.length} 镜</span>
        </h2>
        <small>按排练和导演分镜显示计划关系。实际使用的首尾帧和参考图请在本次核价时核对。</small>
      </div>

      {scenes.map((scene, sceneIndex) => {
        const sceneShots = shots.filter((s) => s.sceneId === scene.id);
        return (
          <div className="canvas-lane tree-indent" key={scene.id}>
            <div className="row between wrap">
              <h3>场次 {String(sceneIndex + 1).padStart(2, "0")} · {scene.title}</h3>
              <span className="badge">{sceneShots.length} 镜</span>
            </div>
            <div className="canvas-flow">
              {sceneShots.map((shot) => {
                const globalIdx = shots.findIndex((s) => s.id === shot.id);
                const prev = globalIdx > 0 ? shots[globalIdx - 1] : undefined;
                const next = globalIdx + 1 < shots.length ? shots[globalIdx + 1] : undefined;
                const planIndex = proposal?.shots.findIndex((s) => s.id === shot.id) ?? -1;
                const propShot = proposal?.shots[planIndex];
                const relation = propShot ? plannedContinuity(snapshot, propShot, proposal?.shots[planIndex - 1]) : undefined;
                const locked = snapshot.production.takeSelections.some((item) => item.shotId === shot.id && item.locked);
                const selectedTakeId = snapshot.production.takeSelections.find((item) => item.shotId === shot.id)?.takeId;
                const takes = snapshot.production.takes.filter((t) => t.shotId === shot.id);
                const adoptedClip = videoClips.find((c) => (c.shotId ?? c.id) === shot.id);
                const revisionCards = (snapshot.film.revisionCards ?? []).filter((c) => c.shotId === shot.id);
                const mode = reshootModes[shot.id] ?? "full";
                const continuity = mode === "shot-endpoints" ? "本镜首尾" : mode === "seam-bridge" ? "接缝桥接" :
                  mode === "tail-extend" ? "本镜尾段" : !prev ? "首镜起幅" :
                  !relation ? "机位待定" : relation === "cross-scene" ? "跨场重置" :
                  relation === "camera-switch" ? "计划切机位" : "计划同机位";
                const key=JSON.stringify([snapshot.project.id,snapshot.revision,shot.id,selectedTakeId]);
                const splitAtFrame=Number(splits[key]||NaN);
                let tailError="",frameCount=0;
                if(mode==="tail-extend"){
                  try{
                    frameCount=displayEndpoint(snapshot,shot.id,"last").outputFrames;
                    if(!Number.isSafeInteger(splitAtFrame)||splitAtFrame<1||splitAtFrame>=frameCount)
                      throw Error("请在现有剪辑内指定保留帧数，至少保留一帧并留出一帧重拍。");
                    displayEndpoint(snapshot,shot.id,splitAtFrame);
                  }catch(error){tailError=error instanceof Error?error.message:String(error);}
                }

                return (
                  <article className="canvas-node" key={shot.id}>
                    <div className="row between wrap">
                      <strong>{globalIdx + 1}. {shot.title}</strong>
                      <span className={adoptedClip ? "badge used" : "badge"}>
                        {adoptedClip ? <><CheckCircle2 size={13} strokeWidth={1.75} aria-hidden="true" /> 已采用</> : "○ 待采用"}
                      </span>
                    </div>

                    <div className="row wrap">
                      <span className="badge"><ArrowRight size={12} strokeWidth={1.75} aria-hidden="true" /> {continuity}</span>
                      {propShot && <span className="badge num">{ticksToSeconds(propShot.durationTick).toFixed(2)}s</span>}
                      <span className={locked ? "badge warn" : "badge"}>
                        {locked ? <><Lock size={12} strokeWidth={1.75} aria-hidden="true" /> 已锁定</> : <><Unlock size={12} strokeWidth={1.75} aria-hidden="true" /> 未锁定</>}
                      </span>
                    </div>

                    {propShot && outline && propShot.referenceEntityIds.map((entityId) => {
                      const entity = outline.entities.find((e) => e.id === entityId);
                      const entityVariants = snapshot.film.variants.filter(
                        (v) => v.entityId === entityId && v.outlineId === outline.id && v.scriptRevision === snapshot.film.scriptRevision,
                      );
                      if (!entity || !entityVariants.length || !proposal) return null;
                      const currentOverride = propShot.variantOverrides?.[entityId] ?? "__default__";
                      return (
                        <label className="field" key={entityId}>
                          {entity.name} 镜头外观变体
                          <select
                            aria-label={`${shot.title} ${entity.name} 变体覆盖`}
                            disabled={busy || locked}
                            value={currentOverride}
                            onChange={(e) => edit({
                              type: "setShotVariantOverride",
                              proposalId: proposal.id,
                              shotId: shot.id,
                              entityId,
                              ...(e.target.value === "__default__" ? {} : { variantId: e.target.value }),
                            }, "设置单镜资产变体")}
                          >
                            <option value="__default__">默认母资产</option>
                            {entityVariants.map((v) => <option key={v.id} value={v.id}>{v.name}</option>)}
                          </select>
                        </label>
                      );
                    })}

                    {revisionCards.length > 0 && (
                      <div className="stack-8">
                        {revisionCards.slice(-2).map((card) => (
                          <small key={card.id}>修订卡：{card.actionInstruction}</small>
                        ))}
                      </div>
                    )}

                    <div className="stack-8">
                      <small>多候选对比（{takes.length} 条）</small>
                      {takes.map((take, tIdx) => {
                        const asset = snapshot.assets.find((a) => a.id === take.assetId);
                        const isCurrent = proposal && take.proposalId === proposal.id && take.scriptRevision === snapshot.film.scriptRevision && !take.staleReason;
                        const isPicked = selectedTakeId === take.id;
                        return (
                          <div className="row between wrap" key={take.id}>
                            <small className="tabular" title={asset?.name}>
                              <Film size={12} strokeWidth={1.75} aria-hidden="true" /> #{tIdx + 1} {asset?.name ?? "候选"} ({ticksToSeconds(take.sourceOutTick - take.sourceInTick).toFixed(2)}s)
                            </small>
                            <button
                              disabled={busy || locked || !isCurrent || isPicked}
                              onClick={() => {
                                if(adoptedClip&&!window.confirm("将换用整条候选，可能改变剪点和声音。只换部分画面并保留原声请到剪辑页。仍采用整条？"))return;
                                edit({ type: "adoptShotTake", takeId: take.id }, "采用画布候选");
                              }}
                            >
                              {isPicked ? "当前采用" : "切换采用"}
                            </button>
                          </div>
                        );
                      })}
                    </div>

                    {proposal && (
                      <div className="row wrap">
                        <select
                          aria-label={`第${globalIdx+1}镜 ${shot.title} 生成模式`}
                          value={mode}
                          disabled={busy || locked}
                          onChange={(e) => setReshootModes((old) => ({ ...old, [shot.id]: e.target.value as typeof mode }))}
                        >
                          <option value="full">完整镜头生成</option>
                          <option value="shot-endpoints">本镜重拍 · 沿用采用段真实首尾帧</option>
                          <option value="seam-bridge">接缝首尾桥接重拍</option>
                          <option value="tail-extend">尾帧顺接延展重拍</option>
                        </select>
                        {mode==="tail-extend"&&<label className="field">从镜内第几帧开始重拍（零起）
                          <input type="number" min={1} max={frameCount-1} step={1} disabled={busy||locked}
                            value={splits[key]??""} onChange={e=>setSplits({...splits,[key]:e.target.value})}/>
                          <small>{tailError||`前 ${splitAtFrame} 帧不改，待换 ${frameCount-splitAtFrame} 帧。回片只进候选，须在剪辑页核对源窗并保声试剪。`}</small>
                        </label>}
                        <button
                          disabled={busy || locked || !!tailError || (mode === "seam-bridge" && !next)}
                          onClick={() => void act({
                            kind: "cloudVideo",
                            projectId: snapshot.project.id,
                            revision: snapshot.revision,
                            shotId: shot.id,
                            ...(mode === "full" ? {} : { reshootMode: mode }),
                            ...(mode==="tail-extend"?{splitAtFrame}:{}),
                            ...(mode === "seam-bridge" && next ? { nextShotId: next.id } : {}),
                          }, mode === "full" ? "云端生成镜头视频" : "云端局部重拍")}
                        >
                          {mode === "full"
                            ? <><Cloud size={14} strokeWidth={1.75} aria-hidden="true" /> 云端生成 · 核价</>
                            : <><RefreshCw size={14} strokeWidth={1.75} aria-hidden="true" /> {mode === "shot-endpoints" ? "本镜重拍" : "局部重拍"} · 核价</>}
                        </button>
                      </div>
                    )}

                    {!proposal && (
                      <div className="row">
                        <button disabled={busy || globalIdx === 0} onClick={() => moveShot(shot.id, -1)}>
                          <ArrowUp size={14} strokeWidth={1.75} aria-hidden="true" /> 前移
                        </button>
                        <button disabled={busy || globalIdx === shots.length - 1} onClick={() => moveShot(shot.id, 1)}>
                          <ArrowDown size={14} strokeWidth={1.75} aria-hidden="true" /> 后移
                        </button>
                      </div>
                    )}
                  </article>
                );
              })}
            </div>
          </div>
        );
      })}
    </section>
  );
}
