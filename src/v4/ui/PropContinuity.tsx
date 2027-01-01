import type { Snapshot } from "../app/contracts";
import { propContinuity } from "../stage/prop-continuity";

export function PropContinuity({snapshot,shotId}:{snapshot:Snapshot;shotId:string}) {
  const {rows,issues,direction}=propContinuity(snapshot,shotId);
  if (!rows.length && !issues.length && !direction) return null;
  return <details data-testid="prop-continuity">
    <summary>道具交接 · {issues.length ? issues.length+" 项需核对" : "查看拍摄依据"}</summary>
    <p className="hint">按采用稿的分镜顺序核对前镜落幅 → 本镜起幅 → 本镜落幅。实片要另看实际剪点。</p>
    {rows.map((row,i)=><p key={i}>{row}</p>)}
    {!!issues.length&&<ul>{issues.map(issue=><li key={issue}>{issue}</li>)}</ul>}
    {direction&&<p><strong>整镜拍摄建议</strong> {direction}</p>}
    <small>交接记录和疑点仅供本地核对。实际外发内容以生成确认页为准。</small>
  </details>;
}
