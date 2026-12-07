import { useCallback, useEffect, useRef, useState } from "react";
import {
  ArrowLeft,
  PanelLeftClose,
  PanelLeftOpen,
  PanelRightClose,
  PanelRightOpen,
} from "lucide-react";
import type {
  ZoteroAnnotation,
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
import { CollapsiblePane } from "../components/Motion";
import { useI18n } from "../components/I18nContext";
import { ZoteroLibraryPane } from "../components/zotero/ZoteroLibraryPane";
import { PdfReaderPane, type PdfQuotePayload } from "../components/zotero/PdfReaderPane";
import { CodexChatPane } from "../components/zotero/CodexChatPane";

export function ZoteroReaderPage({ navContext }: PageProps) {
  const { tr } = useI18n();
  // Panes visibility & resizable right pane width
  const [leftOpen, setLeftOpen] = useState(true);
  const [rightOpen, setRightOpen] = useState(true);
  const [rightWidth, setRightWidth] = useState(410);
  const draggingRef = useRef(false);

  // Left sidebar mode: library list vs double-clicked highlights outline
  const [sidebarMode, setSidebarMode] = useState<"library" | "outline">("library");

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
  const itemDetailRef = useRef<ZoteroItemDetail | null>(null);
  itemDetailRef.current = itemDetail;

  // Live synced reader <-> outline state
  const [liveAnnotations, setLiveAnnotations] = useState<ZoteroAnnotation[]>([]);
  const [currentPdfPage, setCurrentPdfPage] = useState(1);
  const [activeAnnKey, setActiveAnnKey] = useState<string | null>(null);
  const [deletingAnnKey, setDeletingAnnKey] = useState<string | null>(null);
  const [jumpAnnReq, setJumpAnnReq] = useState<{ key: string; nonce: number } | null>(null);
  const [editAnnReq, setEditAnnReq] = useState<{ key: string; nonce: number } | null>(null);
  const [deleteAnnReq, setDeleteAnnReq] = useState<{ key: string; nonce: number } | null>(null);

  // Cross-pane PDF -> AI quote (text or cropped image region)
  const [pendingQuote, setPendingQuote] = useState<PdfQuotePayload | null>(null);

  const loadStatusAndCollections = useCallback(async () => {
    try {
      const [st, cols] = await Promise.all([zoteroGetStatus(), zoteroListCollections()]);
      setStatus(st);
      setCollections(cols);
    } catch {
      // Handled gracefully by status empty state
    }
  }, []);

  const loadItems = useCallback(
    async (silent = false) => {
      if (!silent) setLoadingLib(true);
      try {
        const list = await zoteroListItems({
          collectionKey: selectedCollectionKey,
          tag: selectedTag,
          search: searchQuery.trim() || null,
          pdfOnly,
        });
        setItems(list);
        setSelectedItemKey((curr) => {
          if (curr) return curr;
          if (navContext?.zoteroItemKey) return navContext.zoteroItemKey;
          const firstWithPdf = list.find((i) => i.primaryPdfKey);
          return firstWithPdf?.key ?? list[0]?.key ?? null;
        });
      } catch {
        setItems([]);
      } finally {
        if (!silent) setLoadingLib(false);
      }
    },
    [selectedCollectionKey, selectedTag, searchQuery, pdfOnly, navContext?.zoteroItemKey],
  );

  // Zero-jump detail loader: ONLY sets loadingDetail=true when switching to a DIFFERENT paper
  const loadSelectedDetail = useCallback(
    async (key: string | null, options?: { silent?: boolean }) => {
      if (!key) {
        setItemDetail(null);
        setLiveAnnotations([]);
        setPendingWrites([]);
        setLoadingDetail(false);
        return;
      }
      const isSamePaper = itemDetailRef.current?.summary.key === key;
      const shouldShowLoading = !options?.silent && !isSamePaper;
      if (shouldShowLoading) {
        setLoadingDetail(true);
      }
      try {
        const [det, pending] = await Promise.all([
          zoteroGetItemDetail(key),
          zoteroListPendingWrites(key),
        ]);
        setItemDetail(det);
        setLiveAnnotations(det.annotations);
        setPendingWrites(pending.filter((p) => p.status === "pending"));
      } catch {
        if (!isSamePaper) {
          setItemDetail(null);
          setLiveAnnotations([]);
          setPendingWrites([]);
        }
      } finally {
        if (shouldShowLoading) {
          setLoadingDetail(false);
        }
      }
    },
    [],
  );

  useEffect(() => {
    void loadStatusAndCollections();
  }, [loadStatusAndCollections]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void loadItems(false);
    }, 150);
    return () => window.clearTimeout(timer);
  }, [loadItems]);

  useEffect(() => {
    if (navContext?.zoteroItemKey) {
      setSelectedItemKey(navContext.zoteroItemKey);
    }
  }, [navContext?.zoteroItemKey]);

  useEffect(() => {
    void loadSelectedDetail(selectedItemKey, { silent: false });
  }, [selectedItemKey, loadSelectedDetail]);

  // Silent mutation refresh: updates counts & detail WITHOUT unmounting PDF or jumping scroll
  const handleZoteroMutated = useCallback(async () => {
    await Promise.all([loadStatusAndCollections(), loadItems(true)]);
    if (selectedItemKey) {
      await loadSelectedDetail(selectedItemKey, { silent: true });
    }
    window.dispatchEvent(new Event("orion:zotero-updated"));
  }, [loadStatusAndCollections, loadItems, loadSelectedDetail, selectedItemKey]);

  const handleManualRefresh = useCallback(async () => {
    await Promise.all([loadStatusAndCollections(), loadItems(false)]);
    if (selectedItemKey) {
      await loadSelectedDetail(selectedItemKey, { silent: true });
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
          zotero_running: tr(
            "Zotero 正在运行且未启用 Web API，请关闭 Zotero 后重试写回。",
            "Zotero is running without Web API enabled. Close Zotero and retry syncing.",
          ),
          sqlite_locked: tr(
            "本地 Zotero 数据库正被锁定，请稍后重试。",
            "Local Zotero database is locked. Please try again shortly.",
          ),
          db_missing: tr(
            "未找到本地 Zotero 数据库，请在设置中检查路径。",
            "Local Zotero database not found. Check the path in Settings.",
          ),
        };
        const msg =
          res.errors?.[0] ||
          (res.blockedReason ? blockedMap[res.blockedReason] : null) ||
          tr(
            "Zotero 正在运行，请关闭后重试写回。",
            "Zotero is running. Close Zotero and retry syncing.",
          );
        setFlushFeedback(msg);
      } else {
        setFlushFeedback(
          res.failed > 0
            ? tr(
                "写回完成：成功 {flushed} 条，失败 {failed} 条",
                "Sync complete: {flushed} synced, {failed} failed",
                { flushed: res.flushed, failed: res.failed },
              )
            : tr("写回完成：成功 {flushed} 条", "Sync complete: {flushed} synced", {
                flushed: res.flushed,
              }),
        );
      }
      await handleZoteroMutated();
    } catch (err) {
      setFlushFeedback(
        tr("写回失败：{err}", "Sync failed: {err}", {
          err: err instanceof Error ? err.message : String(err),
        }),
      );
    } finally {
      setFlushing(false);
    }
  }, [handleZoteroMutated, tr]);

  const handleEnterItem = useCallback((item: ZoteroItemSummary) => {
    setSelectedItemKey(item.key);
    setSidebarMode("outline");
    setLeftOpen(true);
  }, []);

  // Drag resize handler for right chat sidebar
  useEffect(() => {
    function onMouseMove(e: MouseEvent) {
      if (!draggingRef.current) return;
      const next = Math.round(window.innerWidth - e.clientX);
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
      {/* Compact Workspace Header */}
      <div className="flex h-10 shrink-0 items-center justify-between gap-3 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3">
        <div className="flex min-w-0 items-center gap-2">
          <button
            type="button"
            data-ripple="true"
            onClick={() => setLeftOpen((v) => !v)}
            title={leftOpen ? tr("折叠左侧栏", "Collapse sidebar") : tr("展开左侧栏", "Expand sidebar")}
            className="orion-btn-ghost rounded-md p-1"
          >
            {leftOpen ? (
              <PanelLeftClose className="h-4 w-4" />
            ) : (
              <PanelLeftOpen className="h-4 w-4" />
            )}
          </button>

          {sidebarMode === "outline" && !leftOpen && (
            <button
              type="button"
              data-ripple="true"
              onClick={() => {
                setSidebarMode("library");
                setLeftOpen(true);
              }}
              className="orion-btn-ghost inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-0.5 text-xs text-[var(--accent)]"
            >
              <ArrowLeft className="h-3.5 w-3.5" />
              {tr("文献列表", "Library")}
            </button>
          )}

          <span className="truncate text-xs font-semibold text-[var(--text-primary)]">
            {itemDetail?.summary.title || tr("Zotero 伴读", "Zotero Reader")}
          </span>
          {itemDetail?.summary.year && (
            <span className="shrink-0 rounded bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[10px] tabular-nums text-[var(--text-muted)]">
              {itemDetail.summary.year}
            </span>
          )}
        </div>

        <button
          type="button"
          data-ripple="true"
          onClick={() => setRightOpen((v) => !v)}
          title={rightOpen ? tr("隐藏 AI 伴读", "Hide AI companion") : tr("展开 AI 伴读", "Show AI companion")}
          className="orion-btn-ghost shrink-0 px-2 py-1 text-xs"
        >
          {rightOpen ? (
            <>
              <PanelRightClose className="h-4 w-4" />
              <span className="hidden sm:inline">{tr("隐藏伴读", "Hide AI")}</span>
            </>
          ) : (
            <>
              <PanelRightOpen className="h-4 w-4 text-[var(--accent)]" />
              <span className="hidden sm:inline">{tr("展开伴读", "Show AI")}</span>
            </>
          )}
        </button>
      </div>

      {/* 3-Pane Split Workspace */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        <CollapsiblePane open={leftOpen} side="left" width={288} className="h-full">
          <ZoteroLibraryPane
            mode={sidebarMode}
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
            onEnterItem={handleEnterItem}
            onExitOutline={() => setSidebarMode("library")}
            activeDetail={itemDetail}
            annotations={liveAnnotations}
            currentPage={currentPdfPage}
            activeAnnotationKey={activeAnnKey}
            deletingAnnotationKey={deletingAnnKey}
            onJumpToAnnotation={(ann) => {
              setActiveAnnKey(ann.key);
              setJumpAnnReq({ key: ann.key, nonce: Date.now() });
            }}
            onAskAnnotation={(ann) => {
              if (!ann.text) return;
              setPendingQuote({
                kind: "text",
                text: ann.text,
                page: (ann.position?.pageIndex ?? 0) + 1,
              });
              if (!rightOpen) setRightOpen(true);
            }}
            onEditAnnotation={(ann) => {
              setActiveAnnKey(ann.key);
              setEditAnnReq({ key: ann.key, nonce: Date.now() });
            }}
            onDeleteAnnotation={(ann) => {
              setDeleteAnnReq({ key: ann.key, nonce: Date.now() });
            }}
            onRefresh={() => void handleManualRefresh()}
            onFlushPending={() => void handleFlushPending()}
          />
        </CollapsiblePane>

        <PdfReaderPane
          detail={itemDetail}
          pendingWrites={pendingWrites}
          loadingDetail={loadingDetail}
          onAskCodex={(quote) => {
            setPendingQuote(quote);
            if (!rightOpen) setRightOpen(true);
          }}
          onZoteroMutated={handleZoteroMutated}
          onAnnotationsChange={setLiveAnnotations}
          onCurrentPageChange={setCurrentPdfPage}
          onDeletingAnnotationChange={setDeletingAnnKey}
          jumpToAnnotationRequest={jumpAnnReq}
          editAnnotationRequest={editAnnReq}
          deleteAnnotationRequest={deleteAnnReq}
        />

        {/* Drag Resizer Handle */}
        {rightOpen && (
          <div
            onMouseDown={() => {
              draggingRef.current = true;
              document.body.style.cursor = "col-resize";
            }}
            title={tr("拖拽调整侧栏宽度", "Drag to resize panel")}
            className="w-1 shrink-0 cursor-col-resize bg-transparent transition-colors hover:bg-[var(--accent)]/60"
          />
        )}

        <CollapsiblePane open={rightOpen} side="right" width={rightWidth} className="h-full">
          <CodexChatPane
            detail={itemDetail}
            pendingQuote={pendingQuote}
            onClearQuote={() => setPendingQuote(null)}
            onZoteroMutated={handleZoteroMutated}
            widthPx={rightWidth}
          />
        </CollapsiblePane>
      </div>
    </div>
  );
}

export default ZoteroReaderPage;
