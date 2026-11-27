import { useCallback, useEffect, useRef, useState } from "react";
import { PanelLeftClose, PanelLeftOpen, PanelRightClose, PanelRightOpen } from "lucide-react";
import type {
  ZoteroCollection,
  ZoteroItemDetail,
  ZoteroItemSummary,
  ZoteroPendingWrite,
  ZoteroStatus,
} from "../types/orion";
import {
  zoteroFlushPendingWrites,
  zoteroGetItemDetail,
  zoteroGetStatus,
  zoteroListCollections,
  zoteroListItems,
  zoteroListPendingWrites,
} from "../lib/tauri";
import type { PageProps } from "../components/scholars/useOrionTheme";
import { ZoteroLibraryPane } from "../components/zotero/ZoteroLibraryPane";
import { PdfReaderPane, type PdfQuotePayload } from "../components/zotero/PdfReaderPane";
import { CodexChatPane } from "../components/zotero/CodexChatPane";

export function ZoteroReaderPage({ navContext }: PageProps) {
  // Panes visibility & resizable Codex pane width
  const [leftOpen, setLeftOpen] = useState(true);
  const [rightOpen, setRightOpen] = useState(true);
  const [rightWidth, setRightWidth] = useState(410);
  const draggingRef = useRef(false);

  // Zotero Library state
  const [status, setStatus] = useState<ZoteroStatus | null>(null);
  const [collections, setCollections] = useState<ZoteroCollection[]>([]);
  const [items, setItems] = useState<ZoteroItemSummary[]>([]);
  const [loadingLib, setLoadingLib] = useState(true);
  const [flushing, setFlushing] = useState(false);
  const [flushFeedback, setFlushFeedback] = useState<string | null>(null);

  // Filters
  const [selectedCollectionKey, setSelectedCollectionKey] = useState<string | null>(null);
  const [selectedTag, setSelectedTag] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [pdfOnly, setPdfOnly] = useState(false);

  // Selected item detail
  const [selectedItemKey, setSelectedItemKey] = useState<string | null>(
    navContext?.zoteroItemKey ?? null,
  );
  const [itemDetail, setItemDetail] = useState<ZoteroItemDetail | null>(null);
  const [pendingWrites, setPendingWrites] = useState<ZoteroPendingWrite[]>([]);
  const [loadingDetail, setLoadingDetail] = useState(false);

  // Cross-pane PDF -> Codex quote
  const [pendingQuote, setPendingQuote] = useState<PdfQuotePayload | null>(null);

  const loadStatusAndCollections = useCallback(async () => {
    try {
      const [st, cols] = await Promise.all([
        zoteroGetStatus(),
        zoteroListCollections(),
      ]);
      setStatus(st);
      setCollections(cols);
    } catch {
      // Handled gracefully by status empty state
    }
  }, []);

  const loadItems = useCallback(async () => {
    setLoadingLib(true);
    try {
      const list = await zoteroListItems({
        collectionKey: selectedCollectionKey,
        tag: selectedTag,
        search: searchQuery.trim() || null,
        pdfOnly,
      });
      setItems(list);
      // Auto-select first PDF item on initial load if none selected
      setSelectedItemKey((curr) => {
        if (curr) return curr;
        if (navContext?.zoteroItemKey) return navContext.zoteroItemKey;
        const firstWithPdf = list.find((i) => i.primaryPdfKey);
        return firstWithPdf?.key ?? list[0]?.key ?? null;
      });
    } catch {
      setItems([]);
    } finally {
      setLoadingLib(false);
    }
  }, [selectedCollectionKey, selectedTag, searchQuery, pdfOnly, navContext?.zoteroItemKey]);

  const loadSelectedDetail = useCallback(async (key: string | null) => {
    if (!key) {
      setItemDetail(null);
      setPendingWrites([]);
      return;
    }
    setLoadingDetail(true);
    try {
      const [det, pending] = await Promise.all([
        zoteroGetItemDetail(key),
        zoteroListPendingWrites(key),
      ]);
      setItemDetail(det);
      setPendingWrites(pending.filter((p) => p.status === "pending"));
    } catch {
      setItemDetail(null);
      setPendingWrites([]);
    } finally {
      setLoadingDetail(false);
    }
  }, []);

  useEffect(() => {
    void loadStatusAndCollections();
  }, [loadStatusAndCollections]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void loadItems();
    }, 150);
    return () => window.clearTimeout(timer);
  }, [loadItems]);

  useEffect(() => {
    if (navContext?.zoteroItemKey) {
      setSelectedItemKey(navContext.zoteroItemKey);
    }
  }, [navContext?.zoteroItemKey]);

  useEffect(() => {
    void loadSelectedDetail(selectedItemKey);
  }, [selectedItemKey, loadSelectedDetail]);

  const handleRefreshAll = useCallback(async () => {
    await Promise.all([loadStatusAndCollections(), loadItems()]);
    if (selectedItemKey) {
      await loadSelectedDetail(selectedItemKey);
    }
    window.dispatchEvent(new Event("orion:zotero-updated"));
  }, [loadStatusAndCollections, loadItems, loadSelectedDetail, selectedItemKey]);

  const handleFlushPending = useCallback(async () => {
    setFlushing(true);
    setFlushFeedback(null);
    try {
      const res = await zoteroFlushPendingWrites();
      if (res.writeModeUsed === "blocked") {
        const blockedMap: Record<string, string> = {
          zotero_running:
            "检测到 Zotero 正在运行且未启用 Web API，请关闭 Zotero 后点击「立即写回 Zotero」。",
          sqlite_locked: "本地 Zotero 数据库正被锁定，请稍后重试。",
          db_missing: "未找到本地 Zotero 数据库文件，请在「设置」中检查目录路径。",
        };
        const msg =
          res.errors?.[0] ||
          (res.blockedReason ? blockedMap[res.blockedReason] : null) ||
          "Zotero 正在运行且未配置 Web API，请关闭 Zotero 后重试安全直写。";
        setFlushFeedback(msg);
      } else {
        setFlushFeedback(
          `写回完成：成功 ${res.flushed} 条${res.failed > 0 ? `，失败 ${res.failed} 条` : ""}${
            res.backupPath ? "（已自动备份 zotero.sqlite）" : ""
          }`,
        );
      }
      await handleRefreshAll();
    } catch (err) {
      setFlushFeedback(`写回失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setFlushing(false);
    }
  }, [handleRefreshAll]);

  // Drag resize handler for right Codex sidebar
  useEffect(() => {
    function onMouseMove(e: MouseEvent) {
      if (!draggingRef.current) return;
      const next = window.innerWidth - e.clientX;
      setRightWidth(Math.min(540, Math.max(340, next)));
    }
    function onMouseUp() {
      draggingRef.current = false;
      document.body.style.cursor = "";
    }
    window.addEventListener("mousemove", onMouseMove);
    window.addEventListener("mouseup", onMouseUp);
    return () => {
      window.removeEventListener("mousemove", onMouseMove);
      window.removeEventListener("mouseup", onMouseUp);
    };
  }, []);

  return (
    <div className="relative flex h-full w-full flex-col overflow-hidden bg-[var(--bg-canvas)] text-[var(--text-primary)]">
      {/* Compact Workspace Sub-Header for Pane Toggles + Paper Title */}
      <div className="flex h-10 shrink-0 items-center justify-between gap-3 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3">
        <div className="flex min-w-0 items-center gap-2">
          <button
            type="button"
            onClick={() => setLeftOpen((v) => !v)}
            title={leftOpen ? "折叠文库栏" : "展开文库栏"}
            className="rounded-md p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            {leftOpen ? (
              <PanelLeftClose className="h-4 w-4" />
            ) : (
              <PanelLeftOpen className="h-4 w-4" />
            )}
          </button>
          <span className="truncate text-xs font-semibold text-[var(--text-primary)]">
            {itemDetail?.summary.title || "Zotero 文献伴读工作台"}
          </span>
          {itemDetail?.summary.year && (
            <span className="shrink-0 rounded bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[10px] tabular-nums text-[var(--text-muted)]">
              {itemDetail.summary.year}
            </span>
          )}
        </div>

        <button
          type="button"
          onClick={() => setRightOpen((v) => !v)}
          title={rightOpen ? "折叠 Codex 伴读侧栏" : "展开 Codex 伴读侧栏"}
          className="inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-1 text-xs text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
        >
          {rightOpen ? (
            <>
              <PanelRightClose className="h-4 w-4" />
              <span className="hidden sm:inline">隐藏 Codex</span>
            </>
          ) : (
            <>
              <PanelRightOpen className="h-4 w-4 text-[var(--accent)]" />
              <span className="hidden sm:inline">展开 Codex</span>
            </>
          )}
        </button>
      </div>

      {/* 3-Pane Split Workspace */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        {leftOpen && (
          <ZoteroLibraryPane
            status={status}
            collections={collections}
            items={items}
            loading={loadingLib}
            flushing={flushing}
            flushFeedback={flushFeedback}
            selectedCollectionKey={selectedCollectionKey}
            onSelectCollectionKey={setSelectedCollectionKey}
            selectedTag={selectedTag}
            onSelectTag={setSelectedTag}
            searchQuery={searchQuery}
            onSearchQueryChange={setSearchQuery}
            pdfOnly={pdfOnly}
            onPdfOnlyChange={setPdfOnly}
            selectedItemKey={selectedItemKey}
            onSelectItem={(item) => setSelectedItemKey(item.key)}
            onRefresh={() => void handleRefreshAll()}
            onFlushPending={() => void handleFlushPending()}
          />
        )}

        <PdfReaderPane
          detail={itemDetail}
          pendingWrites={pendingWrites}
          loadingDetail={loadingDetail}
          onAskCodex={(quote) => {
            setPendingQuote(quote);
            if (!rightOpen) setRightOpen(true);
          }}
          onZoteroMutated={handleRefreshAll}
        />

        {/* Drag Resizer Handle */}
        {rightOpen && (
          <div
            onMouseDown={() => {
              draggingRef.current = true;
              document.body.style.cursor = "col-resize";
            }}
            title="拖拽调整 Codex 侧边栏宽度"
            className="w-1 shrink-0 cursor-col-resize bg-transparent transition-colors hover:bg-[var(--accent)]/60"
          />
        )}

        {rightOpen && (
          <CodexChatPane
            detail={itemDetail}
            pendingQuote={pendingQuote}
            onClearQuote={() => setPendingQuote(null)}
            onZoteroMutated={handleRefreshAll}
            widthPx={rightWidth}
          />
        )}
      </div>
    </div>
  );
}

export default ZoteroReaderPage;
