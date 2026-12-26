import { checkShotRelation, relationMatches } from "./shot-relations";
import type { ProjectWorkspace, Shot } from "./types/domain";
import type { ContinuityTransitionType } from "./types/production-contracts";

export function relationTailPolicy(ws: ProjectWorkspace, shot: Shot, prev?: Shot | null) {
  const rows = ws.shotRelations?.filter(r => r.projectId === ws.project.id && (
    r.toShotId === shot.id ||
    (r.relationType === "insert" && (r.returnToShotId === shot.id || r.toShotId === prev?.id))
  ));
  if (!rows?.length) return;
  const first = rows[0]!;
  const current = relationMatches(first, ws.shots);
  const checks = checkShotRelation(first, ws.shots);
  const allowTail = rows.length === 1 && first.relationType === "continuous_action" &&
    first.fromShotId === prev?.id && first.toShotId === shot.id && !!first.actionHandoff.trim() &&
    current && checks.length > 0 && checks.every(item => item.status === "pass");
  const transition: ContinuityTransitionType = allowTail ? "continuous_tail" :
    rows.some(r => r.relationType === "time_jump" || r.relationType === "insert") ? "scene_reset" : "same_scene_cut";
  const basis = JSON.stringify(rows.map(row => [row, relationMatches(row, ws.shots)]));
  const message = rows.length !== 1 || !current ? "镜头关系冲突或证据已失效，不沿用前镜尾帧，请复核" :
    first.relationType === "reverse_angle" ? "反打按世界坐标核对门、人物与轴线，不沿用画面左右，不镜像身体手别，不继承前镜尾帧" :
    first.relationType === "insert" ? (shot.id === first.returnToShotId ?
      "插镜后回到主镜已发生动作的末态，不重复动作，不承接插镜尾帧" : "插镜单独构图，不承接前镜尾帧") :
    first.relationType === "time_jump" ? "跳时重新建立状态，不延续旧动作或尾帧：" + first.timeJumpLabel :
    first.relationType === "match_cut" ? "匹配剪辑仅呼应构图，不延续旧尾帧或推断因果" :
    allowTail ? "动作只发生一次，只承接末态：" + first.actionHandoff :
    "动作只发生一次，关系证据或相邻站位待核，不继承尾帧";
  return { allowTail, transition, basis, message };
}
