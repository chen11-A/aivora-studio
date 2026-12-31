import { Box } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import * as THREE from "three";
import type { RevisionEdit, Snapshot } from "../app/contracts";
import { sampleStageContributors, sampleStageFrame, type SceneSample } from "../stage";
import { assertCurrentStagePlan, plannedStageBinding, stagePlanningContext } from "../stage/planning";
import { ticksToSeconds, type RenderPlan } from "../timeline";
import { initialStage } from "./stage-draft";
import { editorRehearsal } from "./editor-rehearsal";
export { StageInspector } from "./StageInspector";

type Sample = SceneSample & { frame: number };
type Vec = [number, number, number];

const STAGE_PALETTE = ["#e09f3e", "#5ec299", "#94a3b8"] as const;

export function fitCamera(width: number, height: number, aspect: number) {
  const w = Math.min(width, height * aspect);
  return { width: Math.max(1, Math.round(w)), height: Math.max(1, Math.round(w / aspect)) };
}

type PreviewProps = { sample: Sample; aspect: number };
export function ThreePreview({ sample, aspect }: PreviewProps) {
  const host = useRef<HTMLDivElement>(null);
  const [fallback, setFallback] = useState(false);
  const rendererRef = useRef<THREE.WebGLRenderer | null>(null);

  useEffect(() => {
    const target = host.current;
    if (!target) return;
    let renderer: THREE.WebGLRenderer;
    try {
      renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
    } catch {
      setFallback(true);
      return;
    }
    renderer.setPixelRatio(1);
    renderer.domElement.style.objectFit = "contain";
    renderer.domElement.setAttribute("aria-label", "3D 实际代理画面");
    renderer.domElement.dataset.renderer = "webgl";
    target.append(renderer.domElement);
    rendererRef.current = renderer;
    return () => {
      rendererRef.current = null;
      renderer.dispose();
      renderer.forceContextLoss();
      renderer.domElement.remove();
    };
  }, []);

  useEffect(() => {
    const target = host.current;
    const renderer = rendererRef.current;
    if (!target || !renderer) return;
    const scene = new THREE.Scene();
    scene.background = new THREE.Color("#12161e");
    const camera = new THREE.PerspectiveCamera(sample.camera.fov, 1, 0.05, 300);
    camera.position.set(...sample.camera.position);
    camera.lookAt(...sample.camera.target);
    scene.add(new THREE.HemisphereLight("#eceff4", "#3d4654", 2.2));
    const sun = new THREE.DirectionalLight("#fff7ed", 2);
    sun.position.set(3, 7, 4);
    scene.add(sun);
    scene.add(new THREE.GridHelper(24, 24, 0x5c6678, 0x2a303c));
    const geometry: THREE.BufferGeometry[] = [];
    const materials: THREE.Material[] = [];

    function mesh(geom: THREE.BufferGeometry, color: string, position: readonly number[], rotation?: readonly number[]) {
      geometry.push(geom);
      const mat = new THREE.MeshStandardMaterial({ color, roughness: 0.82 });
      materials.push(mat);
      const object = new THREE.Mesh(geom, mat);
      object.position.set(position[0]!, position[1]!, position[2]!);
      if (rotation) object.rotation.set(rotation[0]!, rotation[1]!, rotation[2]!);
      scene.add(object);
    }

    sample.landmarks.forEach((item) => mesh(new THREE.BoxGeometry(...item.size), "#4b5563", item.position));
    sample.objects.forEach((item, index) => {
      const color = item.color ?? STAGE_PALETTE[index % STAGE_PALETTE.length]!;
      const [x, y, z] = item.size;
      const geom =
        item.shape === "capsule"
          ? new THREE.CapsuleGeometry(Math.min(x, z) / 2, Math.max(0, y - Math.min(x, z)), 5, 10)
          : item.shape === "sphere"
            ? new THREE.SphereGeometry(0.5, 12, 8).scale(x, y, z)
            : new THREE.BoxGeometry(x, y, z);
      mesh(geom, color, item.position, item.rotation);
      if (item.shape === "capsule") {
        const a = new THREE.Vector3(...item.position);
        const b = new THREE.Vector3(0, 0, Math.max(x, z) * 1.7).applyEuler(new THREE.Euler(...item.rotation)).add(a);
        const lineGeometry = new THREE.BufferGeometry().setFromPoints([a, b]);
        const material = new THREE.LineBasicMaterial({ color: "#f8fafc" });
        geometry.push(lineGeometry);
        materials.push(material);
        scene.add(new THREE.Line(lineGeometry, material));
      }
    });

    const draw = () => {
      const width = target.clientWidth;
      const height = target.clientHeight;
      if (!width || !height) return;
      const fitted = fitCamera(width, height, aspect);
      renderer.setSize(fitted.width, fitted.height, false);
      camera.aspect = aspect;
      camera.updateProjectionMatrix();
      renderer.render(scene, camera);
      renderer.domElement.dataset.rendered = "true";
      renderer.domElement.dataset.frame = String(sample.frame);
    };
    const resize = new ResizeObserver(draw);
    resize.observe(target);
    draw();
    return () => {
      resize.disconnect();
      geometry.forEach((item) => item.dispose());
      materials.forEach((item) => item.dispose());
      scene.traverse((obj) => {
        if (obj instanceof THREE.GridHelper) {
          obj.geometry.dispose();
          (obj.material as THREE.Material).dispose();
        }
      });
    };
  }, [sample, aspect]);

  return <div className="stage-canvas" data-aspect={aspect} style={{ background: "#080b10" }} ref={host}>
    {fallback && <ProjectedStage sample={sample} aspect={aspect} />}</div>;
}

