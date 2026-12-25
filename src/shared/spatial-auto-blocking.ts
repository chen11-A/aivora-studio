import type { Asset, CameraMove, ProjectWorkspace, Scene, Shot, ShotScale } from "./types/domain";
import type {
  SceneSpatialWorld,
  ShotSpatialBlocking,
  SpatialActorPose,
  SpatialActorTrack,
  SpatialCameraPose,
  SpatialPropKind,
  SpatialTerrainPreset,
  Vec3Tuple,
} from "./types/spatial-stage";

export {
  applyCameraRigPreset,
  CAMERA_RIG_PRESETS,
  compileSpatialBlockingPromptLine,
  evaluate180AxisContinuity,
  mirrorCameraBackToSafeAxis,
  projectActorScreenNdcX,
  type AxisContinuityReport,
  type CameraRigPresetId,
} from "./spatial-camera-axis";

const ACTOR_PALETTE = ["#38bdf8", "#f8fafc", "#f59e0b", "#a78bfa", "#34d399", "#fb7185"] as const;

function fnv1aHex(raw: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0xcbf29ce4;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 0x01000193);
    h2 = Math.imul(h2 ^ (ch ^ ((i + 1) & 0xff)), 0x01000193);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, "0")}${(h2 >>> 0).toString(16).padStart(8, "0")}`;
}

export function computeSpatialBlockingDigest(blocking: ShotSpatialBlocking): string {
  const payload = JSON.stringify({
    terrainPreset: blocking.terrainPreset,
    renderPass: blocking.renderPass,
    actors: blocking.actors.map((a) => ({
      assetId: a.assetId,
      colorHex: a.colorHex,
      startPos: a.startPos.map((n) => Number(n.toFixed(2))),
      endPos: a.endPos.map((n) => Number(n.toFixed(2))),
      yawDeg: Math.round(a.yawDeg),
      actionPose: a.actionPose,
      propKind: a.propKind,
    })),
    cameraStart: blocking.cameraStart,
    cameraEnd: blocking.cameraEnd,
    lightAzimuthDeg: Math.round(blocking.lightAzimuthDeg),
    lightElevationDeg: Math.round(blocking.lightElevationDeg),
  });
  return fnv1aHex(payload);
}

export function isSpatialBlockingBakeStale(blocking: ShotSpatialBlocking | null | undefined): boolean {
  if (!blocking || !(blocking.bakedRefVideoPath || blocking.bakedFirstFramePath || blocking.bakedLastFramePath)) return false;
  if (!blocking.bakedDigest) return true;
  return computeSpatialBlockingDigest(blocking) !== blocking.bakedDigest;
}

export function shouldRecommendSpatialBlocking(
  shot: Shot,
  castAssets: ReadonlyArray<Asset>,
): boolean {
  const charIds = new Set(castAssets.filter((a) => a.kind === "character").map((a) => a.id));
  const onScreenChars = shot.characterAssetIds.filter((id) => charIds.has(id));
  if (onScreenChars.length >= 2) return true;
  const text = `${shot.title} ${shot.visualPrompt}`;
  if (/(对峙|斗法|施法|挥剑|对撞|碰撞|交锋|追逐|越肩|反拍|绕拍|冲向|转身走向)/u.test(text)) {
    return true;
  }
  return shot.cameraMove === "跟拍" || shot.cameraMove === "横摇";
}

export function inferTerrainPresetFromScene(
  scene?: Pick<Scene, "title" | "summary"> | null,
  sceneAsset?: Pick<Asset, "name" | "description" | "spatialWorld"> | null,
): SpatialTerrainPreset {
  if (sceneAsset?.spatialWorld?.terrainPreset) {
    return sceneAsset.spatialWorld.terrainPreset;
  }
  const combined = `${scene?.title ?? ""} ${scene?.summary ?? ""} ${sceneAsset?.name ?? ""} ${sceneAsset?.description ?? ""}`;
  if (/(断桥|石桥|拱桥|木桥|桥心|桥头)/u.test(combined)) return "bridge";
  if (/(洞窟|石窟|山洞|仙魔洞|地宫|石室|墓穴|秘境)/u.test(combined)) return "cave";
  if (/(山脊|悬崖|绝壁|崖壁|峰顶|山巅|高台)/u.test(combined)) return "ridge";
  if (/(河滩|卵石|浅滩|溪畔|河畔|岸滩)/u.test(combined)) return "riverbank";
  if (/(码头|渡口|栈桥|渡船|江岸|河岸|水岸|甲板)/u.test(combined)) return "pier";
  if (/(室内|屋内|书店|铺子|钟表铺|客栈|大殿|房内|阁楼|窗前)/u.test(combined)) return "indoor_room";
  if (/(街|巷|胡同|长廊|坊市|古道)/u.test(combined)) return "alley";
  return "flat";
}

export function inferLightAnglesFromNotes(
  lightingNotes?: string | null,
  world?: SceneSpatialWorld | null,
): { lightAzimuthDeg: number; lightElevationDeg: number } {
  if (world) {
    return {
      lightAzimuthDeg: world.lightAzimuthDeg,
      lightElevationDeg: world.lightElevationDeg,
    };
  }
  const note = lightingNotes ?? "";
  let azimuth = -45;
  let elevation = 42;
  if (/(右后|右上方|东窗|右侧逆)/u.test(note)) azimuth = 130;
  else if (/(左后|北墙|北窗|左侧逆|冷月)/u.test(note)) azimuth = -130;
  else if (/(右侧|右方)/u.test(note)) azimuth = 55;
  else if (/(左侧|左方)/u.test(note)) azimuth = -55;
  else if (/(正逆光|背后)/u.test(note)) azimuth = 175;
  if (/(顶光|正午|高空)/u.test(note)) elevation = 72;
  else if (/(夕阳|黄昏|低角度|斜射)/u.test(note)) elevation = 22;
  return { lightAzimuthDeg: azimuth, lightElevationDeg: elevation };
}

// Only infer blocking from attributable affirmative clauses. This is not a
// narrative parser: uncertain subjects and unnamed group actions remain manual.
const NEGATED_ACTION = /(?:不|未|没有|别|莫|拒绝|禁止|避免|无需|无须)/u;
const CONVERGING_ACTION = /(?:对撞|碰撞|交锋|冲向桥心|合击|近身交手)/u;

function inferActorActionClauses(text: string, onScreen: Asset[], knownActors: Asset[]) {
  const byActor = new Map(onScreen.map((actor) => [actor.id, [] as string[]]));
  const actorNames = [...knownActors].sort((a, b) => b.name.length - a.name.length);
  let converging = false;
  for (const clause of text.split(/[，。；！？、,;.!?：:\n]/u).map((part) => part.trim())) {
    if (!clause) continue;
    let action = clause.replace(/^(?:画面)?[左右](?:侧|边|方)?(?:的|有)?/u, "");
    const subjects: Asset[] = [];
    for (;;) {
      const actor = actorNames.find(({ name }) => action.startsWith(name));
      if (!actor) break;
      subjects.push(actor);
      action = action.slice(actor.name.length);
      const conjunction = /^(?:与|和|及|跟)/u.exec(action)?.[0];
      if (!conjunction || !actorNames.some(({ name }) => action.slice(conjunction.length).startsWith(name))) break;
      action = action.slice(conjunction.length);
    }
    if (subjects.length === 0 && onScreen.length === 1 &&
      /^(?:振翅|飞掠|飞出|俯冲|伏地|倒地|躺下|跌倒|坐下|盘坐|站起|施法|掐诀|挥剑|迈步|缓步|走向)/u.test(action)) {
      subjects.push(onScreen[0]!);
    }
    if (NEGATED_ACTION.test(action) || actorNames.some(({ name }) => action.includes(name))) continue;
    // Watching another subject act is not itself the watched action.
    if (/^(?:只见|目睹|看见|看到|望见|听见|看着|望着|注视|发现)/u.test(action)) continue;
    // A relative phrase ("李七夜身旁的鸟…") does not identify the named actor as mover.
    if (/^(?:身旁|旁边|身边|背后|身后|脚下|面前|头顶|周围|的身旁|的背后)/u.test(action)) continue;
    const namedOnScreen = subjects.filter(({ id }) => byActor.has(id));
    for (const { id } of namedOnScreen) byActor.get(id)!.push(action);
    if (new Set(namedOnScreen.map(({ id }) => id)).size >= 2 &&
      namedOnScreen.length === onScreen.length && CONVERGING_ACTION.test(action)) converging = true;
  }
  return { byActor, converging };
}

function inferPoseAndProp(text: string, assetDesc: string): {
  pose: SpatialActorPose;
  prop: SpatialPropKind;
} {
  const combined = `${text} ${assetDesc}`;
  let prop: SpatialPropKind = "none";
  if (/(剑|刀|刃)/u.test(combined)) prop = "sword";
  else if (/(灯笼|提灯|马灯|油灯)/u.test(combined)) prop = "lantern";
  else if (/(书|卷|信|怀表|钥匙)/u.test(combined)) prop = "scroll";

  let pose: SpatialActorPose = "idle";
  if (/(振翅|飞掠|掠过|飞出|俯冲|凌空|御剑|浮空|高飞)/u.test(text)) pose = "fly";
  else if (/(倒地|躺|伏地|落水|摔倒|趴在)/u.test(text)) pose = "prone";
  else if (/(坐下|盘坐|跪坐|席地|坐在)/u.test(text)) pose = "sit";
  else if (/(施法|掐诀|结印|法印|灵力|术法|符)/u.test(text)) pose = "cast_spell";
  else if (/(挥剑|斩|劈|刺|剑气|出剑)/u.test(text)) pose = "slash";
  else if (/(冲|撞|对撞|突进|扑|跃)/u.test(text)) pose = "charge";
  else if (/(走|迈步|步入|登船|转身离开|缓步)/u.test(text)) pose = "walk";
  return { pose, prop };
}

function cameraDistanceAndFovForScale(scale: ShotScale): { dist: number; fovDeg: number; height: number } {
  switch (scale) {
    case "远景":
      return { dist: 9.2, fovDeg: 38, height: 2.6 };
    case "全景":
      return { dist: 6.4, fovDeg: 44, height: 1.85 };
    case "中景":
      return { dist: 4.3, fovDeg: 46, height: 1.55 };
    case "近景":
      return { dist: 2.8, fovDeg: 40, height: 1.52 };
    case "特写":
      return { dist: 1.85, fovDeg: 34, height: 1.55 };
  }
}

function buildCameraMotionPair(
  basePos: Vec3Tuple,
  baseTarget: Vec3Tuple,
  fovDeg: number,
  move: CameraMove,
): { cameraStart: SpatialCameraPose; cameraEnd: SpatialCameraPose } {
  const [px, py, pz] = basePos;
  const [tx, ty, tz] = baseTarget;
  const dx = tx - px;
  const dz = tz - pz;
  const start: Vec3Tuple = [px, py, pz];
  const end: Vec3Tuple = [px, py, pz];
  const endTarget: Vec3Tuple = [tx, ty, tz];

  if (move === "缓推") {
    end[0] = Number((px + dx * 0.24).toFixed(2));
    end[2] = Number((pz + dz * 0.24).toFixed(2));
  } else if (move === "缓拉") {
    end[0] = Number((px - dx * 0.24).toFixed(2));
    end[2] = Number((pz - dz * 0.24).toFixed(2));
  } else if (move === "横摇") {
    start[0] = Number((px - 0.75).toFixed(2));
    end[0] = Number((px + 0.75).toFixed(2));
    endTarget[0] = Number((tx + 0.45).toFixed(2));
  } else if (move === "跟拍") {
    start[0] = Number((px - 0.6).toFixed(2));
    end[0] = Number((px + 0.6).toFixed(2));
    end[2] = Number((pz + dz * 0.16).toFixed(2));
  } else if (move === "微摇") {
    end[0] = Number((px + 0.22).toFixed(2));
    end[1] = Number((py + 0.08).toFixed(2));
  }

  return {
    cameraStart: { position: start, target: baseTarget, fovDeg },
    cameraEnd: { position: end, target: endTarget, fovDeg },
  };
}

function autoInferShotBlockingInternal(
  workspace: ProjectWorkspace,
  shot: Shot,
  prevByAssetId: ReadonlyMap<string, SpatialActorTrack>,
  latestMultiActorBlocking: ShotSpatialBlocking | null,
): ShotSpatialBlocking {
  const scene = workspace.scenes.find((s) => s.id === shot.sceneId) ?? null;
  const sceneAsset =
    workspace.assets.find((a) => a.id === scene?.locationAssetId && a.kind === "scene") ??
    workspace.assets.find((a) => shot.characterAssetIds.includes(a.id) && a.kind === "scene") ??
    null;
  const terrainPreset = inferTerrainPresetFromScene(scene, sceneAsset);
  const { lightAzimuthDeg, lightElevationDeg } = inferLightAnglesFromNotes(
    sceneAsset?.lightingNotes,
    sceneAsset?.spatialWorld ?? null,
  );

  const allChars = workspace.assets.filter((a) => a.kind === "character");
  let shotChars = shot.characterAssetIds
    .map((id) => allChars.find((a) => a.id === id))
    .filter((a): a is Asset => Boolean(a));

  const promptText = `${shot.title} ${shot.visualPrompt}`;
  if (shotChars.length === 0) {
    shotChars = allChars.filter((c) => promptText.includes(c.name)).slice(0, 3);
  }
  const isMultiPartyAction =
    /(两人|双方|二人|两道剑光|激烈碰撞|对撞|碰撞|交锋|合击|对峙)/u.test(promptText);
  if (shotChars.length === 0 && isMultiPartyAction) {
    if (latestMultiActorBlocking && latestMultiActorBlocking.actors.length >= 2) {
      shotChars = latestMultiActorBlocking.actors
        .map((act) => allChars.find((c) => c.id === act.assetId))
        .filter((a): a is Asset => Boolean(a));
    } else if (prevByAssetId.size >= 2) {
      shotChars = [...prevByAssetId.keys()]
        .map((id) => allChars.find((c) => c.id === id))
        .filter((a): a is Asset => Boolean(a))
        .slice(0, 2);
    } else if (allChars.length >= 2) {
      shotChars = allChars.slice(0, 2);
    }
  }

  const sortedChars = [...shotChars].sort((a, b) => {
    const prevA = prevByAssetId.get(a.id);
    const prevB = prevByAssetId.get(b.id);
    if (prevA && prevB && Math.abs(prevA.endPos[0] - prevB.endPos[0]) > 0.05) {
      return prevA.endPos[0] - prevB.endPos[0];
    }
    const lrScore = (name: string) => {
      if (new RegExp(`(左[侧边方]?[^，。；]{0,6}${name}|${name}[^，。；]{0,6}在左)`, "u").test(promptText)) return -1;
      if (new RegExp(`(右[侧边方]?[^，。；]{0,6}${name}|${name}[^，。；]{0,6}在右)`, "u").test(promptText)) return 1;
      return 0;
    };
    const diff = lrScore(a.name) - lrScore(b.name);
    if (diff !== 0) return diff;
    const posA = promptText.indexOf(a.name);
    const posB = promptText.indexOf(b.name);
    if (posA >= 0 && posB >= 0 && posA !== posB) return posA - posB;
    return 0;
  });

  const count = sortedChars.length;
  const { byActor, converging: isConverging } = inferActorActionClauses(shot.visualPrompt, sortedChars, allChars);
  const actors: SpatialActorTrack[] = sortedChars.map((charAsset, idx) => {
    const prev = prevByAssetId.get(charAsset.id);
    const defaultX = count === 1 ? 0 : Number(((idx - (count - 1) / 2) * 3.2).toFixed(2));
    const startX = prev ? prev.endPos[0] : defaultX;
    const startZ = prev ? prev.endPos[2] : 0;
    const actorText = (byActor.get(charAsset.id) ?? []).join(" ");
    const { pose, prop } = inferPoseAndProp(actorText, charAsset.description);
    const startY = prev ? prev.endPos[1] : pose === "fly" ? 2.2 : 0;
    let endX = startX;
    let endY = pose === "fly" ? Math.max(2.2, Number((startY + 0.35).toFixed(2))) : startY;
    if (isConverging && count >= 2) {
      endX = startX < 0 ? -0.65 : startX > 0 ? 0.65 : 0;
    } else if (pose === "fly") {
      const dx = count > 1 ? Math.min(1.6, Math.abs(startX) * 0.55) : 1.6;
      endX = Number((startX + (startX <= 0 ? dx : -dx)).toFixed(2));
      if (/(俯冲|降落|扑向)/u.test(actorText)) endY = 0.6;
    } else if (pose === "charge") {
      endX = startX < 0 ? Number((startX + 1.1).toFixed(2)) : Number((startX - 1.1).toFixed(2));
    } else if (pose === "walk") {
      endX = Number((startX + (startX <= 0 ? 0.65 : -0.65)).toFixed(2));
    }
    const yawDeg = prev ? prev.yawDeg : count >= 2 ? (startX <= 0 ? 90 : -90) : 0;
    const paletteIdx = Math.max(0, allChars.findIndex((c) => c.id === charAsset.id));
    return {
      assetId: charAsset.id,
      label: charAsset.name,
      colorHex: prev?.colorHex ?? ACTOR_PALETTE[paletteIdx % ACTOR_PALETTE.length]!,
      startPos: [startX, startY, startZ],
      endPos: [endX, endY, startZ],
      yawDeg,
      actionPose: isConverging && pose === "idle" ? "charge" : pose,
      propKind: prev && prop === "none" ? prev.propKind : prop,
    };
  });

  const actorCenterY = (act: SpatialActorTrack) =>
    Number((act.startPos[1] + (act.actionPose === "prone" ? 0.35 : act.actionPose === "sit" ? 0.85 : 1.35)).toFixed(2));

  const baseScale = isConverging && actors.length >= 2 && shot.scale === "特写" ? "中景" : shot.scale;
  const { dist, fovDeg, height } = cameraDistanceAndFovForScale(baseScale);
  let focusTarget: Vec3Tuple = [0, 1.32, 0];
  if (actors.length === 1) {
    focusTarget = [actors[0]!.startPos[0], actorCenterY(actors[0]!), actors[0]!.startPos[2]];
  } else if (!isConverging && (shot.scale === "近景" || shot.scale === "特写") && actors.length >= 2) {
    const focused =
      actors.find((a) => shot.speaker === a.label || shot.title.includes(a.label)) ?? actors[0]!;
    focusTarget = [focused.startPos[0], actorCenterY(focused), focused.startPos[2]];
  } else if (actors.length >= 2) {
    const avgY = actors.reduce((acc, a) => acc + actorCenterY(a), 0) / actors.length;
    focusTarget = [0, Number(avgY.toFixed(2)), 0];
  }
  const camY = Number(Math.max(height, focusTarget[1] + 0.25).toFixed(2));
  const baseCamPos: Vec3Tuple = [focusTarget[0], camY, Number((focusTarget[2] + dist).toFixed(2))];
  const { cameraStart, cameraEnd } = buildCameraMotionPair(
    baseCamPos,
    focusTarget,
    fovDeg,
    shot.cameraMove,
  );

  return {
    terrainPreset,
    renderPass: "clay_color",
    actors,
    cameraStart,
    cameraEnd,
    lightAzimuthDeg,
    lightElevationDeg,
    bakedRefVideoPath: null,
    bakedFirstFramePath: null,
    bakedLastFramePath: null,
    bakedDigest: null,
  };
}

/**
 * Inherits the previous shot's ending actor positions, facing yaw, and (when same scene)
 * terrain + key-light anchor without overwriting the current shot's camera framing.
 */
export function inheritPrevShotEndBlocking(
  current: ShotSpatialBlocking,
  prev: ShotSpatialBlocking,
  sameScene = true,
): ShotSpatialBlocking {
  const prevById = new Map(prev.actors.map((a) => [a.assetId, a]));
  const nextActors = current.actors.map((actor) => {
    const p = prevById.get(actor.assetId);
    if (!p) return actor;
    const dx = actor.endPos[0] - actor.startPos[0];
    const dy = actor.endPos[1] - actor.startPos[1];
    const dz = actor.endPos[2] - actor.startPos[2];
    const startPos: Vec3Tuple = [p.endPos[0], p.endPos[1], p.endPos[2]];
    const endPos: Vec3Tuple = [
      Number((startPos[0] + dx).toFixed(2)),
      Number(Math.max(0, startPos[1] + dy).toFixed(2)),
      Number((startPos[2] + dz).toFixed(2)),
    ];
    return {
      ...actor,
      startPos,
      endPos,
      yawDeg: p.yawDeg,
      propKind: actor.propKind === "none" ? p.propKind : actor.propKind,
    };
  });
  return {
    ...current,
    ...(sameScene
      ? {
          terrainPreset: prev.terrainPreset,
          lightAzimuthDeg: prev.lightAzimuthDeg,
          lightElevationDeg: prev.lightElevationDeg,
        }
      : {}),
    actors: nextActors,
  };
}

export function resolveSceneUpstreamSpatialContext(
  workspace: ProjectWorkspace,
  shot: Shot,
): {
  latestMultiActorBlocking: ShotSpatialBlocking | null;
  latestActorById: Map<string, SpatialActorTrack>;
} {
  const sameSceneShots = workspace.shots
    .filter((s) => s.episodeId === shot.episodeId && s.sceneId === shot.sceneId)
    .sort((a, b) => a.orderIndex - b.orderIndex);
  const idx = sameSceneShots.findIndex((s) => s.id === shot.id);
  const preceding = idx > 0 ? sameSceneShots.slice(0, idx) : [];

  const latestActorById = new Map<string, SpatialActorTrack>();
  let latestMultiActorBlocking: ShotSpatialBlocking | null = null;

  for (const pShot of preceding) {
    const pBlocking: ShotSpatialBlocking =
      pShot.spatialBlocking ??
      autoInferShotBlockingInternal(workspace, pShot, latestActorById, latestMultiActorBlocking);
    for (const act of pBlocking.actors) {
      latestActorById.set(act.assetId, act);
    }
    if (pBlocking.actors.length >= 2) {
      latestMultiActorBlocking = pBlocking;
    }
  }
  return { latestMultiActorBlocking, latestActorById };
}

export function autoInferShotBlocking(input: {
  workspace: ProjectWorkspace;
  shot: Shot;
  prevShot?: Shot | null;
}): ShotSpatialBlocking {
  const { workspace, shot, prevShot } = input;
  const upstream = resolveSceneUpstreamSpatialContext(workspace, shot);
  if (prevShot && prevShot.sceneId === shot.sceneId && prevShot.spatialBlocking) {
    for (const act of prevShot.spatialBlocking.actors) {
      upstream.latestActorById.set(act.assetId, act);
    }
    if (prevShot.spatialBlocking.actors.length >= 2) {
      upstream.latestMultiActorBlocking = prevShot.spatialBlocking;
    }
  }
  return autoInferShotBlockingInternal(
    workspace,
    shot,
    upstream.latestActorById,
    upstream.latestMultiActorBlocking,
  );
}


// Opening the stage is a review, not a request to regenerate saved blocking.
export function resolveInitialSpatialBlocking(input: Parameters<typeof autoInferShotBlocking>[0]): ShotSpatialBlocking {
  return input.shot.spatialBlocking ?? autoInferShotBlocking(input);
}
