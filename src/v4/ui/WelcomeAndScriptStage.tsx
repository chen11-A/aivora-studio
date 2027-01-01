import { ArrowRight, Clapperboard, FileText, Save, Upload } from "lucide-react";
import type { DesktopRequest, DesktopResponse, RevisionEdit, Snapshot } from "../app/contracts";
import type { ProjectIntent } from "../core";
import { WriterRoomPanel } from "./WriterRoomPanel";
import { OutlinePanel } from "./OutlinePanel";
import { StoryReview } from "./StoryReview";

export function WelcomeView({
  title,
  setTitle,
  size,
  setSize,
  aspectRatio,
  setAspectRatio,
  busy,
  act,
}: {
  title: string;
  setTitle(value: string): void;
  size: "1080" | "360";
  setSize(value: "1080" | "360"): void;
  aspectRatio: "16:9" | "9:16";
  setAspectRatio(value: "16:9" | "9:16"): void;
  busy: boolean;
  act(request: DesktopRequest, description: string): Promise<void>;
}) {
  return (
    <div className="welcome-shell">
      <div className="welcome">
        <p className="eyebrow">AIVORA STUDIO · V4 WORKBENCH</p>
        <h1>从剧本到成片</h1>
        <p className="lead">
          创建独立 v4 SQLite WAL 工程，完成小说/剧本节拍拆解、多视角角色设定、尾帧顺接分镜、3D 机位预演与多轨精确帧剪辑。无外部付费依赖即可完整离线跑通。
        </p>
        <label className="field">
          剧名
          <input aria-label="新工程剧名" placeholder="输入短片或连载漫剧名称" value={title} onChange={(event) => setTitle(event.target.value)} />
        </label>
        <div className="welcome-grid">
          <label className="field">
            输出画幅
            <select aria-label="输出画幅" value={size} onChange={(e) => setSize(e.target.value as "1080" | "360")}>
              <option value="1080">1920 × 1080（全高清母版）</option>
              <option value="360">640 × 360（轻量快速试剪）</option>
            </select>
          </label>
          <label className="field">
            画面比例
            <select aria-label="画面比例" value={aspectRatio} onChange={(e) => setAspectRatio(e.target.value as "16:9" | "9:16")}>
              <option value="16:9">16:9 横屏影视</option>
              <option value="9:16">9:16 竖屏短剧 / 漫剧</option>
            </select>
          </label>
        </div>
        <div className="row wrap">
          <button className="primary" disabled={busy || !title.trim()} onClick={() => void act({ kind: "new", title, fixture: false, size, aspectRatio }, "创建工程")}>
            <Clapperboard size={15} strokeWidth={1.75} aria-hidden="true" />创建空工程
          </button>
        </div>
        <div className="row" aria-label="独立练习"><span className="hint">独立练习 · 不会修改已有工程</span>
          <button disabled={busy || !title.trim()} onClick={() => void act({ kind: "new", title, fixture: true, size, aspectRatio }, "创建示范工程")}>
            创建两场四镜示范
          </button>
        </div>
        <p className="hint">示范工程仅预置两场四镜结构，视频素材由本地导入或明确授权生成；绝不用占位画面冒充成片。</p>
      </div>

      <aside className="welcome-aside">
        <p className="eyebrow">PRODUCTION PIPELINE</p>
        <h2>四步全链路工作台</h2>
        <div className="spec-list">
          <div className="spec-item">
            <strong>01 剧本 · 原文无损锚定</strong>
            <small>长篇小说与剧本双模拆解，100% 字符区间覆盖校验与对白不漏词门禁。</small>
          </div>
          <div className="spec-item">
            <strong>02 角色场景 · 多视角与音色锁</strong>
            <small>母资产与服装状态变体分离，角色专属 TTS 音色绑定与跨集共享资产包。</small>
          </div>
          <div className="spec-item">
            <strong>03 分镜 · 尾帧顺接与双源调度</strong>
            <small>同机位尾帧像素提取、切机位参考延续、FFmpeg 自动切点检测与局部重拍。</small>
          </div>
          <div className="spec-item">
            <strong>04 剪辑与交付 · 精确帧合成</strong>
            <small>剧本驱动三机位 3D 舞台、逐词高亮字幕、-16 LUFS 响度与多 NLE 本地预烘焙交接包。</small>
          </div>
        </div>
      </aside>
    </div>
  );
}

