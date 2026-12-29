import type { ProjectInput } from "./types";

/** Story-only seed for the offline two-scene/four-shot acceptance. No fake media. */
export function fixtureProjectInput<Timeline>(timeline: Timeline): ProjectInput<Timeline> {
  return {
    title: "晨光站台",
    scriptText: "清晨，女孩沿着空站台寻找遗失的钥匙。她发现长椅上的钥匙，转身向等候的朋友微笑。",
    episodes: [{ id: "episode-1", title: "第一集" }],
    scenes: [
      { id: "scene-1", episodeId: "episode-1", title: "空站台" },
      { id: "scene-2", episodeId: "episode-1", title: "长椅旁" },
    ],
    shots: [
      { id: "shot-1", sceneId: "scene-1", title: "建立空间" },
      { id: "shot-2", sceneId: "scene-1", title: "寻找钥匙" },
      { id: "shot-3", sceneId: "scene-2", title: "发现钥匙" },
      { id: "shot-4", sceneId: "scene-2", title: "转身微笑" },
    ],
    timeline,
  };
}
