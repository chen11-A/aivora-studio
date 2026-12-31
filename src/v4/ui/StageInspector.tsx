import { Camera } from "lucide-react";
import { useState } from "react";
import type { RevisionEdit, Snapshot } from "../app/contracts";
import { sampleStageContributors, sampleStageFrame, type SceneStage } from "../stage";
import { assertCurrentStagePlan, stagePlanningContext } from "../stage/planning";
import type { RenderPlan } from "../timeline";

type Vec = [number, number, number];

export function StageInspector({
  snapshot,
  plan,
  frame,
  edit,
  busy,
}: {
  snapshot: Snapshot;
  plan: RenderPlan;
  frame: number;
  edit(command: RevisionEdit, description: string): void;
  busy: boolean;
}) {
  const sample = sampleStageFrame(snapshot.stage, plan, frame);
  const [objectId, setObjectId] = useState("");
  const [x, setX] = useState("");
  const [y, setY] = useState("");
  const [z, setZ] = useState("");
  const [rotY, setRotY] = useState("");
  const [cameraX, setCameraX] = useState("");
  const [cameraY, setCameraY] = useState("");
  const [cameraZ, setCameraZ] = useState("");
  const [cameraFov, setCameraFov] = useState("");

  if (!sample) {
    return (
      <p className="hint">
        {sampleStageContributors(snapshot.stage, plan, frame).length > 1
          ? "叠化区间有两个独立来源，请移动到非叠化帧再编辑单一 3D 场景。"
          : "先为当前场次初始化 3D。"}
      </p>
    );
  }
  const world = snapshot.stage.worlds.find((item) => item.sceneId === sample.sceneId);
  if (!world) return null;
  if (world.planning) {
    try {
      assertCurrentStagePlan(world, stagePlanningContext(snapshot, world.sceneId));
    } catch {
      return <p className="hint">当前画面仍关联历史调度；请在分镜复核新的场次计划，不覆盖旧轨迹。</p>;
    }
  }

  const object = sample.objects.find((item) => item.id === objectId) ?? sample.objects[0];
  const tick = sample.performanceTick;
  const update = (stage: SceneStage) => edit({ type: "setSceneStage", stage }, "保存 3D 卡点");
  const camera = world.cameras.find((item) => item.id === sample.camera.id)!;
  const binding = snapshot.stage.bindings.find((b) => b.clipId === sample.clipId);
  const keyframes = <T extends { tick: number }>(items: T[], item: T) =>
    [...items.filter((value) => value.tick !== tick), item].sort((a, b) => a.tick - b.tick);

  const objDirty = x !== "" || y !== "" || z !== "" || rotY !== "";
  const objXVal = x !== "" ? Number(x) : object?.position[0] ?? 0;
  const objYVal = y !== "" ? Number(y) : object?.position[1] ?? 0;
  const objZVal = z !== "" ? Number(z) : object?.position[2] ?? 0;
  const objRotVal = rotY !== "" ? Number(rotY) : object?.rotation[1] ?? 0;

  const camDirty = cameraX !== "" || cameraY !== "" || cameraZ !== "" || cameraFov !== "";
  const camXVal = cameraX !== "" ? Number(cameraX) : sample.camera.position[0];
  const camYVal = cameraY !== "" ? Number(cameraY) : sample.camera.position[1];
  const camZVal = cameraZ !== "" ? Number(cameraZ) : sample.camera.position[2];
  const camFovVal = cameraFov !== "" ? Number(cameraFov) : camera.fov;

  return (
    <div className="stage-inspector">
      <small>场次代理 · {world.cameras.length} 个机位 · {plan.width} × {plan.height}。位置用米，视角用度。预设地标与站位仅供推演。</small>

      {world.cameras.length > 1 && binding && (
        <label className="field">
          <span className="row"><Camera size={13} strokeWidth={1.75} aria-hidden="true" /> 当前镜头绑定机位</span>
          <select
            aria-label="3D 场次机位"
            value={camera.id}
            disabled={busy}
            onChange={(e) => {
              edit({ type: "setStageBinding", binding: { ...binding, cameraId: e.target.value } }, "切换镜头 3D 机位");
              setCameraX("");
              setCameraY("");
              setCameraZ("");
              setCameraFov("");
            }}
          >
            {world.cameras.map((cam) => (
              <option key={cam.id} value={cam.id}>
                {cam.name}（FOV {cam.fov}°）
              </option>
            ))}
          </select>
        </label>
      )}

      {object && (
        <>
          <label className="field">
            代理对象
            <select
              aria-label="3D 代理对象"
              value={object.id}
              onChange={(e) => {
                setObjectId(e.target.value);
                setX("");
                setY("");
                setZ("");
                setRotY("");
              }}
            >
              {sample.objects.map((item) => (
                <option key={item.id} value={item.id}>
                  {snapshot.film.outline?.entities.find((entity) => entity.id === item.entityId)?.name ?? item.entityId}
                </option>
              ))}
            </select>
          </label>
          <div className="stage-coords">
            <label className="field">
              对象 X
              <input aria-label="3D 对象 X" type="number" step=".25" value={x !== "" ? x : String(object.position[0])} onChange={(e) => setX(e.target.value)} />
            </label>
            <label className="field">
              对象 Y
              <input aria-label="3D 对象 Y" type="number" step=".1" value={y !== "" ? y : String(object.position[1])} onChange={(e) => setY(e.target.value)} />
            </label>
            <label className="field">
              对象 Z
              <input aria-label="3D 对象 Z" type="number" step=".25" value={z !== "" ? z : String(object.position[2])} onChange={(e) => setZ(e.target.value)} />
            </label>
          </div>
          <label className="field">
            朝向 Y（弧度）
            <input aria-label="3D 对象朝向 Y" type="number" step=".1" value={rotY !== "" ? rotY : String(object.rotation[1])} onChange={(e) => setRotY(e.target.value)} />
          </label>
          <button
            disabled={busy || !objDirty || ![objXVal, objYVal, objZVal, objRotVal].every(Number.isFinite)}
            onClick={() => {
              const position: Vec = [objXVal, objYVal, objZVal];
              const rotation: Vec = [object.rotation[0], objRotVal, object.rotation[2]];
              update({
                ...world,
                objects: world.objects.map((item) =>
                  item.id === object.id ? { ...item, keyframes: keyframes(item.keyframes, { tick, position, rotation }) } : item,
                ),
              });
              setX("");
              setY("");
              setZ("");
              setRotY("");
            }}
          >
            保存对象卡点
          </button>
        </>
      )}

      <div className="stage-coords">
        <label className="field">
          机位 X
          <input aria-label="3D 机位 X" type="number" step=".25" value={cameraX !== "" ? cameraX : String(sample.camera.position[0])} onChange={(e) => setCameraX(e.target.value)} />
        </label>
        <label className="field">
          机位 Y
          <input aria-label="3D 机位 Y" type="number" step=".25" value={cameraY !== "" ? cameraY : String(sample.camera.position[1])} onChange={(e) => setCameraY(e.target.value)} />
        </label>
        <label className="field">
          机位 Z
          <input aria-label="3D 机位 Z" type="number" step=".25" value={cameraZ !== "" ? cameraZ : String(sample.camera.position[2])} onChange={(e) => setCameraZ(e.target.value)} />
        </label>
      </div>
      <label className="field">
        镜头视角 FOV（度）
        <input aria-label="3D 机位 FOV" type="number" min="12" max="110" step="1" value={cameraFov !== "" ? cameraFov : String(camera.fov)} onChange={(e) => setCameraFov(e.target.value)} />
      </label>
      <button
        disabled={busy || !camDirty || ![camXVal, camYVal, camZVal, camFovVal].every(Number.isFinite) || camFovVal < 10 || camFovVal > 120}
        onClick={() => {
          update({
            ...world,
            cameras: world.cameras.map((item) =>
              item.id === camera.id
                ? {
                    ...item,
                    fov: camFovVal,
                    keyframes: keyframes(item.keyframes, {
                      tick,
                      position: [camXVal, camYVal, camZVal],
                      target: [...sample.camera.target] as Vec,
                    }),
                  }
                : item,
            ),
          });
          setCameraX("");
          setCameraY("");
          setCameraZ("");
          setCameraFov("");
        }}
      >
        保存机位卡点
      </button>

      <p className="hint">导出仅含场次线框视频、线框首尾图与清单。没有深度、骨骼或遮罩。线框不能证明真实遮挡或模型遵循。</p>
    </div>
  );
}
