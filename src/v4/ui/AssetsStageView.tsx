import { ArrowRight, Film, Video } from "lucide-react";
import { useState } from "react";
import type { DesktopRequest, RevisionEdit, Snapshot } from "../app/contracts";
import { emptySceneRemovalIssue } from "../core/scene-removal";
import { ticksToSeconds } from "../timeline";
import { FilmAssets } from "./FilmAssets";
import { StageArtPanel } from "./StageArtPanel";
import { ReferenceQCPanel } from "./ReferenceQCPanel";
import { VfrPanel } from "./VfrPanel";

export function AssetsStageView({
  snapshot,
  busy,
  rendering,
  onNextStage,
  edit,
  act,
}: {
  snapshot: Snapshot;
  busy: boolean;
  rendering: boolean;
  onNextStage(): void;
  edit(command: RevisionEdit, description: string): void;
  act(request: DesktopRequest, description: string): Promise<void>;
}) {
  const [sceneTitle, setSceneTitle] = useState("");
  const episodeScenes = snapshot.scenes.filter((scene) => scene.episodeId === snapshot.production.activeEpisodeId);
  const videoAssets = snapshot.assets.filter((asset) => asset.kind === "video");

  return (
    <section className="stage-content">
      <div className="stage-head">
        <div>
          <p className="eyebrow">02 / ASSETS</p>
          <h1>角色场景</h1>
          <p>管理多视角角色/场景/道具参考、固定配音音色与原始视频素材库；原始媒体字节严格只读留存。</p>
        </div>
        <button className="primary" onClick={onNextStage}>
          分镜<ArrowRight size={14} strokeWidth={1.75} aria-hidden="true" />
        </button>
      </div>
      <VfrPanel
        snapshot={snapshot}
        busy={busy}
        normalize={(ticket, acceptedMaxGapTick) =>
          void act({ kind: "normalizeVfr", projectId: snapshot.project.id, revision: snapshot.revision, ticket, acceptedMaxGapTick }, "生成 CFR 工作副本")
        }
      />
      <StageArtPanel snapshot={snapshot} busy={busy || rendering} edit={edit} />
      <ReferenceQCPanel snapshot={snapshot} busy={busy || rendering} />
      <FilmAssets
        snapshot={snapshot}
        busy={busy}
        edit={edit}
        act={act}
        importImages={() => void act({ kind: "import", projectId: snapshot.project.id, revision: snapshot.revision, mediaKind: "reference" }, "导入参考图片")}
      />
      <div className="columns">
        <section className="panel">
          <h2>
            场次 <span>{episodeScenes.length}</span>
          </h2>
          <div>
            {episodeScenes.map((scene, index) => {
              const issue = emptySceneRemovalIssue(snapshot, scene.id);
              const count = snapshot.shots.filter((shot) => shot.sceneId === scene.id).length;
              return (
                <div className="list-item" key={scene.id}>
                  <span className="index">{String(index + 1).padStart(2, "0")}</span>
                  <div>
                    <strong>{scene.title}</strong>
                    <small className="tabular">{count} 个镜头</small>
                    {issue && count === 0 && <small>{issue}</small>}
                  </div>
                  {!issue && (
                    <button
                      aria-label={`删除空场次 ${scene.title}`}
                      disabled={busy || rendering}
                      onClick={() => {
                        if (window.confirm(`删除空场次「${scene.title}」？不会删除任何镜头或素材，可撤销。`)) {
                          edit({ type: "removeEmptyScene", sceneId: scene.id }, "删除空场次");
                        }
                      }}
                    >
                      删除空场
                    </button>
                  )}
                </div>
              );
            })}
            {episodeScenes.length === 0 && <p className="hint">当前分集尚无场次，请添加场次。</p>}
          </div>
          <div className="row add-row">
            <input aria-label="新场次名称" placeholder="新场次名称" value={sceneTitle} onChange={(e) => setSceneTitle(e.target.value)} />
            <button
              disabled={busy || !sceneTitle.trim()}
              onClick={() => {
                edit({ type: "addScene", title: sceneTitle }, "添加场次");
                setSceneTitle("");
              }}
            >
              添加场次
            </button>
          </div>
        </section>
        <section className="panel">
          <div className="row between">
            <h2>
              本地视频 <span>{videoAssets.length}</span>
            </h2>
            <button className="primary" disabled={busy} onClick={() => void act({ kind: "import", projectId: snapshot.project.id, revision: snapshot.revision }, "导入视频")}>
              <Video size={14} strokeWidth={1.75} aria-hidden="true" />导入视频
            </button>
          </div>
          <div>
            {videoAssets.map((asset) => (
              <div className="list-item" key={asset.id}>
                <span className="asset-icon"><Film size={14} strokeWidth={1.75} aria-hidden="true" /></span>
                <div>
                  <strong title={asset.name}>{asset.name}</strong>
                  <small className="tabular">
                    {asset.durationTick !== undefined ? `${ticksToSeconds(asset.durationTick).toFixed(2)} 秒` : "未探测时长"} · {(asset.byteLength / 1024 / 1024).toFixed(2)} MB
                  </small>
                </div>
              </div>
            ))}
            {!videoAssets.length && <p className="hint">请选择电脑上的视频文件导入素材仓。</p>}
          </div>
          <p className="hint">本地视频须由用户明确采用；参考图片不会被当作动态视频。</p>
        </section>
      </div>
    </section>
  );
}
