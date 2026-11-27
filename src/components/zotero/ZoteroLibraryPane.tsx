import { useMemo, useState } from "react";
import {
  AlertTriangle,
  BookMarked,
  ChevronDown,
  ChevronRight,
  Clock,
  FileText,
  Folder,
  FolderOpen,
  Highlighter,
  Loader2,
  RefreshCw,
  Search,
  StickyNote,
  Tag,
  UploadCloud,
  Wifi,
} from "lucide-react";
import type {
  ZoteroCollection,
  ZoteroItemSummary,
  ZoteroStatus,
} from "../../types/orion";
import { AnimatedNumber } from "../Motion";

interface ZoteroLibraryPaneProps {
  status: ZoteroStatus | null;
  collections: ZoteroCollection[];
  items: ZoteroItemSummary[];
  loading: boolean;
  flushing: boolean;
  flushFeedback: string | null;
  selectedCollectionKey: string | null;
  onSelectCollectionKey: (key: string | null) => void;
  selectedTag: string | null;
  onSelectTag: (tag: string | null) => void;
  searchQuery: string;
  onSearchQueryChange: (q: string) => void;
  pdfOnly: boolean;
  onPdfOnlyChange: (v: boolean) => void;
  selectedItemKey: string | null;
  onSelectItem: (item: ZoteroItemSummary) => void;
  onRefresh: () => void;
  onFlushPending: () => void;
}

interface CollectionNode extends ZoteroCollection {
  children: CollectionNode[];
}