function ProjectedStage({ sample, aspect }: PreviewProps) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const draw = () => {
      if (!canvas.clientWidth || !canvas.clientHeight) return;
      const { width: w, height: h } = fitCamera(canvas.clientWidth, canvas.clientHeight, aspect);
      if (!w || !h) return;
      canvas.width = w;
      canvas.height = h;
      ctx.fillStyle = "#12161e";
      ctx.fillRect(0, 0, w, h);
      const camera = new THREE.PerspectiveCamera(sample.camera.fov, aspect, 0.05, 300);
      camera.position.set(...sample.camera.position);
      camera.lookAt(...sample.camera.target);
      camera.updateMatrixWorld();
      camera.updateProjectionMatrix();
      const project = (v: THREE.Vector3) => {
        const p = v.clone().project(camera);
        return [((p.x + 1) * w) / 2, ((1 - p.y) * h) / 2, p.z] as const;
      };
      const line = (a: THREE.Vector3, b: THREE.Vector3, color: string, width = 1) => {
        const p = project(a);
        const q = project(b);
        if (p[2] < -1 || p[2] > 1 || q[2] < -1 || q[2] > 1) return;
        ctx.strokeStyle = color;
        ctx.lineWidth = width;
        ctx.beginPath();
        ctx.moveTo(p[0], p[1]);
        ctx.lineTo(q[0], q[1]);
        ctx.stroke();
      };
      for (let i = -10; i <= 10; i++) {
        line(new THREE.Vector3(i, 0, -10), new THREE.Vector3(i, 0, 10), "#2a303c");
        line(new THREE.Vector3(-10, 0, i), new THREE.Vector3(10, 0, i), "#2a303c");
      }
      const shape = (size: Vec, position: Vec, rotation: Vec, color: string, kind: "box" | "capsule" | "sphere") => {
        const g =
          kind === "capsule"
            ? new THREE.CapsuleGeometry(Math.min(size[0], size[2]) / 2, Math.max(0, size[1] - Math.min(size[0], size[2])), 4, 8)
            : kind === "sphere"
              ? new THREE.SphereGeometry(0.5, 8, 6).scale(...size)
              : new THREE.BoxGeometry(...size);
        const edges = new THREE.EdgesGeometry(g);
        const vertices = edges.getAttribute("position");
        const euler = new THREE.Euler(...rotation);
        const translation = new THREE.Vector3(...position);
        for (let i = 0; i < vertices.count; i += 2) {
          const a = new THREE.Vector3().fromBufferAttribute(vertices, i).applyEuler(euler).add(translation);
          const b = new THREE.Vector3().fromBufferAttribute(vertices, i + 1).applyEuler(euler).add(translation);
          line(a, b, color, 2);
        }
        edges.dispose();
        g.dispose();
      };
      sample.landmarks.forEach((item) => shape(item.size, item.position, [0, 0, 0], "#6b7280", "box"));
      sample.objects.forEach((item, index) => {
        shape(item.size, item.position, item.rotation, item.color ?? STAGE_PALETTE[index % STAGE_PALETTE.length]!, item.shape);
        if (item.shape === "capsule") {
          const a = new THREE.Vector3(...item.position);
          const b = new THREE.Vector3(0, 0, Math.max(item.size[0], item.size[2]) * 1.7).applyEuler(new THREE.Euler(...item.rotation)).add(a);
          line(a, b, "#f8fafc", 2);
        }
      });
      ctx.font = "12px sans-serif";
      ctx.fillStyle = "#a3acb9";
      ctx.fillText("Canvas 透视投影 · WebGL 不可用", 12, 20);
      canvas.dataset.rendered = "true";
      canvas.dataset.frame = String(sample.frame);
    };
    const resize = new ResizeObserver(draw);
    resize.observe(canvas);
    draw();
    return () => resize.disconnect();
  }, [sample, aspect]);

  return <canvas ref={ref} style={{objectFit:"contain"}} aria-label="3D 实际代理画面" data-renderer="canvas-perspective" />;
}

