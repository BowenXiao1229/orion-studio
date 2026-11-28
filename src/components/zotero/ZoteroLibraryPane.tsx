import { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowLeft,
  BookMarked,
  ChevronDown,
  ChevronRight,
  Clock,
  Crop,
  FileText,
  Folder,
  FolderOpen,
  Highlighter,
  Loader2,
  MessageSquarePlus,
  Pencil,
  RefreshCw,
  Search,
  StickyNote,
  Tag,
  Trash2,
  UploadCloud,
  Wifi,
} from "lucide-react";
import type {
  ZoteroAnnotation,
  ZoteroCollection,
  ZoteroItemDetail,
  ZoteroItemSummary,
  ZoteroStatus,
} from "../../types/orion";
import {
  AnimatePresence,
  AnimatedNumber,
  DocumentStage,
  EASE_OUT_EXPO,
  motion,
  useReducedMotion,
} from "../Motion";
import { useI18n } from "../I18nContext";

interface ZoteroLibraryPaneProps {
  mode: "library" | "outline";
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
  onEnterItem: (item: ZoteroItemSummary) => void;
  onExitOutline: () => void;
  activeDetail: ZoteroItemDetail | null;
  annotations: ZoteroAnnotation[];
  currentPage: number;
  activeAnnotationKey: string | null;
  deletingAnnotationKey: string | null;
  onJumpToAnnotation: (ann: ZoteroAnnotation) => void;
  onAskAnnotation: (ann: ZoteroAnnotation) => void;
  onEditAnnotation: (ann: ZoteroAnnotation) => void;
  onDeleteAnnotation: (ann: ZoteroAnnotation) => void;
  onRefresh: () => void;
  onFlushPending: () => void;
}

interface CollectionNode extends ZoteroCollection {
  children: CollectionNode[];
}

function getSyncDotClass(
  syncStatus: ZoteroAnnotation["syncStatus"],
  tr: (zh: string, en: string) => string,
): { cls: string; title: string } {
  if (syncStatus === "pending") {
    return { cls: "bg-amber-400", title: tr("待写回 Zotero", "Pending sync to Zotero") };
  }
  if (syncStatus === "unsynced_local") {
    return { cls: "bg-[var(--accent)]", title: tr("已写入本地 Zotero", "Saved to local Zotero") };
  }
  return { cls: "bg-emerald-500", title: tr("已同步", "Synced") };
}

