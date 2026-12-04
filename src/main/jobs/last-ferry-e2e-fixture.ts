import { readFileSync } from "node:fs";
import path from "node:path";
import { runMediaBinary } from "../media/ffmpeg-locator";
import type { ProjectStore } from "../storage/project-store";

export async function makeDistinctColorPng(
  ffmpegPath: string,
  outPath: string,
  hexColor: string,
): Promise<Buffer> {
  await runMediaBinary(ffmpegPath, [
    "-hide_banner",
    "-nostdin",
    "-y",
    "-f",
    "lavfi",
    "-i",
    `color=c=${hexColor}:s=64x64:d=0.1`,
    "-frames:v",
    "1",
    outPath,
  ]);
  return readFileSync(outPath);
}

export async function makeTwoPhaseVideoMp4(
  ffmpegPath: string,
  outPath: string,
  adoptedColor: string,
  discardedTailColor: string,
): Promise<Buffer> {
  await runMediaBinary(ffmpegPath, [
    "-hide_banner",
    "-nostdin",
    "-y",
    "-f",
    "lavfi",
    "-i",
    `color=c=${adoptedColor}:s=160x90:r=24:d=3.6`,
    "-f",
    "lavfi",
    "-i",
    `color=c=${discardedTailColor}:s=160x90:r=24:d=1.4`,
    "-filter_complex",
    "[0:v][1:v]concat=n=2:v=1:a=0[v]",
    "-map",
    "[v]",
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    outPath,
  ]);
  return readFileSync(outPath);
}

export async function sampleCenterRgb(
  ffmpegPath: string,
  imagePath: string,
): Promise<[number, number, number]> {
  const rawPath = `${imagePath}.rgb`;
  await runMediaBinary(ffmpegPath, [
    "-hide_banner",
    "-nostdin",
    "-y",
    "-i",
    imagePath,
    "-vf",
    "scale=1:1",
    "-f",
    "rawvideo",
    "-pix_fmt",
    "rgb24",
    rawPath,
  ]);
  const bytes = readFileSync(rawPath);
  return [bytes[0] ?? 0, bytes[1] ?? 0, bytes[2] ?? 0];
}

