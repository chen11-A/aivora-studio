import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Check, Download, FolderOpen, Inbox, Radar, Sparkles, Video, Image as ImageIcon, X } from "lucide-react";
import type { Shot } from "@shared/types/domain";
import type { ExternalInboxItemView } from "@shared/types/v3-ipc";
import { getDesktopClient } from "../lib/desktop-client";
import { studioSessionToken, useStudioStore } from "../store/useStudioStore";
import { useEscapeLayer } from "./ui/OverlayShell";

type InboxProps = {
  projectId: string;
  episodeId: string | null;
  epShots: Shot[];
};

export function ExternalReturnInboxTopbarWidget(props: InboxProps) {
  const session = useStudioStore(studioSessionToken);
  return <EpisodeInbox key={JSON.stringify([session, props.projectId, props.episodeId])} {...props} session={session} />;
}

function EpisodeInbox(props: InboxProps & { session: number }) {
  const { projectId, episodeId, session } = props;
  const epShots = useMemo(() => props.epShots.filter(shot => shot.episodeId === episodeId), [props.epShots, episodeId]);
  const validIds = useMemo(() => new Set(epShots.map(s => s.id)), [epShots]);
  const revision = useRef(0);
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; revision.current++; };
  }, []);
  const activeShotId = useStudioStore((s) => s.activeShotId);
  const applyIncomingWorkspace = useStudioStore((s) => s.applyIncomingWorkspace);
  const showToast = useStudioStore((s) => s.showToast);

  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<ExternalInboxItemView[]>([]);
  const [watchEnabled, setWatchEnabled] = useState(false);
  const [watchFolderDir, setWatchFolderDir] = useState("");
  const [selectedShotByItem, setSelectedShotByItem] = useState<Record<string, string>>({});
  const [busyItemId, setBusyItemId] = useState<string | null>(null);

  const refreshInbox = useCallback(async () => {
    const request = ++revision.current;
    try {
      const res = await getDesktopClient().listExternalInbox({ projectId, episodeId });
      if (!mounted.current || request !== revision.current || session !== studioSessionToken() || !res.ok) return;
      setItems(res.items);
      setWatchEnabled(res.watchEnabled);
      setWatchFolderDir(res.watchFolderDir);
      setSelectedShotByItem(prev => {
        const next: Record<string, string> = {};
        for (const item of res.items) {
          const previous = prev[item.id];
          // A removed target requires a new choice, even if a different recommendation exists.
          next[item.id] = previous !== undefined
            ? (validIds.has(previous) ? previous : "")
            : [item.recommendedShotId, activeShotId, epShots[0]?.id]
                .find(id => id && validIds.has(id)) ?? "";
        }
        return next;
      });
    } catch {
      if (mounted.current && request === revision.current) setItems([]);
    }
  }, [projectId, episodeId, activeShotId, epShots, validIds, session]);

  useLayoutEffect(() => {
    revision.current++;
    setSelectedShotByItem(prev => {
      const invalid = Object.keys(prev).filter(key => prev[key] && !validIds.has(prev[key]!));
      if (!invalid.length) return prev;
      const next = { ...prev };
      for (const key of invalid) next[key] = "";
      return next;
    });
  }, [validIds]);

  useEffect(() => {
    void refreshInbox();
  }, [refreshInbox]);

  useEffect(() => {
    return getDesktopClient().onExternalDownloadDetected(() => {
      void refreshInbox();
    });
  }, [refreshInbox]);

  useEscapeLayer(open, () => setOpen(false));

  async function handleToggleWatch() {
    const next = await getDesktopClient().configureDownloadWatch({
      enabled: !watchEnabled,
      projectId,
    });
    setWatchEnabled(next.enabled);
    setWatchFolderDir(next.folderDir);
    showToast(next.enabled ? `已开启外采下载监听：${next.folderDir}` : "已暂停外采下载监听");
  }

  async function handlePickFolder() {
    const next = await getDesktopClient().configureDownloadWatch({
      enabled: true,
      pickFolder: true,
      projectId,
    });
    setWatchEnabled(next.enabled);
    setWatchFolderDir(next.folderDir);
    void refreshInbox();
  }

  async function handleAssign(item: ExternalInboxItemView, shotId: string, adoptImmediately: boolean) {
    if (!mounted.current || session !== studioSessionToken() || busyItemId) return;
    if (!episodeId || !validIds.has(shotId)) {
      showToast("请重新选择当前分集的镜头");
      return;
    }
    setBusyItemId(item.id);
    try {
      const res = await getDesktopClient().assignExternalInboxItem({
        projectId,
        episodeId,
        itemId: item.id,
        shotId,
        adoptImmediately,
      });
      if (!mounted.current || session !== studioSessionToken()) return;
      if (res.ok && res.workspace) {
        applyIncomingWorkspace(res.workspace);
      }
      showToast(res.message);
      await refreshInbox();
    } catch {
      if (mounted.current) showToast("归入失败，请刷新收件箱后重试");
    } finally {
      setBusyItemId(null);
    }
  }

  async function handleDismiss(itemId: string) {
    await getDesktopClient().dismissExternalInboxItem({ itemId });
    setItems((prev) => prev.filter((i) => i.id !== itemId));
  }

  return (
    <>
      <button
        type="button"
        className="btn-secondary relative"
        data-testid="btn-open-external-inbox"
        onClick={() => {
          setOpen((v) => !v);
          void refreshInbox();
        }}
        title="全局外采回流收件箱（Google Flow / 即梦 / 可灵下载文件首帧哈希自动认领）"
      >
        <Inbox
          className={`w-3.5 h-3.5 shrink-0 ${
            items.length > 0 ? "text-[var(--accent-success-text)]" : "text-[var(--text-secondary)]"
          }`}
        />
        <span className="hidden xl:inline">收件箱</span>
        {items.length > 0 && (
          <span
            data-testid="external-inbox-count-badge"
            className="px-1.5 min-w-[16px] h-4 rounded-full bg-[var(--accent-success)] text-white text-[10px] font-semibold flex items-center justify-center tabular-nums"
          >
            {items.length}
          </span>
        )}
      </button>

      {open && (
        <div
          role="dialog"
          aria-label="外采回流收件箱"
          data-testid="external-return-inbox-drawer"
          className="fixed top-12 right-3 bottom-9 z-40 w-[380px] max-w-[94vw] rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-strong)] shadow-2xl flex flex-col overflow-hidden"
        >
          <div className="px-4 py-3 border-b border-[var(--border-subtle)] flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0">
              <Download className="w-4 h-4 text-[var(--accent-success-text)] shrink-0" />
              <div className="min-w-0">
                <div className="text-[13px] font-semibold text-[var(--text-primary)] truncate">
                  外采回流收件箱 ({items.length})
                </div>
                <div className="text-[10px] text-[var(--text-muted)] truncate">
                  跨页面队列缓存 · 首帧 dHash 自动认领镜号
                </div>
              </div>
            </div>
            <button
              type="button"
              aria-label="关闭收件箱"
              onClick={() => setOpen(false)}
              className="aivora-pressable p-1 rounded-md hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          <div className="px-4 py-2 border-b border-[var(--border-subtle)] bg-[var(--bg-inset)] flex items-center justify-between gap-2 text-[11px]">
            <div className="flex items-center gap-1.5 min-w-0">
              <Radar
                className={`w-3.5 h-3.5 shrink-0 ${
                  watchEnabled ? "text-[var(--accent-success-text)]" : "text-[var(--text-muted)]"
                }`}
              />
              <span className="truncate text-[var(--text-secondary)]" title={watchFolderDir}>
                {watchEnabled ? `监听中：${watchFolderDir}` : "下载监听未开启"}
              </span>
            </div>
            <div className="flex items-center gap-1 shrink-0">
              <button
                type="button"
                data-testid="btn-inbox-toggle-watch"
                onClick={() => void handleToggleWatch()}
                className="h-6 px-2 rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:bg-[var(--bg-hover)] text-[10px] text-[var(--text-primary)] cursor-pointer"
              >
                {watchEnabled ? "暂停" : "开启监听"}
              </button>
              <button
                type="button"
                onClick={() => void handlePickFolder()}
                title="更换监听目录"
                className="h-6 px-1.5 rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] cursor-pointer"
              >
                <FolderOpen className="w-3 h-3" />
              </button>
            </div>
          </div>

          <div className="panel-scroll flex-1 p-3 flex flex-col gap-2.5">
            {items.length === 0 ? (
              <div className="py-12 px-4 text-center text-[12px] text-[var(--text-muted)] flex flex-col items-center gap-2">
                <Inbox className="w-7 h-7 opacity-50" />
                <div>暂无待认领的外采下载素材</div>
                <div className="text-[11px] opacity-80">
                  从 Google Flow / 即梦 / 可灵下载 MP4 或 PNG 后，即使正在剪辑或改剧本也会自动暂存至此并按首帧匹配镜号。
                </div>
              </div>
            ) : (
              items.map((item) => {
                const selected = selectedShotByItem[item.id] ?? "";
                const targetShotId = validIds.has(selected) ? selected : "";
                const busy = busyItemId !== null;
                return (
                  <div
                    key={item.id}
                    data-testid={`inbox-item-${item.id}`}
                    className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-inset)] p-2.5 flex flex-col gap-2"
                  >
                    <div className="flex items-start gap-2.5">
                      <div className="w-20 h-12 rounded-lg bg-black/70 border border-[var(--border-subtle)] overflow-hidden shrink-0 flex items-center justify-center relative">
                        {item.thumbnailDataUrl ? (
                          <img
                            src={item.thumbnailDataUrl}
                            alt={item.fileName}
                            className="w-full h-full object-cover"
                          />
                        ) : item.mediaKind === "video" ? (
                          <Video className="w-4 h-4 text-sky-300" />
                        ) : (
                          <ImageIcon className="w-4 h-4 text-emerald-300" />
                        )}
                        {item.durationSec !== null && (
                          <span className="absolute bottom-0.5 right-0.5 px-1 rounded bg-black/75 text-[9px] text-white tabular-nums">
                            {item.durationSec.toFixed(1)}s
                          </span>
                        )}
                      </div>
                      <div className="flex-1 min-w-0">
                        <div className="flex items-center justify-between gap-1">
                          <span className="text-[12px] font-medium text-[var(--text-primary)] truncate" title={item.fileName}>
                            {item.fileName}
                          </span>
                          <button
                            type="button"
                            data-testid={`btn-inbox-dismiss-${item.id}`}
                            aria-label="忽略此文件"
                            onClick={() => void handleDismiss(item.id)}
                            className="p-0.5 rounded hover:bg-[var(--bg-hover)] text-[var(--text-muted)] cursor-pointer shrink-0"
                          >
                            <X className="w-3.5 h-3.5" />
                          </button>
                        </div>
                        {item.recommendedShotLabel && (
                          <div
                            data-testid="inbox-dhash-match-badge"
                            className="mt-1 inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-[var(--accent-success-soft)] border border-[var(--accent-success-border)] text-[10px] text-[var(--accent-success-text)] font-medium max-w-full truncate"
                          >
                            <Sparkles className="w-2.5 h-2.5 shrink-0" />
                            <span className="truncate">
                              智能匹配：{item.recommendedShotLabel}
                              {item.similarityPct !== null ? `（首帧相似度 ${item.similarityPct}%）` : ""}
                            </span>
                          </div>
                        )}
                      </div>
                    </div>

                    <div className="flex items-center gap-1.5">
                      <select
                        aria-label="归入目标镜头"
                        data-testid={`inbox-shot-select-${item.id}`}
                        value={targetShotId}
                        disabled={busy || !epShots.length}
                        onChange={(e) => {
                          const id = e.target.value;
                          setSelectedShotByItem(prev => ({ ...prev, [item.id]: id }));
                        }}
                        className="input-field h-7 px-2 text-[11px] flex-1 min-w-0"
                      >
                        {!targetShotId && <option value="">{epShots.length ? "请重新选择镜头" : "本集暂无镜头"}</option>}
                        {epShots.map((s, idx) => (
                          <option key={s.id} value={s.id}>
                            镜 {String(idx + 1).padStart(2, "0")} · {s.title}
                          </option>
                        ))}
                      </select>
                      <button
                        type="button"
                        disabled={busy || !targetShotId}
                        data-testid={`btn-inbox-assign-candidate-${item.id}`}
                        onClick={() => void handleAssign(item, targetShotId, false)}
                        title="仅作为新候选版本入库，不覆盖当前已采用画面（F04 安全模式）"
                        className="aivora-pressable h-7 px-2 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:bg-[var(--bg-hover)] text-[11px] text-[var(--text-primary)] cursor-pointer shrink-0 disabled:opacity-40"
                      >
                        归为候选
                      </button>
                      <button
                        type="button"
                        disabled={busy || !targetShotId}
                        data-testid={`btn-inbox-assign-adopt-${item.id}`}
                        onClick={() => void handleAssign(item, targetShotId, true)}
                        title="归入目标镜头并立即设为当前采用版本"
                        className="aivora-pressable h-7 px-2 rounded-md bg-[var(--accent-success)] hover:bg-[var(--accent-success-hover)] text-white text-[11px] font-semibold inline-flex items-center gap-1 cursor-pointer shrink-0 disabled:opacity-40"
                      >
                        <Check className="w-3 h-3" />
                        <span>归入并采用</span>
                      </button>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </div>
      )}
    </>
  );
}