export function ZoteroLibraryPane({
  mode,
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
  onEnterItem,
  onExitOutline,
  activeDetail,
  annotations,
  currentPage,
  activeAnnotationKey,
  deletingAnnotationKey,
  onJumpToAnnotation,
  onAskAnnotation,
  onEditAnnotation,
  onDeleteAnnotation,
  onRefresh,
  onFlushPending,
}: ZoteroLibraryPaneProps) {
  const { tr, locale } = useI18n();
  const reducedMotion = useReducedMotion();
  const [collectionsExpanded, setCollectionsExpanded] = useState(true);
  const [tagsExpanded, setTagsExpanded] = useState(false);
  const [expandedNodeKeys, setExpandedNodeKeys] = useState<Set<string>>(new Set());

  // Outline filters
  const [outlineColorFilter, setOutlineColorFilter] = useState<string | null>(null);
  const [outlineSearch, setOutlineSearch] = useState("");

  // Preserve library list scroll offset when entering/exiting Outline mode
  const libraryListRef = useRef<HTMLDivElement | null>(null);
  const savedLibraryScrollTopRef = useRef(0);

  useEffect(() => {
    setOutlineColorFilter(null);
    setOutlineSearch("");
  }, [activeDetail?.summary.key]);

  useEffect(() => {
    if (mode === "library") {
      const raf = window.requestAnimationFrame(() => {
        if (libraryListRef.current) {
          libraryListRef.current.scrollTop = savedLibraryScrollTopRef.current;
        }
      });
      return () => window.cancelAnimationFrame(raf);
    }
  }, [mode]);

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
      list.sort((a, b) => a.name.localeCompare(b.name, locale));
      list.forEach((n) => sortNodes(n.children));
    };
    sortNodes(roots);
    return roots;
  }, [collections, locale]);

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
    return [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 24);
  }, [items]);

  // Available highlight colors in current paper
  const outlineColors = useMemo(() => {
    const counts = new Map<string, number>();
    for (const ann of annotations) {
      const c = (ann.color || "#ffd400").toLowerCase();
      counts.set(c, (counts.get(c) ?? 0) + 1);
    }
    return [...counts.entries()];
  }, [annotations]);

  // Filtered & page-grouped annotations for Outline mode
  const groupedOutline = useMemo(() => {
    const q = outlineSearch.trim().toLowerCase();
    const filtered = annotations.filter((ann) => {
      if (outlineColorFilter && (ann.color || "#ffd400").toLowerCase() !== outlineColorFilter) {
        return false;
      }
      if (q) {
        const pNum = (ann.position?.pageIndex ?? 0) + 1;
        const hay = `${ann.text ?? ""} ${ann.comment ?? ""} p.${pNum} page ${pNum}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    const groups = new Map<number, ZoteroAnnotation[]>();
    for (const ann of filtered) {
      const pageNum = (ann.position?.pageIndex ?? 0) + 1;
      const list = groups.get(pageNum) ?? [];
      list.push(ann);
      groups.set(pageNum, list);
    }
    return [...groups.entries()].sort((a, b) => a[0] - b[0]);
  }, [annotations, outlineColorFilter, outlineSearch]);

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
            className={`group flex items-center gap-1 rounded-lg py-1 pr-2 text-xs transition-colors ${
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

  const statusInfo = useMemo(() => {
    if (!status) {
      return {
        label: tr("检测中", "Checking"),
        dotClass: "bg-slate-400",
        pillClass: "border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-muted)]",
      };
    }
    if (!status.dbExists) {
      return {
        label: tr("未找到数据库", "DB Missing"),
        dotClass: "bg-red-500",
        pillClass: "border-red-500/35 bg-red-500/10 text-[var(--danger,#ef4444)]",
      };
    }
    if (status.writeMode === "web_api") {
      return {
        label: "Web API",
        dotClass: "bg-emerald-500",
        pillClass: "border-emerald-500/35 bg-emerald-500/10 text-[var(--emerald,#10b981)]",
      };
    }
    if (status.writeMode === "direct_sqlite" && !status.zoteroRunning) {
      return {
        label: tr("离线直写", "Direct Write"),
        dotClass: "bg-emerald-500",
        pillClass: "border-emerald-500/35 bg-emerald-500/10 text-[var(--emerald,#10b981)]",
      };
    }
    return {
      label: tr("队列模式", "Queue Mode"),
      dotClass: "bg-amber-400",
      pillClass: "border-amber-500/35 bg-amber-500/10 text-[var(--amber,#f59e0b)]",
    };
  }, [status, tr]);

  const outlineAuthorYear = useMemo(() => {
    const sum = activeDetail?.summary;
    if (!sum) return "";
    const firstAuthor =
      sum.authors.length > 0
        ? `${sum.authors[0]}${sum.authors.length > 1 ? " et al." : ""}`
        : "";
    return [firstAuthor, sum.year].filter(Boolean).join(" · ");
  }, [activeDetail]);

  return (
    <aside className="flex h-full w-[288px] shrink-0 flex-col overflow-hidden border-r border-[var(--border-subtle)] bg-[var(--bg-surface)]">
      <DocumentStage
        docKey={mode}
        direction={mode === "outline" ? "left" : "right"}
        mode="wait"
        className="flex min-h-0 flex-1 flex-col overflow-hidden"
      >
        {mode === "outline" ? (
          /* ================================================================
           * HIGHLIGHTS OUTLINE MODE (Entered via Double-Click on a Paper)
           * ================================================================ */
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
            {/* Sticky Back + Paper Meta Header */}
            <div className="shrink-0 space-y-2.5 border-b border-[var(--border-subtle)] p-3">
              <div className="flex items-center justify-between gap-1.5">
                <button
                  type="button"
                  data-ripple="true"
                  onClick={onExitOutline}
                  className="orion-btn-ghost -ml-1 inline-flex items-center gap-1.5 rounded-lg px-2 py-1 text-xs font-medium text-[var(--text-primary)]"
                >
                  <ArrowLeft className="h-3.5 w-3.5 text-[var(--accent)]" />
                  {tr("返回文献列表", "Back to Library")}
                </button>
                <div className="flex items-center gap-1">
                  {status && status.pendingWritesCount > 0 && (
                    <button
                      type="button"
                      data-ripple="true"
                      disabled={flushing}
                      onClick={onFlushPending}
                      title={tr("写回待同步记录到 Zotero", "Sync pending changes to Zotero")}
                      className="inline-flex items-center gap-1 rounded-md bg-amber-500/15 px-1.5 py-1 text-[10px] font-medium text-[var(--amber,#f59e0b)] hover:bg-amber-500/25 disabled:opacity-50"
                    >
                      {flushing ? (
                        <Loader2 className="h-3 w-3 animate-spin" />
                      ) : (
                        <UploadCloud className="h-3 w-3" />
                      )}
                      {status.pendingWritesCount}
                    </button>
                  )}
                  <button
                    type="button"
                    data-ripple="true"
                    onClick={onRefresh}
                    title={tr("刷新", "Refresh")}
                    className="orion-btn-ghost rounded-md p-1"
                  >
                    <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
                  </button>
                </div>
              </div>

              {/* Current Paper Mini Card */}
              <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-2">
                <div className="line-clamp-2 text-xs font-semibold leading-snug text-[var(--text-primary)]">
                  {activeDetail?.summary.title || tr("当前文献", "Current Paper")}
                </div>
                <div className="mt-1 flex items-center justify-between gap-2 text-[11px] text-[var(--text-muted)]">
                  <span className="truncate">{outlineAuthorYear || tr("高亮大纲", "Highlights Outline")}</span>
                  <span className="inline-flex shrink-0 items-center gap-1 font-medium tabular-nums text-[var(--text-secondary)]">
                    <Highlighter className="h-3 w-3 text-amber-400" />
                    <AnimatedNumber value={annotations.length} />
                  </span>
                </div>
              </div>

              {/* Color filter dots + optional search */}
              {annotations.length > 0 && (
                <div className="space-y-2">
                  {outlineColors.length > 1 && (
                    <div className="flex flex-wrap items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => setOutlineColorFilter(null)}
                        className={`rounded-full border px-2 py-0.5 text-[10.5px] font-medium transition-colors ${
                          outlineColorFilter === null
                            ? "border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--accent)]"
                            : "border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                        }`}
                      >
                        {tr("全部", "All")}
                      </button>
                      {outlineColors.map(([hex, count]) => {
                        const active = outlineColorFilter === hex;
                        return (
                          <button
                            key={hex}
                            type="button"
                            onClick={() => setOutlineColorFilter(active ? null : hex)}
                            className={`inline-flex items-center gap-1 rounded-full border px-1.5 py-0.5 text-[10px] tabular-nums transition-all ${
                              active
                                ? "border-[var(--text-primary)] bg-[var(--bg-elevated)] text-[var(--text-primary)]"
                                : "border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[var(--text-muted)] hover:border-[var(--border-strong)]"
                            }`}
                          >
                            <span
                              className="h-2.5 w-2.5 rounded-full"
                              style={{ backgroundColor: hex }}
                            />
                            {count}
                          </button>
                        );
                      })}
                    </div>
                  )}

                  {annotations.length > 6 && (
                    <div className="relative">
                      <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3 w-3 -translate-y-1/2 text-[var(--text-muted)]" />
                      <input
                        type="text"
                        value={outlineSearch}
                        onChange={(e) => setOutlineSearch(e.target.value)}
                        placeholder={tr("筛选高亮内容...", "Filter highlights...")}
                        className="h-7 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] pr-2.5 pl-7 text-[11.5px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none focus:border-[var(--accent)]"
                      />
                    </div>
                  )}
                </div>
              )}

              {flushFeedback && (
                <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1.5 text-[10.5px] leading-snug text-[var(--text-secondary)]">
                  {flushFeedback}
                </div>
              )}
            </div>

            {/* Page-Grouped Highlights Outline Feed */}
            <div className="flex-1 overflow-y-auto px-2.5 py-2.5">
              {annotations.length === 0 ? (
                <div className="mt-8 rounded-xl border border-dashed border-[var(--border-subtle)] px-4 py-8 text-center">
                  <Highlighter className="mx-auto mb-2 h-6 w-6 text-[var(--text-muted)]/40" />
                  <div className="text-xs font-medium text-[var(--text-primary)]">
                    {tr("暂无高亮", "No highlights yet")}
                  </div>
                  <div className="mt-1 text-[11px] text-[var(--text-muted)]">
                    {tr("划选文字或框选图像即可添加", "Select text or drag a box over figures to highlight")}
                  </div>
                </div>
              ) : groupedOutline.length === 0 ? (
                <div className="py-10 text-center text-xs text-[var(--text-muted)]">
                  {tr("无匹配高亮", "No matching highlights")}
                </div>
              ) : (
                <div className="space-y-3">
                  {groupedOutline.map(([pageNum, pageAnns]) => {
                    const isCurrentPage = pageNum === currentPage;
                    return (
                      <div key={pageNum} className="space-y-1.5">
                        {/* Sticky Page Divider */}
                        <div className="sticky top-0 z-10 flex items-center justify-between bg-[var(--glass-bg-elevated)] px-1 py-1 backdrop-blur-lg">
                          <span
                            className={`inline-flex items-center gap-1.5 text-[10.5px] font-semibold tabular-nums ${
                              isCurrentPage ? "text-[var(--accent)]" : "text-[var(--text-muted)]"
                            }`}
                          >
                            {isCurrentPage && (
                              <span className="h-1.5 w-1.5 rounded-full bg-[var(--accent)]" />
                            )}
                            {tr("第 {n} 页", "Page {n}", { n: pageNum })}
                          </span>
                          <span className="text-[10px] tabular-nums text-[var(--text-muted)]">
                            {pageAnns.length}
                          </span>
                        </div>

                        <AnimatePresence initial={false}>
                          {pageAnns.map((ann, idx) => {
                            const isActive = activeAnnotationKey === ann.key;
                            const isDeleting = deletingAnnotationKey === ann.key;
                            const syncDot = getSyncDotClass(ann.syncStatus, tr);
                            const isAreaClip = ann.annotationType === "image";

                            return (
                              <motion.div
                                key={ann.key}
                                layout={!reducedMotion}
                                initial={reducedMotion ? false : { opacity: 0, y: 6 }}
                                animate={{ opacity: 1, y: 0 }}
                                exit={
                                  reducedMotion
                                    ? { opacity: 0 }
                                    : { opacity: 0, x: -12, transition: { duration: 0.16 } }
                                }
                                transition={{
                                  duration: 0.2,
                                  delay: reducedMotion ? 0 : Math.min(idx, 6) * 0.024,
                                  ease: EASE_OUT_EXPO,
                                }}
                                role="button"
                                tabIndex={0}
                                onClick={() => onJumpToAnnotation(ann)}
                                onKeyDown={(e) => {
                                  if (e.key === "Enter" || e.key === " ") {
                                    e.preventDefault();
                                    onJumpToAnnotation(ann);
                                  }
                                }}
                                style={{
                                  borderLeftWidth: "3px",
                                  borderLeftColor: ann.color || "#ffd400",
                                }}
                                className={`group relative cursor-pointer rounded-lg border px-2.5 py-2 text-left transition-colors ${
                                  isActive
                                    ? "border-[var(--accent)] bg-[var(--accent-soft)]/55"
                                    : "border-[var(--border-subtle)] bg-[var(--bg-canvas)]/70 hover:border-[var(--border-strong)] hover:bg-[var(--bg-hover)]"
                                }`}
                              >
                                {/* Top Meta + Hover Actions */}
                                <div className="flex items-center justify-between gap-1">
                                  <div className="flex items-center gap-1.5 text-[10px] text-[var(--text-muted)]">
                                    <span
                                      title={syncDot.title}
                                      className={`h-1.5 w-1.5 rounded-full ${syncDot.cls}`}
                                    />
                                    <span className="tabular-nums">
                                      {tr("P.{p}", "p.{p}", { p: ann.pageLabel || pageNum })}
                                    </span>
                                    {isAreaClip && (
                                      <span className="inline-flex items-center gap-0.5 rounded bg-[var(--bg-elevated)] px-1 py-0.2 text-[9.5px] text-[var(--text-secondary)]">
                                        <Crop className="h-2.5 w-2.5" />
                                        {tr("框选", "Area")}
                                      </span>
                                    )}
                                  </div>

                                  <div
                                    onClick={(e) => e.stopPropagation()}
                                    className="flex items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100"
                                  >
                                    {ann.text && (
                                      <button
                                        type="button"
                                        onClick={() => onAskAnnotation(ann)}
                                        title={tr("发送到伴读提问", "Ask in companion chat")}
                                        className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--accent-soft)] hover:text-[var(--accent)]"
                                      >
                                        <MessageSquarePlus className="h-3 w-3" />
                                      </button>
                                    )}
                                    <button
                                      type="button"
                                      onClick={() => onEditAnnotation(ann)}
                                      title={tr("编辑批注", "Edit annotation")}
                                      className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
                                    >
                                      <Pencil className="h-3 w-3" />
                                    </button>
                                    <button
                                      type="button"
                                      disabled={isDeleting}
                                      onClick={() => onDeleteAnnotation(ann)}
                                      title={tr("删除高亮", "Delete highlight")}
                                      className="rounded p-1 text-[var(--text-muted)] hover:bg-red-500/15 hover:text-[var(--danger,#ef4444)] disabled:opacity-45"
                                    >
                                      {isDeleting ? (
                                        <Loader2 className="h-3 w-3 animate-spin" />
                                      ) : (
                                        <Trash2 className="h-3 w-3" />
                                      )}
                                    </button>
                                  </div>
                                </div>

                                {/* Quote / Area Label */}
                                <div className="mt-1 line-clamp-3 text-[11.5px] leading-relaxed text-[var(--text-primary)]">
                                  {ann.text?.trim()
                                    ? ann.text
                                    : isAreaClip
                                      ? tr("图像框选区域", "Selected figure region")
                                      : tr("（无文本摘录）", "(No extracted text)")}
                                </div>

                                {/* Optional Comment Preview */}
                                {ann.comment && ann.comment.trim() && (
                                  <div className="mt-1.5 line-clamp-2 rounded-md bg-[var(--bg-surface)] px-2 py-1 text-[11px] leading-snug text-[var(--text-secondary)]">
                                    {ann.comment}
                                  </div>
                                )}
                              </motion.div>
                            );
                          })}
                        </AnimatePresence>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        ) : (
          /* ================================================================
           * LIBRARY MODE (Collections + Paper List; Double-Click to Enter)
           * ================================================================ */
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
            {/* Compact Status Bar */}
            <div className="shrink-0 space-y-2 border-b border-[var(--border-subtle)] p-3">
              <div className="flex items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-1.5">
                  <BookMarked className="h-4 w-4 shrink-0 text-[var(--accent)]" />
                  <span className="truncate text-xs font-semibold text-[var(--text-primary)]">
                    {tr("Zotero 文库", "Zotero Library")}
                  </span>
                  {status && (
                    <span className="shrink-0 text-[11px] tabular-nums text-[var(--text-muted)]">
                      (<AnimatedNumber value={status.totalItems} />)
                    </span>
                  )}
                </div>
                <button
                  type="button"
                  data-ripple="true"
                  onClick={onRefresh}
                  title={tr("刷新文库", "Refresh library")}
                  className="orion-btn-ghost rounded-md p-1"
                >
                  <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
                </button>
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                <span
                  className={`inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[10px] font-medium ${statusInfo.pillClass}`}
                >
                  <span className={`h-1.5 w-1.5 rounded-full ${statusInfo.dotClass}`} />
                  {statusInfo.label}
                </span>
                {status?.localApiOnline && (
                  <span
                    title={tr("Zotero 本地 API 在线", "Zotero local API online")}
                    className="inline-flex items-center gap-1 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[10px] text-[var(--text-muted)]"
                  >
                    <Wifi className="h-2.5 w-2.5 text-emerald-400" />
                    23119
                  </span>
                )}
              </div>

              {/* Pending Writes Banner */}
              {status && status.pendingWritesCount > 0 && (
                <div className="flex items-center justify-between gap-1.5 rounded-lg border border-amber-500/35 bg-amber-500/10 px-2.5 py-1.5 text-[11px] font-medium text-[var(--amber,#f59e0b)]">
                  <span className="inline-flex items-center gap-1">
                    <Clock className="h-3 w-3" />
                    {tr("待写回", "Pending")} <AnimatedNumber value={status.pendingWritesCount} />
                  </span>
                  <button
                    type="button"
                    data-ripple="true"
                    disabled={flushing}
                    onClick={onFlushPending}
                    className="inline-flex items-center gap-1 rounded-md bg-amber-500 px-2 py-0.5 text-[10px] font-semibold text-slate-950 transition-transform hover:bg-amber-400 active:scale-[0.965] disabled:opacity-50"
                  >
                    {flushing ? (
                      <Loader2 className="h-2.5 w-2.5 animate-spin" />
                    ) : (
                      <UploadCloud className="h-2.5 w-2.5" />
                    )}
                    {tr("立即写回", "Sync Now")}
                  </button>
                </div>
              )}

              {flushFeedback && (
                <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1.5 text-[10.5px] leading-snug text-[var(--text-secondary)]">
                  {flushFeedback}
                </div>
              )}
            </div>

            {/* Search + PDF-only filter */}
            <div className="shrink-0 space-y-2 border-b border-[var(--border-subtle)] p-2.5">
              <div className="relative">
                <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => onSearchQueryChange(e.target.value)}
                  placeholder={tr("搜索标题、作者、期刊、DOI...", "Search title, author, venue, DOI...")}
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
                  {tr("仅含 PDF", "PDF only")}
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
                    {tr("重置", "Reset")}
                  </button>
                )}
              </div>
            </div>

            {/* Collections Tree + Tags Accordion */}
            <div className="max-h-44 shrink-0 overflow-y-auto border-b border-[var(--border-subtle)] px-2 py-1.5">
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
                  {tr("分类", "Collections")} (<AnimatedNumber value={collections.length} />)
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
                    <span className="truncate">{tr("全部文献", "All Papers")}</span>
                    <span className="ml-auto text-[10px] tabular-nums text-[var(--text-muted)]">
                      <AnimatedNumber value={status?.totalItems ?? items.length} />
                    </span>
                  </button>
                  {renderCollectionNodes(collectionTree)}
                </div>
              )}

              {topTags.length > 0 && (
                <div className="mt-1.5 border-t border-[var(--border-subtle)] pt-1.5">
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
                      {tr("标签 ({n})", "Tags ({n})", { n: topTags.length })}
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

            {/* Scrollable Paper List (Double-Click to Enter Highlights Outline) */}
            <div
              ref={libraryListRef}
              onScroll={(e) => {
                savedLibraryScrollTopRef.current = e.currentTarget.scrollTop;
              }}
              className="flex-1 space-y-1 overflow-y-auto p-2"
            >
              {loading && items.length === 0 ? (
                <div className="flex h-36 items-center justify-center gap-2 text-xs text-[var(--text-muted)]">
                  <Loader2 className="h-4 w-4 animate-spin text-[var(--accent)]" />
                  {tr("读取中...", "Loading...")}
                </div>
              ) : !status?.dbExists && items.length === 0 ? (
                <div className="rounded-xl border border-dashed border-[var(--border-subtle)] p-4 text-center text-xs text-[var(--text-muted)]">
                  <AlertTriangle className="mx-auto mb-2 h-5 w-5 text-amber-400" />
                  {tr(
                    "未找到 Zotero 数据库，请在设置中指定目录",
                    "Zotero database not found. Set the directory in Settings.",
                  )}
                </div>
              ) : items.length === 0 ? (
                <div className="py-10 text-center text-xs text-[var(--text-muted)]">
                  {tr("无匹配文献", "No matching papers")}
                </div>
              ) : (
                items.map((item) => {
                  const active = selectedItemKey === item.key;
                  const authorLine =
                    item.authors.length > 0
                      ? `${item.authors[0]}${item.authors.length > 1 ? " et al." : ""}`
                      : tr("未知作者", "Unknown Author");
                  return (
                    <div
                      key={item.key}
                      role="button"
                      tabIndex={0}
                      title={tr(
                        "单击预览 · 双击进入高亮大纲",
                        "Click to open · Double-click for Highlights Outline",
                      )}
                      onClick={() => onSelectItem(item)}
                      onDoubleClick={() => onEnterItem(item)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          if (e.shiftKey) onEnterItem(item);
                          else onSelectItem(item);
                        }
                      }}
                      className={`group relative block w-full cursor-pointer rounded-xl border p-2.5 text-left transition-all ${
                        active
                          ? "border-[var(--accent)] bg-[var(--accent-soft)]/70"
                          : "border-transparent bg-transparent hover:border-[var(--border-subtle)] hover:bg-[var(--bg-hover)]"
                      }`}
                    >
                      <div className="flex items-start gap-1.5">
                        <div className="line-clamp-2 flex-1 text-xs font-semibold leading-snug text-[var(--text-primary)]">
                          {item.title || tr("（无标题文献）", "(Untitled Paper)")}
                        </div>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            onEnterItem(item);
                          }}
                          title={tr("进入高亮大纲", "Open Highlights Outline")}
                          className={`mt-0.5 shrink-0 rounded-md p-0.5 text-[var(--text-muted)] transition-all hover:bg-[var(--accent-soft)] hover:text-[var(--accent)] ${
                            active ? "opacity-85" : "opacity-0 group-hover:opacity-85"
                          }`}
                        >
                          <ChevronRight className="h-3.5 w-3.5" />
                        </button>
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
                            {tr("无 PDF", "No PDF")}
                          </span>
                        )}
                        {item.annotationCount > 0 && (
                          <span className="inline-flex items-center gap-0.5 tabular-nums text-[var(--text-muted)]">
                            <Highlighter className="h-2.5 w-2.5 text-amber-400" />
                            {item.annotationCount}
                          </span>
                        )}
                        {item.noteCount > 0 && (
                          <span className="inline-flex items-center gap-0.5 tabular-nums text-[var(--text-muted)]">
                            <StickyNote className="h-2.5 w-2.5 text-emerald-400" />
                            {item.noteCount}
                          </span>
                        )}
                        {item.pendingWritesCount > 0 && (
                          <span className="ml-auto rounded bg-amber-500/15 px-1.5 py-0.5 font-medium text-[var(--amber,#f59e0b)]">
                            {tr("待写 {n}", "Pending {n}", { n: item.pendingWritesCount })}
                          </span>
                        )}
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </div>
        )}
      </DocumentStage>
    </aside>
  );
}
