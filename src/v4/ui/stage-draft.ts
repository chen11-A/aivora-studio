import type { Snapshot } from "../app/contracts";
import { currentDirectorProposal, currentOutline, type FilmBeat, type FilmEntity } from "../film";
import type { PoseKeyframe, SceneStage, StageBinding, StageCamera, StageLandmark, StageObject, Vec3 } from "../stage";
import { TICKS_PER_SECOND } from "../timeline";

function inferSceneLandmarks(sceneTitle: string, locationName: string | undefined, makeId: () => string): StageLandmark[] {
  const label = `${sceneTitle} ${locationName ?? ""}`;
  if (/书店|图书馆|书房|学堂/u.test(label)) {
    return [
      { id: makeId(), name: "后墙通顶书架", position: [0, 1.35, -3.2], size: [4.6, 2.7, 0.35] },
      { id: makeId(), name: "中央收银木柜台", position: [-0.8, 0.55, 0.4], size: [1.8, 1.1, 0.7] },
      { id: makeId(), name: "街面玻璃门框", position: [2.4, 1.2, 2.2], size: [1.2, 2.4, 0.2] },
    ];
  }
  if (/洞|崖|碑|遗迹|山|殿/u.test(label)) {
    return [
      { id: makeId(), name: "残碑核心高台", position: [0, 1.4, -3.0], size: [2.6, 2.8, 0.6] },
      { id: makeId(), name: "左侧岩壁石柱", position: [-2.6, 1.6, -1.0], size: [0.9, 3.2, 0.9] },
      { id: makeId(), name: "洞口石阶通道", position: [2.2, 0.4, 2.5], size: [1.8, 0.8, 1.4] },
    ];
  }
  if (/街|巷|桥|路|雨夜|广场/u.test(label)) {
    return [
      { id: makeId(), name: "远景街角建筑立面", position: [0, 1.6, -3.8], size: [5.2, 3.2, 0.4] },
      { id: makeId(), name: "街边路灯灯柱", position: [1.9, 1.5, 0.8], size: [0.22, 3.0, 0.22] },
      { id: makeId(), name: "巷口台阶边沿", position: [-2.0, 0.25, 1.6], size: [2.0, 0.5, 1.0] },
    ];
  }
  return [
    { id: makeId(), name: "后方主景墙面", position: [0, 1.25, -3.0], size: [4.2, 2.5, 0.28] },
    { id: makeId(), name: "前景参照案台", position: [-0.9, 0.45, 0.6], size: [1.4, 0.9, 0.65] },
    { id: makeId(), name: "侧方出入口标记", position: [2.3, 1.1, 1.8], size: [1.0, 2.2, 0.22] },
  ];
}

function buildEntityKeyframes(
  entity: FilmEntity,
  index: number,
  sceneBeats: readonly FilmBeat[],
  beatTimings: readonly { beat: FilmBeat; startTick: number; endTick: number }[],
  durationTick: number,
): PoseKeyframe[] {
  const isChar = entity.kind === "character";
  const baseY = isChar ? 0.9 : 0.35;
  const baseX = Number((index * 1.2 - 1.0).toFixed(2));
  let curPos: Vec3 = [baseX, baseY, isChar ? 0.4 : 0.55];
  let curRotY = index % 2 === 0 ? 0.18 : -0.22;

  const keyframes: PoseKeyframe[] = [
    { tick: 0, position: [...curPos], rotation: [0, Number(curRotY.toFixed(3)), 0] },
  ];

  for (const item of beatTimings) {
    const { beat, startTick, endTick } = item;
    const text = beat.text;
    const involvesEntity =
      beat.speakerId === entity.id ||
      Boolean(beat.characterIds?.includes(entity.id)) ||
      Boolean(beat.props?.includes(entity.id)) ||
      text.includes(entity.name);
    if (!involvesEntity || startTick <= 0 || startTick >= durationTick) continue;

    let moved = false;
    if (isChar) {
      if (/推门|走进|踏入|进入|来到/u.test(text)) {
        curPos = [Number((baseX + 0.6).toFixed(2)), baseY, 1.4];
        curRotY = -0.35;
        moved = true;
      } else if (/走近|走到|上前|靠近|递过|交给/u.test(text)) {
        curPos = [Number((baseX * 0.45).toFixed(2)), baseY, -0.2];
        curRotY = index % 2 === 0 ? 0.42 : -0.42;
        moved = true;
      } else if (/转身|回身|回头|离开|退后/u.test(text)) {
        curPos = [Number((curPos[0] + (index % 2 === 0 ? -0.5 : 0.5)).toFixed(2)), baseY, Number((curPos[2] + 0.6).toFixed(2))];
        curRotY = Number((curRotY + Math.PI * 0.75).toFixed(3));
        moved = true;
      } else if (/坐下|蹲下|俯身|擦拭/u.test(text)) {
        curPos = [curPos[0], 0.62, curPos[2]];
        moved = true;
      } else if (beat.kind === "dialogue") {
        curRotY = index % 2 === 0 ? 0.28 : -0.28;
        moved = true;
      }
    } else {
      // Prop motion: when picked up / handed over / placed down
      if (/取出|拿起|递过|交给|翻开|举起/u.test(text)) {
        curPos = [0, 0.95, 0.15];
        curRotY = Number((curRotY + 0.4).toFixed(3));
        moved = true;
      } else if (/放下|靠在|压在/u.test(text)) {
        curPos = [-0.75, 0.92, 0.4];
        moved = true;
      }
    }

    if (moved) {
      const targetTick = Math.min(durationTick, Math.max(1, Math.floor((startTick + endTick) / 2)));
      if (!keyframes.some((k) => k.tick === targetTick)) {
        keyframes.push({
          tick: targetTick,
          position: [...curPos],
          rotation: [0, Number(curRotY.toFixed(3)), 0],
        });
      }
    }
  }

  keyframes.sort((a, b) => a.tick - b.tick);
  // Keep deterministic 2nd pose when scene has multiple beats even if verbs were subtle, so 3D blocking reflects narrative progression.
  if (keyframes.length === 1 && sceneBeats.length >= 2 && isChar && durationTick >= TICKS_PER_SECOND * 2) {
    const midTick = Math.floor(durationTick / 2);
    keyframes.push({
      tick: midTick,
      position: [Number((baseX * 0.75).toFixed(2)), baseY, 0.1],
      rotation: [0, Number((-curRotY).toFixed(3)), 0],
    });
  }
  return keyframes;
}