export function ScriptStageView({
  snapshot,
  title,
  setTitle,
  script,
  setScript,
  currentIntent,
  visualStyleDraft,
  setVisualStyleDraft,
  targetDurDraft,
  setTargetDurDraft,
  busy,
  onNextStage,
  onProject,
  edit,
  act,
}: {
  snapshot: Snapshot;
  title: string;
  setTitle(value: string): void;
  script: string;
  setScript(value: string): void;
  currentIntent: ProjectIntent;
  visualStyleDraft: string;
  setVisualStyleDraft(value: string): void;
  targetDurDraft: string;
  setTargetDurDraft(value: string): void;
  busy: boolean;
  onNextStage(): void;
  onProject(response: Extract<DesktopResponse, { kind: "project" }>): void;
  edit(command: RevisionEdit, description: string): void;
  act(request: DesktopRequest, description: string): Promise<void>;
}) {
  return (
    <section className="stage-content">
      <div className="stage-head">
        <div>
          <p className="eyebrow">01 / SCRIPT</p>
          <h1>剧本</h1>
          <p>在工程内编写或导入小说/剧本原文，设定画幅与连载意图；每次提交均可单步撤销与崩溃恢复。</p>
        </div>
        <button className="primary" onClick={onNextStage}>
          角色场景<ArrowRight size={14} strokeWidth={1.75} aria-hidden="true" />
        </button>
      </div>

      <div className="script-layout">
        <div className="panel script-panel">
          <label className="field">
            剧名
            <div className="row">
              <input aria-label="剧名" value={title} onChange={(e) => setTitle(e.target.value)} />
              <button
                disabled={busy || !title.trim() || title.trim() === snapshot.project.title}
                onClick={() => edit({ type: "renameProject", title: title.trim() }, "保存剧名")}
              >
                保存剧名
              </button>
            </div>
          </label>
          <label className="field fill">
            剧本原文
            <textarea aria-label="剧本原文" placeholder="在此输入或粘贴小说章节 / 分场剧本…" value={script} onChange={(event) => setScript(event.target.value)} />
          </label>
          <div className="row between wrap">
            <button
              disabled={busy}
              onClick={() => {
                if (script === snapshot.project.scriptText || window.confirm("未保存的剧本将由导入文本替换，继续？")) {
                  void act({ kind: "importScript", projectId: snapshot.project.id, revision: snapshot.revision }, "导入剧本");
                }
              }}
            >
              <Upload size={14} strokeWidth={1.75} aria-hidden="true" />导入 TXT / MD
            </button>
            <small className="tabular">
              {script.length} 字 · {script === snapshot.project.scriptText ? "已保存" : "未应用修改"}
            </small>
            <button
              className="primary"
              disabled={busy || script === snapshot.project.scriptText}
              onClick={() => edit({ type: "editScript", scriptText: script }, "保存剧本")}
            >
              <Save size={14} strokeWidth={1.75} aria-hidden="true" />保存剧本
            </button>
          </div>
        </div>

        <div className="stack-12">
          <section className="panel">
            <h2><FileText size={15} strokeWidth={1.75} aria-hidden="true" /> 创作规格与连载设定</h2>
            <div className="intent-grid">
              <label className="field">
                目标画幅比例
                <select
                  aria-label="工程画面比例"
                  value={currentIntent.aspectRatio}
                  disabled={busy}
                  onChange={(e) =>
                    edit(
                      { type: "setProjectIntent", intent: { ...currentIntent, aspectRatio: e.target.value as "16:9" | "9:16" } },
                      "更新画面比例",
                    )
                  }
                >
                  <option value="16:9">16:9 横屏</option>
                  <option value="9:16">9:16 竖屏漫剧</option>
                </select>
              </label>
              <label className="field">
                目标单集时长（秒）
                <input
                  className="tabular"
                  aria-label="目标单集秒数"
                  type="number"
                  min="5"
                  max="1800"
                  placeholder="自动按节拍估算"
                  value={targetDurDraft}
                  onChange={(e) => setTargetDurDraft(e.target.value)}
                />
              </label>
            </div>
            <label className="field">
              统一视觉风格提示
              <input
                aria-label="工程视觉风格"
                placeholder="例如：国风电影感冷暖对比、写实赛璐珞漫剧"
                value={visualStyleDraft}
                onChange={(e) => setVisualStyleDraft(e.target.value)}
              />
            </label>
            <div className="row between wrap">
              <label className="row">
                <input
                  type="checkbox"
                  aria-label="启用多集连载模式"
                  checked={currentIntent.seriesMode}
                  disabled={busy}
                  onChange={(e) =>
                    edit({ type: "setProjectIntent", intent: { ...currentIntent, seriesMode: e.target.checked } }, "切换连载模式")
                  }
                />
                多集连载记忆模式
              </label>
              <button
                disabled={busy}
                onClick={() => {
                  const durNum = Number(targetDurDraft);
                  edit(
                    {
                      type: "setProjectIntent",
                      intent: {
                        ...currentIntent,
                        visualStyle: visualStyleDraft.trim(),
                        ...(Number.isFinite(durNum) && durNum > 0 ? { targetDurationSec: Math.round(durNum) } : { targetDurationSec: undefined }),
                      },
                    },
                    "保存创作规格",
                  );
                }}
              >
                应用创作规格
              </button>
            </div>
          </section>

          <StoryReview snapshot={snapshot} busy={busy || script !== snapshot.project.scriptText} onProject={onProject} />
        </div>
      </div>

      {!!snapshot.project.scriptText.trim() &&
        <WriterRoomPanel key={JSON.stringify([snapshot.project.id,snapshot.film.scriptRevision,snapshot.production.activeEpisodeId])}
          snapshot={snapshot} busy={busy} dirty={script!==snapshot.project.scriptText} act={act} edit={edit} />}
      {!!snapshot.project.scriptText.trim() && (
        <OutlinePanel
          key={`${snapshot.project.id}:${snapshot.film.scriptRevision}:${snapshot.film.outline?.id ?? ""}`}
          snapshot={snapshot}
          busy={busy || script !== snapshot.project.scriptText}
          edit={edit}
        />
      )}
    </section>
  );
}
