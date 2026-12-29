import { useEffect, useState } from "react";
import { BookOpen, Check, Plus, ShieldCheck, X } from "lucide-react";
import type { SafeSkillDocumentView, SkillLibrarySnapshot } from "@shared/types/v22-workbench";
import { ModalShell } from "../../components/ui/OverlayShell";
import { getDesktopClient } from "../../lib/desktop-client";
import { useStudioStore } from "../../store/useStudioStore";

const NEW_SKILL_SKELETON = [
  "---",
  "name: 自定义漫剧分镜模板",
  "version: 1.0.0",
  "stage: storyboard",
  "---",
  "1. 保持主角服饰与发型与锁定三视图完全一致。",
  "2. 单镜动作不超过 2 拍，情绪转折前留白 1 镜。",
].join("\n");

type TemplateProps = {
  open: boolean;
  onClose: () => void;
  projectId: string;
};

export function SkillTemplateModal(props: TemplateProps) {
  return props.open ? <ProjectSkillTemplateModal key={props.projectId} {...props} /> : null;
}

function ProjectSkillTemplateModal(props: TemplateProps) {
  const { open, onClose, projectId } = props;
  const showToast = useStudioStore((s) => s.showToast);
  const [snapshot, setSnapshot] = useState<SkillLibrarySnapshot | null>(null);
  const [selectedId, setSelectedId] = useState<string>("track-modern-twist");
  const [createMode, setCreateMode] = useState(false);
  const [customId, setCustomId] = useState("my-drama-style");
  const [customMd, setCustomMd] = useState(NEW_SKILL_SKELETON);
  const [busy, setBusy] = useState(false);
  const [saveErr, setSaveErr] = useState<string | null>(null);

  useEffect(() => {
    if (!open || !projectId) return;
    let cancelled = false;
    void getDesktopClient()
      .listSkillTemplates(projectId)
      .then((snap) => {
        if (cancelled) return;
        setSnapshot(snap);
        setSelectedId(snap.active.storyboardSkillId || snap.skills[0]?.id || "storyboard-default");
      }).catch(() => { if (!cancelled) showToast("读取模板失败，请重新打开模板库。", 3200); });
    return () => {
      cancelled = true;
    };
  }, [open, projectId, showToast]);

  if (!open) return null;

  const skills = snapshot?.skills ?? [];
  const active = snapshot?.active;
  const selected: SafeSkillDocumentView | null =
    skills.find((s) => s.id === selectedId) ?? skills[0] ?? null;

  async function handleActivate(doc: SafeSkillDocumentView, disable = false) {
    if (doc.stage !== "screenplay" && doc.stage !== "storyboard") return;
    const patch =
      doc.stage === "screenplay"
        ? { projectId, screenplaySkillId: doc.id }
        : { projectId, storyboardSkillId: doc.id };
    setBusy(true);
    try {
      const client = getDesktopClient();
      const res = await client.setActiveProjectSkills({ ...patch, expectedSha256: doc.sha256, disable });
      if (res.ok && res.active) {
        setSnapshot(await client.listSkillTemplates(projectId));
        showToast(res.message, 3200);
      } else {
        showToast(res.message, 4200);
        setSnapshot(await client.listSkillTemplates(projectId));
      }
    } catch {
      showToast("无法确认模板切换结果，请重新打开模板库核对。", 4200);
    } finally {
      setBusy(false);
    }
  }

  async function handleSaveCustom() {
    setSaveErr(null);
    const res = await getDesktopClient().saveSkillTemplate({
      projectId,
      id: customId.trim() || "custom-skill",
      rawMarkdown: customMd,
    });
    if (res.ok && res.snapshot && res.skill) {
      setSnapshot(res.snapshot);
      setSelectedId(res.skill.id);
      setCreateMode(false);
      showToast(res.message, 3400);
    } else {
      setSaveErr(res.message);
    }
  }

  const isSelectedActive = Boolean(
    selected &&
      active &&
      ((selected.stage === "storyboard" && selected.id === active.storyboardSkillId) ||
       (selected.stage === "screenplay" && selected.id === active.screenplaySkillId)),
  );

  return (
    <ModalShell open={open} onClose={onClose} maxWidthClass="max-w-3xl" ariaLabel="漫剧导演 SKILL 模板库">
      <div data-testid="skill-template-modal" className="flex flex-col max-h-[82vh]">
        <div className="px-5 py-3.5 border-b border-[var(--border-subtle)] flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <BookOpen className="w-4 h-4 text-[var(--accent-primary-text)]" />
            <div>
              <h2 className="text-[14px] font-semibold text-[var(--text-primary)]">
                赛道导演 SKILL.md 模板库（纯文本安全沙箱）
              </h2>
              <p className="text-[11px] text-[var(--text-muted)]">
                内置现代爽剧 / 古风仙侠 / 悬疑反转 / 武戏动作 4 套规则，支持安全导入自定义纯文本模板
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1 rounded-md hover:bg-[var(--bg-hover)] text-[var(--text-muted)] cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="grid grid-cols-[240px_minmax(0,1fr)] min-h-[360px] flex-1 overflow-hidden">
          <div className="border-r border-[var(--border-subtle)] p-3 flex flex-col gap-1.5 overflow-y-auto bg-[var(--bg-inset)]">
            {skills.map((doc) => {
              const isAct =
                doc.id === active?.storyboardSkillId || doc.id === active?.screenplaySkillId;
              const isSel = !createMode && doc.id === selected?.id;
              return (
                <button
                  key={doc.id}
                  type="button"
                  data-testid={`skill-item-${doc.id}`}
                  onClick={() => {
                    setCreateMode(false);
                    setSelectedId(doc.id);
                  }}
                  className={`w-full text-left px-2.5 py-2 rounded-lg border text-[11px] flex flex-col gap-0.5 cursor-pointer ${
                    isSel
                      ? "bg-[var(--accent-primary-soft)] border-[var(--accent-primary-border)] text-[var(--accent-primary-text)]"
                      : "bg-[var(--bg-surface)] border-[var(--border-subtle)] text-[var(--text-primary)] hover:border-[var(--border-strong)]"
                  }`}
                >
                  <div className="flex items-center justify-between gap-1">
                    <span className="font-medium truncate">{doc.name}</span>
                    {isAct && (
                      <span className="px-1 py-0.5 rounded bg-[var(--accent-success-soft)] text-[var(--accent-success-text)] text-[9px] shrink-0">
                        使用中
                      </span>
                    )}
                  </div>
                  <span className="text-[10px] text-[var(--text-muted)]">
                    {doc.stage} · v{doc.version} {doc.isDefault ? "· 内置" : "· 自定义"}
                  </span>
                </button>
              );
            })}
            <button
              type="button"
              data-testid="btn-toggle-new-skill"
              onClick={() => {
                setCreateMode(true);
                setSaveErr(null);
              }}
              className="mt-1 h-8 px-2.5 rounded-lg border border-dashed border-[var(--border-strong)] hover:border-[var(--accent-primary)] text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] flex items-center justify-center gap-1 cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>新建自定义 SKILL.md</span>
            </button>
          </div>

          <div className="p-4 flex flex-col gap-3 overflow-y-auto">
            {createMode ? (
              <>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[12px] font-semibold text-[var(--text-primary)]">
                    新建自定义纯文本 SKILL.md（自动执行 F17 防注入校验）
                  </span>
                  <input
                    type="text"
                    data-testid="custom-skill-id-input"
                    value={customId}
                    onChange={(e) => setCustomId(e.target.value)}
                    placeholder="模板英文标识"
                    className="input-field h-7 w-44 text-[11px]"
                  />
                </div>
                <textarea
                  rows={10}
                  data-testid="custom-skill-md-input"
                  value={customMd}
                  onChange={(e) => setCustomMd(e.target.value)}
                  className="input-field font-mono text-[11px] leading-relaxed resize-none"
                />
                {saveErr && (
                  <div
                    data-testid="custom-skill-error"
                    className="rounded-lg px-3 py-2 bg-[var(--accent-danger-soft)] border border-[var(--accent-danger-border)] text-[11px] text-[var(--accent-danger-ink)]"
                  >
                    {saveErr}
                  </div>
                )}
                <div className="flex justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => setCreateMode(false)}
                    className="btn-secondary h-8 px-3 text-[12px]"
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    data-testid="btn-save-custom-skill"
                    onClick={() => void handleSaveCustom()}
                    className="btn-primary h-8 px-3.5 text-[12px]"
                  >
                    <ShieldCheck className="w-3.5 h-3.5" />
                    <span>安全校验并保存</span>
                  </button>
                </div>
              </>
            ) : selected ? (
              <>
                {active && (!active.screenplaySkillId || !active.storyboardSkillId) && (
                  <p className="text-[11px] text-[var(--accent-amber-ink)]">
                    {[!active.screenplaySkillId && "编剧", !active.storyboardSkillId && "分镜"].filter(Boolean).join("、")}
                    未启用模板。主动停用后仅使用系统规则，版本已变化或恢复的模板需重新选择。
                  </p>
                )}
                <div className="flex items-start justify-between gap-3">
                  <div>
                    <h3 className="text-[13px] font-semibold text-[var(--text-primary)]">
                      {selected.name}
                    </h3>
                    <p className="text-[10px] text-[var(--text-muted)] tabular-nums mt-0.5">
                      ID: {selected.id} · 阶段: {selected.stage} · SHA-256: {selected.sha256.slice(0, 12)}
                    </p>
                  </div>
                  <button
                    type="button"
                    data-testid="btn-activate-skill-template"
                    disabled={busy || isSelectedActive || (selected.stage !== "screenplay" && selected.stage !== "storyboard")}
                    onClick={() => void handleActivate(selected)}
                    className={`h-7 px-3 rounded-md text-[11px] font-medium flex items-center gap-1 cursor-pointer shrink-0 ${
                      isSelectedActive
                        ? "bg-[var(--accent-success-soft)] border border-[var(--accent-success-border)] text-[var(--accent-success-text)]"
                        : "btn-primary"
                    }`}
                  >
                    <Check className="w-3 h-3" />
                    <span>{isSelectedActive ? "当前正在使用" : selected.stage !== "screenplay" && selected.stage !== "storyboard" ? "此阶段尚不可激活" : "设为本作品默认"}</span>
                  </button>
                </div>
                {isSelectedActive && (
                  <button type="button" data-testid="btn-disable-skill-template" disabled={busy}
                    onClick={() => void handleActivate(selected, true)}
                    className="btn-secondary self-start px-2 py-1 text-[11px]">
                    停用此阶段模板，仅用系统规则
                  </button>
                )}
                <pre className="flex-1 rounded-lg p-3 bg-[var(--bg-inset)] border border-[var(--border-subtle)] text-[12px] text-[var(--text-primary)] whitespace-pre-wrap leading-relaxed font-sans">
                  {selected.body}
                </pre>
              </>
            ) : null}
          </div>
        </div>
      </div>
    </ModalShell>
  );
}
