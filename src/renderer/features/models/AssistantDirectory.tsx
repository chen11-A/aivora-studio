import { useState } from "react";
import { Search } from "lucide-react";
import type { AccountCatalog } from "@shared/types/provider";

type Props = {
  catalog: AccountCatalog;
  choices: string[];
  current?: string;
  disabled: boolean;
  choose: (modelId: string) => void;
};

export function AssistantDirectory({ catalog, choices, current, disabled, choose }: Props) {
  const [query, setQuery] = useState("");
  const [onlyVision, setOnlyVision] = useState(false);
  const search = query.trim().toLowerCase();
  const includes = (id: string, name: string) => (id + " " + name).toLowerCase().includes(search);
  const vision = (id: string) => catalog.imageInputs?.[id] === "declared";
  const nameOf = (id: string) => Object.hasOwn(catalog.names, id) ? catalog.names[id] || id : id;
  const visible = choices.filter(id => (!onlyVision || vision(id)) && includes(id, nameOf(id)));
  const excluded = Object.entries(catalog.excludedNames ?? {}).filter(([id, name]) => includes(id, name));
  const count = Math.max(0, catalog.listedCount - choices.length);
  return (
    <div className="mt-3 space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <label className="flex min-w-0 flex-1 basis-44 items-center gap-2">
          <Search size={14} aria-hidden="true" />
          <input type="search" value={query} onChange={e => setQuery(e.target.value)}
            className="input-field min-w-0 flex-1 text-xs" aria-label="搜索账号目录"
            placeholder="按模型名称或 ID 搜索" />
        </label>
        <label className="inline-flex gap-1.5 items-center">
          <input type="checkbox" checked={onlyVision} onChange={e => setOnlyVision(e.target.checked)} />
          只看声明可读图的助手
        </label>
      </div>
      <ul className="panel-scroll grid max-h-48 gap-1 overflow-y-auto" aria-label="可选文字模型">
        {visible.map(id => {
          const selected = current === id;
          const label = nameOf(id);
          return <li key={id}>
            <button type="button" title={id} aria-pressed={selected} disabled={disabled || selected}
              className={"flex w-full flex-wrap items-center justify-between gap-1 rounded-md border px-2.5 py-2 text-left " +
                (selected ? "border-[var(--accent-primary-text)] text-[var(--accent-primary-text)]" :
                  "border-[var(--border-subtle)] hover:bg-[var(--bg-hover)] disabled:opacity-60")}
              onClick={() => choose(id)}>
              <span className="min-w-0 [overflow-wrap:anywhere]">
                <span className="font-medium">{label}{selected && " · 当前"}</span>
                {label !== id && <span className="ml-2 text-[11px] text-[var(--text-muted)]">{id}</span>}
              </span>
              <span className="text-[11px] text-[var(--text-secondary)]">
                {vision(id) ? "声明可读图" : catalog.imageInputs?.[id] === "unsupported" ? "不接收图片" : "读图待核"}
              </span>
            </button>
          </li>;
        })}
      </ul>
      {!visible.length && <p role="status">{choices.length ? "没有符合筛选条件的文字模型。" : "此目录未提供可选文字模型。"}
        {(query || onlyVision) && <button type="button" className="ml-2 underline" onClick={() => {
          setQuery(""); setOnlyVision(false);
        }}>清除筛选</button>}
      </p>}
      {count > 0 && <details>
        <summary className="cursor-pointer">还有 {count} 个目录条目未列入文字助手</summary>
        <p className="my-1 text-[var(--text-secondary)]">当前登录通道只接入文字创作。媒体生成或其他用途的条目不参与文字分配。</p>
        {catalog.excludedNames
          ? <ul className="max-h-24 overflow-auto text-[var(--text-muted)]">
              {excluded.map(([id,name]) => <li key={id} className="[overflow-wrap:anywhere]">
                {name === id ? id : name + " · " + id}
              </li>)}
              {!excluded.length && <li>没有与搜索词匹配的其他条目。</li>}
            </ul>
          : <p>旧目录没有保留这些条目的名称，请刷新目录。</p>}
      </details>}
      <p className="text-[11px] text-[var(--text-muted)]">按当前授权返回的可见目录列出。网页版的其他模型可能未对应用开放，读图能力以本次请求为准。</p>
    </div>
  );
}