export function ZoteroLibraryPane({
  status,
  collections,
  items,
  loading,
  flushing,
  flushFeedback,
  selectedCollectionKey,
  onSelectCollectionKey,
  selectedTag,
  onSelectTag,
  searchQuery,
  onSearchQueryChange,
  pdfOnly,
  onPdfOnlyChange,
  selectedItemKey,
  onSelectItem,
  onRefresh,
  onFlushPending,
}: ZoteroLibraryPaneProps) {
  const [collectionsExpanded, setCollectionsExpanded] = useState(true);
  const [tagsExpanded, setTagsExpanded] = useState(false);
  const [expandedNodeKeys, setExpandedNodeKeys] = useState<Set<string>>(new Set());

  // Build hierarchical collection tree from parentKey
  const collectionTree = useMemo(() => {
    const nodeMap = new Map<string, CollectionNode>();
    for (const c of collections) {
      nodeMap.set(c.key, { ...c, children: [] });
    }
    const roots: CollectionNode[] = [];
    for (const node of nodeMap.values()) {
      if (node.parentKey && nodeMap.has(node.parentKey)) {
        nodeMap.get(node.parentKey)!.children.push(node);
      } else {
        roots.push(node);
      }
    }
    const sortNodes = (list: CollectionNode[]) => {
      list.sort((a, b) => a.name.localeCompare(b.name, "zh-CN"));
      list.forEach((n) => sortNodes(n.children));
    };
    sortNodes(roots);
    return roots;
  }, [collections]);

  // Extract top tags with frequency across current items
  const topTags = useMemo(() => {
    const counts = new Map<string, number>();
    for (const item of items) {
      for (const tag of item.tags) {
        const clean = tag.trim();
        if (!clean) continue;
        counts.set(clean, (counts.get(clean) ?? 0) + 1);
      }
    }
    return [...counts.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 24);
  }, [items]);

  function toggleExpandNode(key: string) {
    setExpandedNodeKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }

  function renderCollectionNodes(nodes: CollectionNode[], depth = 0) {
    return nodes.map((node) => {
      const isSelected = selectedCollectionKey === node.key;
      const hasChildren = node.children.length > 0;
      const isOpen = expandedNodeKeys.has(node.key);
      return (
        <div key={node.key}>
          <div
            style={{ paddingLeft: `${8 + depth * 14}px` }}
            className={`group flex items-center gap-1 rounded-lg pr-2 py-1 text-xs transition-colors ${
              isSelected
                ? "bg-[var(--accent-soft)] font-medium text-[var(--accent)]"
                : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            }`}
          >
            {hasChildren ? (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  toggleExpandNode(node.key);
                }}
                className="rounded p-0.5 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              >
                {isOpen ? (
                  <ChevronDown className="h-3 w-3" />
                ) : (
                  <ChevronRight className="h-3 w-3" />
                )}
              </button>
            ) : (
              <span className="inline-block w-4 shrink-0" />
            )}
            <button
              type="button"
              onClick={() => onSelectCollectionKey(isSelected ? null : node.key)}
              className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
            >
              {isSelected ? (
                <FolderOpen className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />
              ) : (
                <Folder className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
              )}
              <span className="truncate">{node.name}</span>
              <span className="ml-auto shrink-0 text-[10px] tabular-nums text-[var(--text-muted)]">
                {node.itemCount}
              </span>
            </button>
          </div>
          {hasChildren && isOpen && renderCollectionNodes(node.children, depth + 1)}
        </div>
      );
    });
  }

  // Status indicator badge logic
  const statusInfo = useMemo(() => {
    if (!status) {
      return {
        label: "检测 Zotero...",
        dotClass: "bg-slate-400",
        pillClass: "border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-muted)]",
      };
    }
    if (!status.dbExists) {
      return {
        label: "未找到数据库",
        dotClass: "bg-red-500",
        pillClass: "border-red-500/35 bg-red-500/10 text-[var(--danger,#ef4444)]",
      };
    }
    if (status.writeMode === "web_api") {
      return {
        label: "Web API 在线",
        dotClass: "bg-emerald-500",
        pillClass: "border-emerald-500/35 bg-emerald-500/10 text-[var(--emerald,#10b981)]",
      };
    }
    if (status.writeMode === "direct_sqlite" && !status.zoteroRunning) {
      return {
        label: "离线可直写",
        dotClass: "bg-emerald-500",
        pillClass: "border-emerald-500/35 bg-emerald-500/10 text-[var(--emerald,#10b981)]",
      };
    }
    return {
      label: "Zotero 运行中 · 队列模式",
      dotClass: "bg-amber-400",
      pillClass: "border-amber-500/35 bg-amber-500/10 text-[var(--amber,#f59e0b)]",
    };
  }, [status]);

  return (
    <aside className="flex h-full w-[280px] shrink-0 flex-col border-r border-[var(--border-subtle)] bg-[var(--bg-surface)]">
      {/* Live Zotero Status Bar */}
      <div className="space-y-2 border-b border-[var(--border-subtle)] p-3">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 min-w-0">
            <BookMarked className="h-4 w-4 shrink-0 text-[var(--accent)]" />
            <span className="truncate text-xs font-semibold text-[var(--text-primary)]">
              Zotero 文库
            </span>
            {status && (
              <span className="shrink-0 text-[11px] tabular-nums text-[var(--text-muted)]">
                (<AnimatedNumber value={status.totalItems} />)
              </span>
            )}
          </div>
          <button
            type="button"
            onClick={onRefresh}
            title="刷新 Zotero 文献库快照"
            className="rounded-md p-1 text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
          </button>
        </div>

        {/* Mode Pill */}
        <div className="flex flex-wrap items-center gap-1.5">
          <span
            className={`inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[10px] font-medium ${statusInfo.pillClass}`}
          >
            <span className={`h-1.5 w-1.5 rounded-full ${statusInfo.dotClass}`} />
            {statusInfo.label}
          </span>
          {status?.localApiOnline && (
            <span className="inline-flex items-center gap-1 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[10px] text-[var(--text-muted)]">
              <Wifi className="h-2.5 w-2.5 text-emerald-400" />
              23119
            </span>
          )}
        </div>

        {/* Pending Writes Banner & Flush Button */}
        {status && status.pendingWritesCount > 0 && (
          <div className="rounded-lg border border-amber-500/35 bg-amber-500/10 p-2">
            <div className="flex items-center justify-between gap-1.5 text-[11px] font-medium text-[var(--amber,#f59e0b)]">
              <span className="inline-flex items-center gap-1">
                <Clock className="h-3 w-3" />
                待回写 <AnimatedNumber value={status.pendingWritesCount} /> 条
              </span>
              <button
                type="button"
                disabled={flushing}
                onClick={onFlushPending}
                className="inline-flex items-center gap-1 rounded-md bg-amber-500 px-2 py-0.5 text-[10px] font-semibold text-slate-950 hover:bg-amber-400 disabled:opacity-50"
              >
                {flushing ? (
                  <Loader2 className="h-2.5 w-2.5 animate-spin" />
                ) : (
                  <UploadCloud className="h-2.5 w-2.5" />
                )}
                立即写回 Zotero
              </button>
            </div>
            {status.zoteroRunning && status.writeMode === "queued" && (
              <p className="mt-1 text-[10px] leading-snug text-[var(--text-muted)]">
                检测到 Zotero 客户端正在运行，关闭后点击上方按钮可安全直写本地库。
              </p>
            )}
          </div>
        )}

        {flushFeedback && (
          <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1.5 text-[10px] leading-snug text-[var(--text-secondary)]">
            {flushFeedback}
          </div>
        )}
      </div>

      {/* Search + PDF-only filter */}
      <div className="space-y-2 border-b border-[var(--border-subtle)] p-2.5">
        <div className="relative">
          <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => onSearchQueryChange(e.target.value)}
            placeholder="搜索标题、作者、期刊、DOI..."
            className="h-8 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] pr-2.5 pl-8 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none focus:border-[var(--accent)]"
          />
        </div>
        <div className="flex items-center justify-between gap-2 text-[11px]">
          <label className="inline-flex cursor-pointer items-center gap-1.5 text-[var(--text-secondary)]">
            <input
              type="checkbox"
              checked={pdfOnly}
              onChange={(e) => onPdfOnlyChange(e.target.checked)}
              className="accent-[var(--accent)]"
            />
            仅含 PDF 附件
          </label>
          {(selectedCollectionKey || selectedTag) && (
            <button
              type="button"
              onClick={() => {
                onSelectCollectionKey(null);
                onSelectTag(null);
              }}
              className="text-[var(--accent)] hover:underline"
            >
              重置筛选
            </button>
          )}
        </div>
      </div>

      {/* Collections Tree + Tags Accordion */}
      <div className="max-h-48 shrink-0 overflow-y-auto border-b border-[var(--border-subtle)] px-2 py-2">
        <button
          type="button"
          onClick={() => setCollectionsExpanded((v) => !v)}
          className="flex w-full items-center justify-between px-1.5 py-1 text-[11px] font-semibold text-[var(--text-muted)] hover:text-[var(--text-primary)]"
        >
          <span className="inline-flex items-center gap-1">
            {collectionsExpanded ? (
              <ChevronDown className="h-3 w-3" />
            ) : (
              <ChevronRight className="h-3 w-3" />
            )}
            分类目录 (<AnimatedNumber value={collections.length} />)
          </span>
        </button>

        {collectionsExpanded && (
          <div className="mt-0.5 space-y-0.5">
            <button
              type="button"
              onClick={() => onSelectCollectionKey(null)}
              className={`flex w-full items-center gap-1.5 rounded-lg px-2 py-1 text-left text-xs transition-colors ${
                selectedCollectionKey === null
                  ? "bg-[var(--accent-soft)] font-medium text-[var(--accent)]"
                  : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
              }`}
            >
              <BookMarked className="h-3.5 w-3.5 shrink-0" />
              <span className="truncate">全部文献</span>
              <span className="ml-auto text-[10px] tabular-nums text-[var(--text-muted)]">
                <AnimatedNumber value={status?.totalItems ?? items.length} />
              </span>
            </button>
            {renderCollectionNodes(collectionTree)}
          </div>
        )}

        {/* Tags collapsible */}
        {topTags.length > 0 && (
          <div className="mt-2 border-t border-[var(--border-subtle)] pt-1.5">
            <button
              type="button"
              onClick={() => setTagsExpanded((v) => !v)}
              className="flex w-full items-center justify-between px-1.5 py-1 text-[11px] font-semibold text-[var(--text-muted)] hover:text-[var(--text-primary)]"
            >
              <span className="inline-flex items-center gap-1">
                {tagsExpanded ? (
                  <ChevronDown className="h-3 w-3" />
                ) : (
                  <ChevronRight className="h-3 w-3" />
                )}
                <Tag className="h-3 w-3" />
                标签 ({topTags.length})
              </span>
            </button>
            {tagsExpanded && (
              <div className="mt-1 flex flex-wrap gap-1 px-1.5 pb-1">
                {topTags.map(([tag, count]) => {
                  const active = selectedTag === tag;
                  return (
                    <button
                      key={tag}
                      type="button"
                      onClick={() => onSelectTag(active ? null : tag)}
                      className={`rounded-md border px-1.5 py-0.5 text-[10px] transition-colors ${
                        active
                          ? "border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--accent)]"
                          : "border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[var(--text-secondary)] hover:border-[var(--border-strong)]"
                      }`}
                    >
                      #{tag} <span className="opacity-65">{count}</span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Scrollable Paper List */}
      <div className="flex-1 overflow-y-auto p-2 space-y-1">
        {loading && items.length === 0 ? (
          <div className="flex h-36 items-center justify-center gap-2 text-xs text-[var(--text-muted)]">
            <Loader2 className="h-4 w-4 animate-spin text-[var(--accent)]" />
            读取文献列表...
          </div>
        ) : !status?.dbExists && items.length === 0 ? (
          <div className="rounded-xl border border-dashed border-[var(--border-subtle)] p-4 text-center text-xs text-[var(--text-muted)]">
            <AlertTriangle className="mx-auto mb-2 h-5 w-5 text-amber-400" />
            未检测到本地 Zotero 数据库，请前往「设置」确认 Zotero 数据目录路径。
          </div>
        ) : items.length === 0 ? (
          <div className="py-10 text-center text-xs text-[var(--text-muted)]">
            当前筛选条件下无匹配文献
          </div>
        ) : (
          items.map((item) => {
            const active = selectedItemKey === item.key;
            const authorLine =
              item.authors.length > 0
                ? `${item.authors[0]}${item.authors.length > 1 ? " et al." : ""}`
                : "未知作者";
            return (
              <button
                key={item.key}
                type="button"
                onClick={() => onSelectItem(item)}
                className={`block w-full rounded-xl border p-2.5 text-left transition-all ${
                  active
                    ? "border-[var(--accent)] bg-[var(--accent-soft)]/70"
                    : "border-transparent bg-transparent hover:border-[var(--border-subtle)] hover:bg-[var(--bg-hover)]"
                }`}
              >
                <div className="line-clamp-2 text-xs font-semibold leading-snug text-[var(--text-primary)]">
                  {item.title || "（无标题文献）"}
                </div>
                <div className="mt-1 flex items-center gap-1.5 text-[11px] text-[var(--text-muted)]">
                  <span className="truncate">{authorLine}</span>
                  {item.year && (
                    <>
                      <span>·</span>
                      <span className="shrink-0 tabular-nums">{item.year}</span>
                    </>
                  )}
                </div>
                {item.venue && (
                  <div className="mt-0.5 truncate text-[10px] text-[var(--text-muted)]/80">
                    {item.venue}
                  </div>
                )}
                <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-[10px]">
                  {item.primaryPdfKey ? (
                    <span className="inline-flex items-center gap-0.5 rounded bg-blue-500/15 px-1.5 py-0.5 font-medium text-[var(--accent)]">
                      <FileText className="h-2.5 w-2.5" />
                      PDF
                    </span>
                  ) : (
                    <span className="rounded bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[var(--text-muted)]">
                      无 PDF
                    </span>
                  )}
                  {item.annotationCount > 0 && (
                    <span className="inline-flex items-center gap-0.5 text-[var(--text-muted)] tabular-nums">
                      <Highlighter className="h-2.5 w-2.5 text-amber-400" />
                      {item.annotationCount}
                    </span>
                  )}
                  {item.noteCount > 0 && (
                    <span className="inline-flex items-center gap-0.5 text-[var(--text-muted)] tabular-nums">
                      <StickyNote className="h-2.5 w-2.5 text-emerald-400" />
                      {item.noteCount}
                    </span>
                  )}
                  {item.pendingWritesCount > 0 && (
                    <span className="ml-auto rounded bg-amber-500/15 px-1.5 py-0.5 font-medium text-[var(--amber,#f59e0b)]">
                      待写 {item.pendingWritesCount}
                    </span>
                  )}
                </div>
              </button>
            );
          })
        )}
      </div>
    </aside>
  );
}
