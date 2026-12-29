import { AudienceReview } from "./AudienceReview";
import { DirectionHistory } from "./DirectionHistory";
import { PerformanceUsePanel } from "./PerformanceUsePanel";
import { measureDelivery } from "@shared/delivery-learning";
import { useEffect, useMemo, useState } from "react";
import type { ProjectWorkspace } from "@shared/types/domain";
import type { ProductionDispatch } from "@shared/types/budget";
import { reviewContext } from "@shared/candidate-review-context";
import { measureProduction, type AssessedDispatch } from "@shared/production-measures";
import { getDesktopClient } from "../../lib/desktop-client";
import { projectReview } from "../../lib/candidate-review";
import { captureWorkspaceReply } from "../../store/studio-session";
import { enabled, localDigest, logKey, readLog, toggleLog, updateLog, type ProductionLog } from "../../store/production-log";
import { useStudioStore } from "../../store/useStudioStore";

const money = (cents: number) => "$" + (cents / 100).toFixed(2);
const stages = { script: "剧本", cast: "定妆", storyboard: "分镜", editor: "剪辑", delivery: "交付" };
const events = { cancelled: "已取消", returned: "已返回", failed: "失败或释放", pending: "待核" };
const types: Record<string, string> = { video: "视频", image: "图片", text: "文本或审片", speech: "配音",
  music: "音乐", lipsync: "口型", spatial3d: "空间", sts: "声音重塑", visual_qc: "审片" };
const elapsed = (log: ProductionLog | undefined, at?: number) =>
  log && at && at >= (log.home ?? log.started) ? Math.round((at - (log.home ?? log.started)) / 1000) + " 秒" : "未知";

function candidates(workspace: ProjectWorkspace, rows: ProductionDispatch[]) {
  const shots = new Map(workspace.shots.map(s => [s.id, s]));
  const byJob = new Map<string, typeof workspace.takes>();
  for (const take of workspace.takes) {
    if (take.kind !== "video" || !take.jobId) continue;
    const list = byJob.get(take.jobId) ?? [];
    list.push(take);
    byJob.set(take.jobId, list);
  }
  return rows.map(row => {
    const shot = row.shotId ? shots.get(row.shotId) : undefined;
    const group = row.jobId && row.kind === "video" ? byJob.get(row.jobId) : undefined;
    const take = group?.length === 1 ? group[0] : undefined;
    const ep = shot && workspace.episodes.find(e => e.id === shot.episodeId);
    const label = shot && ep ? ep.title + " · " + shot.title : "";
    if (!shot || !ep || !take || take.shotId !== shot.id) return { label };
    const target = { projectId: workspace.project.id, shot, take };
    const review = projectReview(target);
    if (take.rejected || review?.blocked) return { label, rejected: true };
    const v = review?.verdict;
    const context = reviewContext(target);
    if (!v || v.stamp !== context.stamp || v.marks.length !== context.beats.length || !v.marks.every(m => m === "pass"))
      return { label };
    return { label: label + " V" + take.versionNumber, identity: [take.id, take.mediaSha256, v.checkedAt, v.stamp] };
  });
}