export async function buildLastFerryThreeShotWorkspace(input: {
  baseDir: string;
  ffmpegPath: string;
  projects: ProjectStore;
}) {
  const { baseDir: base, ffmpegPath, projects } = input;
  const rainCanopyBuf = await makeDistinctColorPng(ffmpegPath, path.join(base, "canopy.png"), "0xcc1111");
  const openDockBuf = await makeDistinctColorPng(ffmpegPath, path.join(base, "dock.png"), "0x1144cc");
  const linWanBuf = await makeDistinctColorPng(ffmpegPath, path.join(base, "linwan.png"), "0x11aa44");
  const shenShuBuf = await makeDistinctColorPng(ffmpegPath, path.join(base, "shenshu.png"), "0xddaa11");
  const brassKeyBuf = await makeDistinctColorPng(ffmpegPath, path.join(base, "key.png"), "0xaa22cc");

  const shotBV1Path = path.join(base, "shotB_v1.mp4");
  const shotBV1Buf = await makeTwoPhaseVideoMp4(ffmpegPath, shotBV1Path, "0x11bb33", "0xee1111");
  const shotBV2Path = path.join(base, "shotB_v2.mp4");
  await makeTwoPhaseVideoMp4(ffmpegPath, shotBV2Path, "0x2255ee", "0xee1111");
  const shotAV1Path = path.join(base, "shotA_v1.mp4");
  await makeTwoPhaseVideoMp4(ffmpegPath, shotAV1Path, "0xcc1111", "0xcc1111");
  const shotCV1Path = path.join(base, "shotC_v1.mp4");
  await makeTwoPhaseVideoMp4(ffmpegPath, shotCV1Path, "0x336699", "0x336699");

  const created = projects.createProject({
    name: "最后一班渡船",
    aspectRatio: "16:9",
    stylePreset: "胶片冷雨夜写实",
  });
  const projectId = created.project.id;
  const epId = created.episodes[0]!.id;
  const sceneId = projects.openProject(projectId).scenes[0]!.id;

  const createLockedAsset = (
    kind: "character" | "scene" | "prop",
    name: string,
    desc: string,
    filePath: string,
  ) => {
    const asset = projects.createAsset({ projectId, kind, name, description: desc });
    projects.importAssetImageFromPath({ projectId, assetId: asset.id, sourceFilePath: filePath });
    projects.updateAsset({ projectId, assetId: asset.id, lockedRef: true });
    return projects.openProject(projectId).assets.find((a) => a.id === asset.id)!;
  };

  const rainCanopy = createLockedAsset("scene", "雨棚", "铁皮候船雨棚，顶部滴水", path.join(base, "canopy.png"));
  const openDock = createLockedAsset("scene", "露天码头", "临江湿滑青石板露天渡口，无顶棚", path.join(base, "dock.png"));
  const linWan = createLockedAsset("character", "林晚", "穿深蓝雨衣的年轻女子", path.join(base, "linwan.png"));
  const shenShu = createLockedAsset("character", "沈叔", "穿旧灰棉袄的老渡工", path.join(base, "shenshu.png"));
  const brassKey = createLockedAsset("prop", "钥匙", "系着红绳的旧铜钥匙", path.join(base, "key.png"));

  projects.withProjectDb(projectId, (db) => {
    db.run(
      `UPDATE scenes SET title = ?, location_asset_id = ?, location_zone_id = ?, location_zone_label = ?, scene_ref_asset_ids_json = ? WHERE id = ?`,
      "场8：末班渡口送行",
      rainCanopy.id,
      "zone_canopy",
      "雨棚",
      JSON.stringify([rainCanopy.id, openDock.id]),
      sceneId,
    );
  });

  while (projects.openProject(projectId).shots.filter((s) => s.episodeId === epId).length < 3) {
    projects.createShot({ projectId, episodeId: epId, sceneId });
  }
  const [shotA, shotB, shotC] = projects
    .openProject(projectId)
    .shots.filter((s) => s.episodeId === epId)
    .sort((a, b) => a.orderIndex - b.orderIndex)
    .slice(0, 3) as [
    ReturnType<ProjectStore["openProject"]>["shots"][number],
    ReturnType<ProjectStore["openProject"]>["shots"][number],
    ReturnType<ProjectStore["openProject"]>["shots"][number],
  ];

  projects.updateShot({
    projectId,
    shotId: shotA.id,
    title: "镜A：雨棚最后停顿",
    durationSec: 4,
    visualPrompt: "林晚在雨棚下握紧铜钥匙，回头看熄灭的旧灯笼。",
    characterAssetIds: [linWan.id],
    propAssetIds: [brassKey.id],
    performanceSheet: {
      intent: "雨棚告别前停顿",
      openingState: "林晚站在雨棚下右手攥紧钥匙",
      beats: [{ order: 1, timeRange: "0.0-4.0s", action: "林晚低头看一眼钥匙后迈步准备离开雨棚" }],
      keepConstraints: ["灯笼熄灭"],
      endingState: "林晚迈向雨棚边缘，钥匙仍在林晚右手",
      continuityIn: {
        locationZoneId: "zone_canopy",
        locationZoneLabel: "雨棚",
        sceneAssetId: rainCanopy.id,
        lights: [{ fixture: "灯笼", state: "unlit" }],
        propHolders: [{ propName: "钥匙", holder: "林晚", hand: "right" }],
      },
      continuityOut: {
        locationZoneId: "zone_canopy",
        locationZoneLabel: "雨棚",
        sceneAssetId: rainCanopy.id,
        lights: [{ fixture: "灯笼", state: "unlit" }],
        propHolders: [{ propName: "钥匙", holder: "林晚", hand: "right" }],
      },
      sourceMode: "offline_draft",
      providerSummary: "test",
      dependencyDigest: "",
      updatedAt: new Date().toISOString(),
    },
  });

  projects.updateShot({
    projectId,
    shotId: shotB.id,
    title: "镜B：露天码头交接钥匙",
    durationSec: 5,
    trimInSec: 1.0,
    trimOutSec: 3.5,
    videoGenMode: "multimodal_ref",
    characterAssetIds: [linWan.id, shenShu.id],
    propAssetIds: [brassKey.id],
    requiredRefAssetIds: [linWan.id, shenShu.id, openDock.id, brassKey.id],
    visualPrompt: "露天码头夜雨中，林晚将铜钥匙郑重交到沈叔手中，码头木柱上的灯笼未亮。",
    performanceSheet: {
      intent: "露天码头雨中交接渡口钥匙",
      openingState: "林晚站在画左湿石阶旁，右手持铜钥匙；沈叔站在画右系缆桩旁",
      beats: [
        { order: 1, timeRange: "0.0-2.5s", action: "林晚伸出右手把铜钥匙递向沈叔" },
        { order: 2, timeRange: "2.5-5.0s", action: "沈叔右手接过铜钥匙握紧，两人静默对视" },
      ],
      keepConstraints: ["露天码头无顶棚，不回雨棚", "灯笼保持熄灭"],
      endingState: "铜钥匙稳稳握在沈叔右手中",
      continuityIn: {
        locationZoneId: "zone_open_dock",
        locationZoneLabel: "露天码头",
        sceneAssetId: openDock.id,
        excludedZoneLabels: ["雨棚"],
        characters: [
          { characterName: "林晚", position: "画左湿石阶旁", facing: "画右" },
          { characterName: "沈叔", position: "画右系缆桩旁", facing: "画左" },
        ],
        lights: [{ fixture: "灯笼", state: "unlit" }],
        propHolders: [{ propName: "钥匙", holder: "林晚", hand: "right" }],
      },
      continuityOut: {
        locationZoneId: "zone_open_dock",
        locationZoneLabel: "露天码头",
        sceneAssetId: openDock.id,
        excludedZoneLabels: ["雨棚"],
        lights: [{ fixture: "灯笼", state: "unlit" }],
        propHolders: [{ propName: "钥匙", holder: "沈叔", hand: "right" }],
      },
      allowedChanges: [
        {
          kind: "zone_change",
          summary: "从雨棚走出至露天码头",
          storyJustification: "剧本写明林晚冒雨来到露天码头送行",
        },
        {
          kind: "prop_transfer",
          propName: "钥匙",
          fromHolder: "林晚",
          toHolder: "沈叔",
          summary: "钥匙从林晚交到沈叔手上",
          storyJustification: "林晚临行前将渡口钥匙交给沈叔保管",
        },
      ],
      sourceMode: "offline_draft",
      providerSummary: "test",
      dependencyDigest: "",
      updatedAt: new Date().toISOString(),
    },
  });

  projects.updateShot({
    projectId,
    shotId: shotC.id,
    title: "镜C：露天码头沈叔持钥目送",
    durationSec: 4,
    videoGenMode: "multimodal_ref",
    seamTransitionType: "tail_match",
    characterAssetIds: [shenShu.id],
    propAssetIds: [brassKey.id],
    requiredRefAssetIds: [shenShu.id, openDock.id, brassKey.id],
    visualPrompt: "露天码头，沈叔右手紧握铜钥匙望向离岸渡船，旧灯笼保持熄灭。",
    performanceSheet: {
      intent: "沈叔独立目送末班船",
      openingState: "沈叔仍在画右系缆桩旁，右手握紧刚接过的铜钥匙",
      beats: [{ order: 1, timeRange: "0.0-4.0s", action: "沈叔微抬眼望向江面，握钥匙的手指略收紧" }],
      keepConstraints: ["留在露天码头，不回雨棚", "灯笼保持熄灭", "钥匙始终在沈叔右手"],
      endingState: "沈叔立于露天码头雨中目送渡船",
      continuityIn: {
        locationZoneId: "zone_open_dock",
        locationZoneLabel: "露天码头",
        sceneAssetId: openDock.id,
        excludedZoneLabels: ["雨棚"],
        characters: [{ characterName: "沈叔", position: "画右系缆桩旁", facing: "江面" }],
        lights: [{ fixture: "灯笼", state: "unlit" }],
        propHolders: [{ propName: "钥匙", holder: "沈叔", hand: "right" }],
      },
      continuityOut: {
        locationZoneId: "zone_open_dock",
        locationZoneLabel: "露天码头",
        sceneAssetId: openDock.id,
        excludedZoneLabels: ["雨棚"],
        lights: [{ fixture: "灯笼", state: "unlit" }],
        propHolders: [{ propName: "钥匙", holder: "沈叔", hand: "right" }],
      },
      sourceMode: "offline_draft",
      providerSummary: "test",
      dependencyDigest: "",
      updatedAt: new Date().toISOString(),
    },
  });

  return {
    projectId,
    epId,
    shotA,
    shotB,
    shotC,
    rainCanopyBuf,
    openDockBuf,
    linWanBuf,
    shenShuBuf,
    brassKeyBuf,
    shotAV1Path,
    shotBV1Path,
    shotBV1Buf,
    shotBV2Path,
    shotCV1Path,
  };
}
