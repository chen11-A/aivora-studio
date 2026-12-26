import type { Lesson } from "./techniques";
import { propRules, inferredRule, type PropRule } from "@shared/technique-fit";

export function ExperienceFields({ lesson, update, method }: {
  lesson: Lesson; update: (patch: Partial<Lesson>) => void; method?: string;
}) {
  return <div className="space-y-1">
    <label>如何使用这条经验
      <select className="aivora-input w-full" value={lesson.kind}
        onChange={e => update({ kind: e.target.value as Lesson["kind"] })}>
        {["导演方法", "本剧偏好", "作品事实", "模型观察"].map(x => <option key={x}>{x}</option>)}
      </select>
    </label>
    {method !== undefined && lesson.kind === "导演方法" && <label className="block">物件动作适用范围
      <select className="aivora-input w-full" value={lesson.actionRule ?? ""}
        onChange={e => update({ actionRule: (e.target.value || undefined) as PropRule | undefined })}>
        <option value="">按方法文字识别 · {propRules[inferredRule(method)]}</option>
        {Object.entries(propRules).map(([v, text]) => <option key={v} value={v}>{text}</option>)}
      </select>
      夹页、换手和出鞘分别核对。隔空移动不套用手持动作。
    </label>}
    <label>检索范围
      <select className="aivora-input w-full" value={lesson.scope}
        onChange={e => update({scope: e.target.value as Lesson["scope"]})}>
        {["作品", "分集", "本镜"].map(x => <option key={x}>{x}</option>)}
      </select>
    </label>
    <label>复盘重点
      <select className="aivora-input w-full" value={lesson.reason}
        onChange={e => update({ reason: e.target.value as Lesson["reason"] })}>
        {["未归因", "输入或交接", "动作", "接缝", "遮挡", "声音", "预算妥协", "临时占位"].map(x => <option key={x}>{x}</option>)}
      </select>
    </label>
    <label>本次手修分钟数（未填代表未知）
      <input type="number" className="aivora-input w-full" min="0" max="60000" step="0.1" value={lesson.minutes ?? ""}
        onChange={e => update({ minutes: e.target.value ? Number(e.target.value) : undefined })}/>
    </label>
    <label>停止推荐日期（UTC，当天起停用，可不填）
      <input type="date" className="aivora-input w-full" value={lesson.expires?.slice(0,10) ?? ""}
        onChange={e => update({expires: e.target.value ? e.target.value + "T00:00:00.000Z" : undefined})}/>
    </label>
    <p>偏好、作品事实和模型观察只供本地核对，不写入剧情或路由。临时占位和预算折中请记作临时妥协。</p>
    {lesson.kind === "模型观察" && <p>只对照有任务、模式及发送摘要的候选。输入缺失或交接问题请另记，不能算模型失败。</p>}
    <ExperienceEvidence lesson={lesson} />
  </div>;
}

export function ExperienceEvidence({ lesson: l }: { lesson?: Lesson }) {
  if (!l) return null;
  const t = l.task;
  return <>
    {l.actionRule && <p>物件动作 · {propRules[l.actionRule]}</p>}
    <p>{l.kind} · {l.scope} · {l.shot} · {l.scale} · {l.move} · {l.reason} ·
      {l.minutes === undefined ? "手修量未知" : "手修 " + l.minutes + " 分钟"}
      {l.expires && " · 到期 " + l.expires.slice(0,10) + " UTC"}</p>
    {l.use && <p>记录 {l.use.record} · 原素材 {l.use.from}–{l.use.to} 秒 → 剪辑 {l.use.start}–{l.use.end} 秒，
      {l.use.rate} 倍，定格 {l.use.freeze} 秒。仅代表该次导出的选版区间。</p>}
    {t && <p>任务 {t.id} · {t.protocol || "渠道待核"} · {t.model || "模型待核"} · {t.mode || "模式待核"} ·
      {t.receipt ? "有发送摘要" : "发送待核"} · 输入 {t.input.slice(0,12) || "待核"}。实际参考使用情况仍需另核。</p>}
  </>;
}