export function ProductionReviewPanel({ workspace }: { workspace: ProjectWorkspace }) {
  const [open, setOpen] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [key, setKey] = useState("");
  const [recording, setRecording] = useState(enabled);
  const [log, setLog] = useState<ProductionLog>();
  const [rows, setRows] = useState<ProductionDispatch[]>();
  const [evidence, setEvidence] = useState<Array<{label: string; rejected?: boolean; digest?: string}>>([]);
  const [error, setError] = useState("");
  const projectId = workspace.project.id;

  useEffect(() => {
    if (!open) return;
    let active = true;
    const session = captureWorkspaceReply();
    setError(""); setRows(undefined); setEvidence([]);
    void getDesktopClient().getBudgetOverview(projectId, "production").then(async value => {
      if (value.summary.projectId !== projectId || !value.production) throw new Error();
      const refs = await Promise.all(candidates(workspace, value.production).map(async row => ({
        label: row.label, rejected: row.rejected, digest: row.identity ? await localDigest(row.identity) : undefined,
      })));
      if (active && session.active()) { setRows(value.production); setEvidence(refs); }
    }).catch(() => { if (active) setError("暂时无法读取派发明细，未记作零次。"); });
    return () => { active = false; };
  }, [workspace, projectId, open, refresh]);

  useEffect(() => {
    if (!open) return;
    let active = true;
    function sync() {
      void logKey(workspace).then(k => {
        if (active) { setKey(k); setLog(readLog(k)); setRecording(enabled()); }
      }).catch(() => { if (active) setError("本机附加记录无法读取。"); });
    }
    sync();
    window.addEventListener("aivora:production-log", sync);
    return () => { active = false; window.removeEventListener("aivora:production-log", sync); };
  }, [open, workspace]);

  function save(change: (old: ProductionLog) => ProductionLog) {
    if (!key) return;
    try { setLog(updateLog(key, change)); }
    catch { setError("本机记录写入失败，请核对可用空间与数值。"); }
  }

  const assessed = useMemo<AssessedDispatch[]>(() => {
    const watched = new Set(log?.watched);
    return (rows ?? []).map((r, i) => {
      const proof = evidence[i];
      return { ...r, decision: proof?.rejected ? "fail" :
        proof?.digest && watched.has(proof.digest) ? "pass" : "unseen" };
    });
  }, [rows, evidence, log]);
  const stats = measureProduction(assessed);
  const records = useMemo(() => measureDelivery(workspace, assessed), [workspace, assessed]);
  const percent = (n: number, total: number) => total ? n + "/" + total + "（" + (100 * n / total).toFixed(1) + "%）" : "未知";

  return <details className="text-xs text-[var(--text-secondary)]" onToggle={e => setOpen(e.currentTarget.open)}>
    <summary className="cursor-pointer py-1">制作复盘 · 首条合格率与返修成本</summary>
    {open && <div className="space-y-2 p-2 rounded-lg bg-[var(--bg-surface)]">
      <label className="flex gap-2 items-center">
        <input type="checkbox" checked={recording} disabled={!key} onChange={e => {
          try {
            const on = e.target.checked;
            toggleLog(on); setRecording(on);
            if (on) save(old => {
              const stage = useStudioStore.getState().activeStage;
              if (!old.path.length) old.path.push({ at: Date.now(), stage });
              return old;
            });
          } catch { setError("无法更改本机记录设置。"); }
        }} />本机记录创作阶段与用时（所有作品，默认关闭）
      </label>
      <p>计时起点为{log?.home ? "作品库首页" : "进入作品或开启记录时（首页耗时未知）"}，含离开和暂停时间。关闭后停止追加。只保存在本机，不上传。</p>
      {error && <p role="alert">{error}</p>}
      {log && <>
        <p>可播故事板（自报） {elapsed(log, log.firstWatch)} · 首次单集试片导出 {elapsed(log, log.firstPreview)} · 首次原速确认合格 {elapsed(log, log.firstGood)}</p>
        <details><summary>阶段记录{log.truncated && "（最近 80 次）"}</summary>
          {log.path.map((p, i) => <span key={i}>{stages[p.stage]} +{elapsed(log, p.at)}{"\u3000"}</span>)}
        </details>
      </>}
      {recording && <div className="flex flex-wrap gap-2 items-center">
        {!log?.firstWatch && <button type="button" className="btn-secondary" onClick={() => save(old => ({ ...old, firstWatch: Date.now() }))}>刚刚首次播通故事板</button>}
        {(["minutes","waiting","points"] as const).map(field => <label key={field}>
          {field === "minutes" ? "自报人工分钟 " : field === "waiting" ? "自报等待分钟 " : "自报 Flow 点数 "}
          <input type="number" min="0" max="1000000" step={field === "points" ? 1 : "any"}
            className="aivora-input w-24" placeholder="未知" value={log?.[field] ?? ""}
            onChange={e => { const value = e.target.value; if (e.target.validity.valid)
              save(old => ({ ...old, [field]: value === "" ? undefined : Number(value) })); }}/>
        </label>)}
      </div>}
      {!recording && log && <p>自报人工分钟 {log.minutes ?? "未知"} · 等待分钟 {log.waiting ?? "未知"} · Flow 点数 {log.points ?? "未知"}</p>}
      {!recording && log && <button type="button" className="btn-secondary" onClick={() => {
        try { localStorage.removeItem(key); setLog(undefined); } catch { setError("无法删除附加记录。"); }
      }}>清除此作品附加记录（账本保留）</button>}
      <button type="button" className="btn-secondary" onClick={() => setRefresh(v => v + 1)}>刷新作品账本</button>
      <DirectionHistory workspace={workspace} />
      <PerformanceUsePanel workspace={workspace} />
      <AudienceReview key={key} workspace={workspace} recording={recording && Boolean(key)} log={log} save={save}/>
      {rows && <>
        <p>累计派发 {stats.total} · 返回 {stats.returned} · 待核 {stats.pending} · 取消 {stats.cancelled} · 失败或释放 {percent(stats.failed, stats.returned + stats.failed)}（仅计终态，排除取消）</p>
        <p>视频首条确认合格 {percent(stats.first, stats.targets)} · 已有合格版 {stats.accepted} 镜 · 追加 {stats.retried} 次 · 已评退回率 {percent(stats.rejected, stats.reviewed)} · 返回未评 {stats.unseen} 条 · 无镜号 {stats.unlinked} 条</p>
        <p>按账本首次预占顺序，分母包含已派发但失败或待核的视频目标镜。仅计有逐拍通过记录且人工确认原速看过的当前版本。无镜号、网页外采和本地渲染不计入比率。</p>
        <details data-testid="published-usage"><summary>合格与入片 · 按视频模型和请求方式</summary>
          <p>以下比较每镜首次有唯一候选及摘要的回片，按派发顺序，与本集最近正式发布记录核对。未形成有效回片的镜头不进入比较，未发布或缺用片记录另列。这里记录导出时的剪辑选择，无法证明观众看懂。</p>
          {records.map(([group, g]) => <p key={group}>{group} · 首个有效回片合格 {percent(g.firstPassed, g.first)} · 同组入片 {percent(g.firstUsed, g.first)} · 其中未审 {g.unreviewed}
            （另有 {g.unknownUse} 镜待核） · 回片 {g.returned} · 原速确认合格 {g.passed} · 退回 {g.declined}
            （跨组同镜累计再退 {g.repeated}，同条件同类再退 {g.sameInput}，归因待核 {g.unclassified}） · 每合格秒消耗的回片秒数 {g.missing || !g.qualified ? "未知" : (g.generated / g.qualified).toFixed(2)}
            {g.missing > 0 && "，缺少完整时长"} · 每合格入片秒消耗回片秒数 {g.missing || g.usedSeconds <= 0 ? "未知" : (g.generated / g.usedSeconds).toFixed(2)}
            {" · "}共 {g.attempts} 次视频尝试 · 每合格入片秒费用 {g.membership ? "会员额度另计" :
              g.incomplete || g.pendingCost || g.missing || !(g.usedSeconds > 0) ? "待核" :
              "$" + (g.costCents / 100 / g.usedSeconds).toFixed(4)}
            {g.first < 3 && " · 样本少，不作排名"}</p>)}
          <p>费用按该组所有视频尝试的已结金额除以合格入片的原速秒数，含废片成本。未审、未发布、局部拼接、纸面合成或金额不全时不算单价。人工、积分与后期修字分开。</p>
          <p>同镜再退跨渠道累计。同条件再退只计同渠道、模型组、模式、输入摘要、失败拍和单一意见分类下的不同源片。分类取自当前审片意见，不能归责模型。</p>
          <p>合格入片秒数按组对同一源片区间求并集，不计定格与重复使用。模型按本作品匿名分组。回片时长按关联候选计，不代表平台计费秒数。模型判断、人工认可、入片和观众理解分开记录。</p>
        </details>
        {stats.costs.map(c => <p key={c.channel}>{c.channel} · {c.calls} 次
          {!c.membership && <> · 已确认 {c.unknown === c.calls ? "未知" : money(c.known)} · 金额未核 {c.unknown} 笔
            {c.estimateCount > 0 && <>（其中暂估 {money(c.estimates)}）</>}
            · 每合格镜（退款前） {c.perShot === null ? "未知" : money(c.perShot)}
            {recording ? <label className="block">自报退款（美分）
              <input className="aivora-input w-24" type="number" min={0} max={100000000} step={1}
                value={log?.refunds?.[c.channel] ?? ""} placeholder="未知" onChange={e => {
                  if (!e.target.validity.valid) return;
                  const raw = e.target.value;
                  save(old => {
                    const refunds = { ...old.refunds };
                    if (raw) refunds[c.channel] = Number(raw);
                    else delete refunds[c.channel];
                    return { ...old, refunds };
                  });
                }} /></label> : <> · 自报退款（美分） {log?.refunds?.[c.channel] ?? "未知"}</>}
          </>}
        </p>)}
        <p>同名服务合并匿名显示。每镜成本包含本作品该渠道所有尝试，除以全作品已有合格版的目标镜数，用于分摊全片开支，不能当作该模型单价。未知金额不按零计。会员、网页积分单列。退款仅作自报，未改变账本。</p>
        <details><summary>逐次明细与原速确认</summary>
          <ol className="max-h-56 space-y-2 overflow-y-auto break-words">
            {assessed.map((row, i) => {
              const item = evidence[i], digest = item?.digest;
              return <li key={i}>{i+1} · {row.at} · {row.channel} · {types[row.kind] ?? "其他"} · {item?.label} · {events[row.outcome]}
                {!row.membership && (row.cents != null ? " · " + money(row.cents) : row.estimate != null ? " · 暂估 " + money(row.estimate) : " · 金额待核")}
                {row.decision === "fail" && " · 退回"}
                {digest && row.outcome === "returned" && <label><input type="checkbox" disabled={!recording}
                  checked={row.decision === "pass"} onChange={e => {
                    const yes = e.target.checked;
                    save(old => ({ ...old, watched: [...old.watched.filter(w => w !== digest), ...(yes ? [digest] : [])],
                      firstGood: yes ? old.firstGood ?? Date.now() : old.firstGood }));
                  }} /> 已原速看过并判定合格（仅复盘）</label>}
              </li>;
            })}
          </ol>
        </details>
      </>}
    </div>}
  </details>;
}