export function StageView({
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
  const contributors = sampleStageContributors(snapshot.stage, plan, frame);
  const clipId = contributors.length === 1 ? contributors[0]?.clipId : undefined;
  const local = useMemo(() => editorRehearsal(snapshot, plan, clipId), [snapshot, plan, clipId]);
  const [choice, choose] = useState<{ scope:string; local:boolean }>();
  const scope = JSON.stringify([snapshot.project.id,snapshot.revision,clipId]);
  if (contributors.length > 1) {
    return (
      <div className="stage-dissolve" data-testid="stage-dissolve">
        <p>叠化的两个实际来源（不是最终合成画面）{snapshot.stage.studio?.plans.length ? "。局部排练请回 03 分镜核对。" : ""}</p>
        <div className="stage-dissolve-grid">
          {contributors.map((item, index) => (
            <article key={item.clipId}>
              <small
                className="tabular"
                data-weight-num={item.weightNumerator}
                data-weight-den={item.weightDenominator}
                data-source-tick={item.sourceTick}
              >
                {index === 0 ? "A" : "B（预滚）"} · {((100 * item.weightNumerator) / item.weightDenominator).toFixed(1)}% · 源{" "}
                {ticksToSeconds(item.sourceTick).toFixed(3)}s
              </small>
              {item.sample ? (
                <div className="stage-view">
                  <ThreePreview aspect={plan.width / plan.height} sample={item.sample} />
                </div>
              ) : (
                <p className="hint">该源时刻没有有效舞台关联；不伪造姿态。</p>
              )}
            </article>
          ))}
        </div>
      </div>
    );
  }
  const sample = sampleStageFrame(snapshot.stage, plan, frame);
  const span = plan.videoSpans.find((item) => frame >= item.outputStartFrame && frame < item.outputStartFrame + item.outputFrames);
  const sceneId = sample?.sceneId ?? snapshot.shots.find((shot) => shot.id === (span?.shotId ?? span?.clipId))?.sceneId;
  const scene = sceneId ? snapshot.stage.worlds.find((item) => item.sceneId === sceneId) : undefined;
  if (!sceneId) return <div className="monitor-empty">先采用视频镜头，才有可同步的场次时间。</div>;
  const showLocal = choice?.scope === scope ? choice.local : !sample;
  const switchView = (toLocal:boolean) => (
    <button type="button" style={{position:"absolute",right:8,top:8,zIndex:1}}
      onClick={() => choose({scope,local:toLocal})}>{toLocal?"查看局部排练":"查看场次 3D"}</button>
  );
  const pose = typeof local === "function" && showLocal ? local(frame) : undefined;
  if (pose) return (
    <div className="stage-view" data-testid="editor-local-rehearsal" data-clip-id={clipId}
      data-shot-id={pose.shotId} data-frame={frame} data-local-frame={pose.at} data-local-tick={pose.tick}>
      <ThreePreview aspect={plan.width / plan.height} sample={pose.sample} />
      {switchView(false)}
      <div className="stage-overlay">
        局部排练 · 只读简模 · 非实际回片 · {sample?"场次已绑定":"未绑定场次表演"}
        <br/>主帧 {frame} · 镜内 {pose.at} 帧（{ticksToSeconds(pose.tick).toFixed(3)}s）· {pose.action} · {pose.phase}
      </div>
    </div>
  );
  const localHint = typeof local === "function" && !showLocal ? switchView(true) :
    <small data-testid="editor-local-guidance">{typeof local === "string" ? local :
      local ? "本帧无法映射局部排练。" : "本镜没有已保存的局部排练。"}请到 03 分镜「局部排练与裁后实帧核对」复核。</small>;
  if (!sample && local && showLocal) return (
    <div className="monitor-empty">
      <strong>局部排练无法跟随当前剪辑</strong>
      {localHint}
      {switchView(false)}
    </div>
  );
  if (!sample && scene?.planning) {
    try {
      if (!span) throw Error("当前实际剪辑不存在");
      const binding = plannedStageBinding(snapshot, scene, span.clipId);
      return (
        <div className="monitor-empty">
          <strong>批准的场次调度尚未关联当前素材</strong>
          {localHint}
          <p>当前同镜头等长 1× 源区间可关联，不证明回片动作与计划一致。其它声音与剪点不变。</p>
          <button disabled={busy} onClick={() => edit({ type: "setStageBinding", binding }, "按批准计划关联实际媒体")}>
            按批准计划关联实际媒体
          </button>
        </div>
      );
    } catch (error) {
      return (
        <div className="monitor-empty">
          <strong>批准的 3D 调度需要核对关联</strong>
          {localHint}
          <p>{error instanceof Error ? error.message : String(error)}</p>
        </div>
      );
    }
  }
  if (!sample) {
    return (
      <div className="monitor-empty">
        <Box size={20} strokeWidth={1.75} aria-hidden="true" />
        <strong>此镜头没有可验证的场次 3D 绑定</strong>
        {localHint}
        {!scene && (
          <button
            className="primary"
            disabled={busy}
            onClick={() => {
              const setup = initialStage(snapshot, sceneId, () => crypto.randomUUID());
              edit({ type: "setSceneStage", ...setup }, "初始化场次 3D");
            }}
          >
            初始化场次 3D
          </button>
        )}
        {scene && (
          <>
            <p>当前媒体或源区间没有有效绑定；不会显示错误的表演时刻。</p>
            {span && (
              <button
                disabled={busy}
                onClick={() => {
                  const duration = snapshot.assets.find((asset) => asset.id === span.assetId)?.durationTick ?? span.sourceOutTick;
                  edit(
                    {
                      type: "setSceneStage",
                      stage: { ...scene, durationTick: scene.durationTick + duration },
                      bindings: [
                        {
                          clipId: span.clipId,
                          assetId: span.assetId,
                          shotId: span.shotId ?? span.clipId,
                          sceneId,
                          cameraId: scene.cameras[0]!.id,
                          sourceInTick: 0,
                          sourceOutTick: duration,
                          performanceInTick: scene.durationTick,
                          performanceOutTick: scene.durationTick + duration,
                        },
                      ],
                    },
                    "绑定当前媒体到新表演区间",
                  );
                }}
              >
                绑定当前媒体到新表演区间
              </button>
            )}
          </>
        )}
      </div>
    );
  }
  let oldPlan = false;
  if (scene?.planning) {
    try {
      assertCurrentStagePlan(scene, stagePlanningContext(snapshot, scene.sceneId));
    } catch {
      oldPlan = true;
    }
  }
  return (
    <div
      className="stage-view"
      data-testid="stage-sample"
      data-frame={sample.frame}
      data-source-tick={sample.sourceTick}
      data-performance-tick={sample.performanceTick}
      data-clip-id={sample.clipId}
      data-camera-x={sample.camera.position[0]}
    >
      <ThreePreview aspect={plan.width / plan.height} sample={sample} />
      {typeof local === "function" && switchView(true)}
      <div className="stage-overlay">
        3D 本地代理 · 机位：{sample.camera.name} · FOV {sample.camera.fov}°{oldPlan ? " · 历史调度" : ""}
        <br />
        主帧 {sample.frame} · 源时刻 {ticksToSeconds(sample.sourceTick).toFixed(3)}s · 场次表演 {ticksToSeconds(sample.performanceTick).toFixed(3)}s
        {typeof local === "string" && <><br/>{localHint}</>}
      </div>
    </div>
  );
}