/**
 * Generates a script-driven 3D continuous performance world (R3 F07):
 * - Binds timeline clips in the scene to continuous performance ticks.
 * - Derives multi-keyframe character & prop blocking trajectories from `FilmBeat` action verbs & dialogue turns.
 * - Populates scene-appropriate architectural landmarks and a 3-camera rig (`场次主机位` at X=5 + `正反打中景机位` + `特写情绪机位`).
 */
export function initialStage(
  snapshot: Snapshot,
  sceneId: string,
  makeId: () => string,
): { stage: SceneStage; bindings: StageBinding[] } {
  const clips = snapshot.timeline.tracks.find((track) => track.kind === "video")?.clips ?? [];
  const mainCameraId = makeId();
  const reverseCameraId = makeId();
  const closeupCameraId = makeId();

  let durationTick = 0;
  const bindings: StageBinding[] = [];
  const used = new Set<string>();
  const shotWindowByShotId = new Map<string, { startTick: number; endTick: number }>();

  for (const clip of clips) {
    const shotId = clip.shotId ?? clip.id;
    if (snapshot.shots.find((shot) => shot.id === shotId)?.sceneId !== sceneId) continue;
    const key = JSON.stringify([shotId, clip.assetId]);
    if (used.has(key)) continue;
    used.add(key);
    const sourceOutTick = snapshot.assets.find((asset) => asset.id === clip.assetId)?.durationTick ?? clip.sourceOutTick;
    const perfIn = durationTick;
    const perfOut = durationTick + sourceOutTick;
    bindings.push({
      clipId: clip.id,
      assetId: clip.assetId,
      shotId,
      sceneId,
      cameraId: mainCameraId,
      sourceInTick: 0,
      sourceOutTick,
      performanceInTick: perfIn,
      performanceOutTick: perfOut,
    });
    shotWindowByShotId.set(shotId, { startTick: perfIn, endTick: perfOut });
    durationTick = perfOut;
  }
  durationTick = Math.max(durationTick, TICKS_PER_SECOND);

  const outline = snapshot.film.outline?.scriptRevision === snapshot.film.scriptRevision ? currentOutline(snapshot.film) : undefined;
  const proposal = currentDirectorProposal(snapshot.film);
  const sceneRecord = snapshot.scenes.find((s) => s.id === sceneId) ?? outline?.scenes.find((s) => s.id === sceneId);
  const locationName = outline?.entities.find((e) => e.id === sceneRecord?.locationId)?.name;

  const sceneBeats = outline?.beats.filter((beat) => beat.sceneId === sceneId) ?? [];
  const refs = new Set(
    sceneBeats.flatMap((beat) => [
      ...(beat.characterIds ?? []),
      ...(beat.props ?? []),
      ...(beat.speakerId ? [beat.speakerId] : []),
    ]),
  );
  const entities = outline?.entities.filter((entity) => refs.has(entity.id) && entity.kind !== "location") ?? [];

  // Map each scene beat onto performance ticks via its owning shot window (or uniform fallback).
  const beatTimings = sceneBeats.map((beat, idx) => {
    const ownerShot = proposal?.shots.find((s) => s.sceneId === sceneId && s.beatIds.includes(beat.id));
    const win = ownerShot ? shotWindowByShotId.get(ownerShot.id) : undefined;
    if (win) return { beat, startTick: win.startTick, endTick: win.endTick };
    const slice = Math.floor(durationTick / Math.max(1, sceneBeats.length));
    return { beat, startTick: idx * slice, endTick: Math.min(durationTick, (idx + 1) * slice) };
  });

  const objects: StageObject[] = entities.map((entity, index) => ({
    id: makeId(),
    entityId: entity.id,
    shape: entity.kind === "character" ? "capsule" : "box",
    size: entity.kind === "character" ? [0.6, 1.8, 0.6] : [0.35, 0.35, 0.35],
    keyframes: buildEntityKeyframes(entity, index, sceneBeats, beatTimings, durationTick),
  }));

  // Keep cameras[0] ("场次主机位") at X=5 across tick 0 so existing stage smoke tests and wide establishing coverage remain exact!
  const cameras: StageCamera[] = [
    {
      id: mainCameraId,
      name: "场次主机位",
      fov: 48,
      keyframes: [{ tick: 0, position: [5, 3.4, 7], target: [0, 1, 0] }],
    },
    {
      id: reverseCameraId,
      name: "正反打中景机位",
      fov: 38,
      keyframes: [
        { tick: 0, position: [-2.8, 1.72, 4.2], target: [0.3, 1.15, 0] },
      ],
    },
    {
      id: closeupCameraId,
      name: "特写情绪机位",
      fov: 28,
      keyframes: [
        { tick: 0, position: [1.4, 1.58, 2.5], target: [-0.2, 1.25, 0.1] },
      ],
    },
  ];

  const landmarks = inferSceneLandmarks(sceneRecord?.title ?? "", locationName, makeId);

  return {
    stage: {
      sceneId,
      durationTick,
      objects,
      cameras,
      landmarks,
    },
    bindings,
  };
}
