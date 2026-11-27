import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { motion } from "motion/react";
import {
  GlobalWorkerOptions,
  TextLayer,
  getDocument,
  type PDFDocumentProxy,
  type PDFPageProxy,
  type PageViewport,
} from "pdfjs-dist";
import pdfWorkerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import {
  AlertCircle,
  BookOpen,
  Check,
  ChevronLeft,
  ChevronRight,
  Clock,
  Copy,
  ExternalLink,
  FileText,
  Highlighter,
  Languages,
  Lightbulb,
  Loader2,
  Maximize2,
  MessageSquarePlus,
  Plus,
  RefreshCw,
  Search,
  Sparkles,
  StickyNote,
  Trash2,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import type {
  ZoteroAnnotation,
  ZoteroItemDetail,
  ZoteroNote,
  ZoteroPendingWrite,
  ZoteroSyncStatus,
} from "../../types/orion";
import {
  base64ToUint8Array,
  ideaCreate,
  isTauriRuntime,
  openExternalUrl,
  scholarTranslateAbstract,
  zoteroCreateAnnotation,
  zoteroCreateNote,
  zoteroDeletePendingWrite,
  zoteroReadPdfBase64,
  zoteroUpdateAnnotation,
} from "../../lib/tauri";
import { renderMarkdownHtml, sanitizeHtml } from "../scholars/useOrionTheme";
import { AnimatedNumber, ORION_SPRING_PILL } from "../Motion";
import "./pdf-layer.css";

function getSyncBadge(status: ZoteroSyncStatus): { label: string; shortLabel: string; cls: string } {
  if (status === "pending") {
    return {
      label: "待回写队列",
      shortLabel: "待回写",
      cls: "bg-amber-500/15 text-[var(--amber,#f59e0b)]",
    };
  }
  if (status === "unsynced_local") {
    return {
      label: "已写入本地 Zotero",
      shortLabel: "已写入本地",
      cls: "bg-[var(--accent-soft)] text-[var(--accent)]",
    };
  }
  return {
    label: "已同步 Zotero",
    shortLabel: "已同步",
    cls: "bg-emerald-500/15 text-[var(--emerald,#10b981)]",
  };
}

GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

export interface PdfQuotePayload {
  text: string;
  page: number;
}

const ZOTERO_COLORS = [
  { hex: "#ffd400", name: "黄色" },
  { hex: "#ff6666", name: "红色" },
  { hex: "#5fb236", name: "绿色" },
  { hex: "#2ea8e5", name: "蓝色" },
  { hex: "#a28ae5", name: "紫色" },
] as const;

interface SelectionDraft {
  pageIndex: number;
  pageHeightPt: number;
  text: string;
  rects: [number, number, number, number][];
  anchorX: number; // viewport client X
  anchorY: number; // viewport client Y
}

interface PdfReaderPaneProps {
  detail: ZoteroItemDetail | null;
  pendingWrites: ZoteroPendingWrite[];
  loadingDetail: boolean;
  onAskCodex: (quote: PdfQuotePayload) => void;
  onZoteroMutated: () => Promise<void>;
}

function mergeLineRects(
  rects: [number, number, number, number][],
): [number, number, number, number][] {
  if (rects.length <= 1) return rects;
  const sorted = [...rects].sort((a, b) => b[3] - a[3] || a[0] - b[0]);
  const merged: [number, number, number, number][] = [];
  for (const r of sorted) {
    const last = merged[merged.length - 1];
    if (
      last &&
      Math.abs(last[1] - r[1]) < 3 &&
      Math.abs(last[3] - r[3]) < 3 &&
      r[0] <= last[2] + 6
    ) {
      last[0] = Math.min(last[0], r[0]);
      last[1] = Math.min(last[1], r[1]);
      last[2] = Math.max(last[2], r[2]);
      last[3] = Math.max(last[3], r[3]);
    } else {
      merged.push([...r]);
    }
  }
  return merged;
}

export function PdfReaderPane({
  detail,
  pendingWrites,
  loadingDetail,
  onAskCodex,
  onZoteroMutated,
}: PdfReaderPaneProps) {
  const [viewMode, setViewMode] = useState<"pdf" | "notes">("pdf");
  const [selectedAttachmentKey, setSelectedAttachmentKey] = useState<string | null>(null);

  // PDF Document state
  const [pdfDoc, setPdfDoc] = useState<PDFDocumentProxy | null>(null);
  const [numPages, setNumPages] = useState(0);
  const [currentPage, setCurrentPage] = useState(1);
  const [scale, setScale] = useState(1.15);
  const [pdfLoading, setPdfLoading] = useState(false);
  const [pdfError, setPdfError] = useState<string | null>(null);
  const [basePageWidth, setBasePageWidth] = useState<number>(612);
  const [basePageHeight, setBasePageHeight] = useState<number>(792);

  // Search within PDF
  const [searchOpen, setSearchOpen] = useState(false);
  const [pdfSearchQuery, setPdfSearchQuery] = useState("");
  const [searchingPdf, setSearchingPdf] = useState(false);
  const [matchedPages, setMatchedPages] = useState<number[]>([]);
  const [matchCursor, setMatchCursor] = useState(0);
  const pageTextCacheRef = useRef<Map<number, string>>(new Map());

  // Selection toolbar & Highlight popover state
  const [selectionDraft, setSelectionDraft] = useState<SelectionDraft | null>(null);
  const [highlightColor, setHighlightColor] = useState<string>(ZOTERO_COLORS[0].hex);
  const [highlightComment, setHighlightComment] = useState("");
  const [savingAnnotation, setSavingAnnotation] = useState(false);
  const [activeAnnotation, setActiveAnnotation] = useState<ZoteroAnnotation | null>(null);
  const [editingComment, setEditingComment] = useState("");
  const [updatingAnn, setUpdatingAnn] = useState(false);
  const [toastMsg, setToastMsg] = useState<string | null>(null);

  // New Note composer
  const [newNoteTitle, setNewNoteTitle] = useState("");
  const [newNoteBody, setNewNoteBody] = useState("");
  const [savingNote, setSavingNote] = useState(false);

  // Local optimistic annotations & notes layered with detail
  const [localAnnotations, setLocalAnnotations] = useState<ZoteroAnnotation[]>([]);
  const [localNotes, setLocalNotes] = useState<ZoteroNote[]>([]);

  // Lightweight in-memory abstract translation cache keyed by Zotero itemKey
  const [abstractZhCache, setAbstractZhCache] = useState<
    Record<string, { abstractZh: string; model: string; durationMs: number }>
  >({});
  const [translatingAbstractKey, setTranslatingAbstractKey] = useState<string | null>(null);
  const [abstractTranslateErr, setAbstractTranslateErr] = useState<{
    itemKey: string;
    message: string;
  } | null>(null);
  const [copiedAbstractZhKey, setCopiedAbstractZhKey] = useState<string | null>(null);

  const handleTranslateZoteroAbstract = useCallback(async () => {
    if (!detail) return;
    const itemKey = detail.summary.key;
    const rawAbstract = detail.summary.abstractNote?.trim() || "";
    if (!rawAbstract) return;
    if (!isTauriRuntime()) {
      setAbstractTranslateErr({
        itemKey,
        message: "请在桌面端运行以调用本地 Codex GPT 翻译摘要",
      });
      return;
    }

    setTranslatingAbstractKey(itemKey);
    setAbstractTranslateErr((curr) => (curr?.itemKey === itemKey ? null : curr));

    try {
      const res = await scholarTranslateAbstract({
        title: detail.summary.title,
        abstractText: rawAbstract,
      });
      setAbstractZhCache((prev) => ({
        ...prev,
        [itemKey]: {
          abstractZh: res.abstractZh,
          model: res.model,
          durationMs: res.durationMs,
        },
      }));
    } catch (err) {
      setAbstractTranslateErr({
        itemKey,
        message: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setTranslatingAbstractKey((curr) => (curr === itemKey ? null : curr));
    }
  }, [detail]);

  const handleCopyZoteroAbstractZh = useCallback(async (itemKey: string, text: string) => {
    if (!text.trim()) return;
    try {
      await navigator.clipboard.writeText(text);
      setCopiedAbstractZhKey(itemKey);
      window.setTimeout(() => {
        setCopiedAbstractZhKey((curr) => (curr === itemKey ? null : curr));
      }, 2000);
    } catch {
      // Ignore clipboard failure
    }
  }, []);

  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const pageElementsRef = useRef<Map<number, HTMLDivElement>>(new Map());
  const pageViewportsRef = useRef<Map<number, { viewport: PageViewport; heightPt: number }>>(
    new Map(),
  );

  const showToast = useCallback((msg: string) => {
    setToastMsg(msg);
    window.setTimeout(() => {
      setToastMsg((curr) => (curr === msg ? null : curr));
    }, 3600);
  }, []);

  const pdfAttachments = useMemo(() => {
    if (!detail) return [];
    return detail.attachments.filter(
      (a) =>
        a.contentType.toLowerCase().includes("pdf") ||
        a.filename.toLowerCase().endsWith(".pdf"),
    );
  }, [detail]);

  // Sync local state when item detail changes
  useEffect(() => {
    if (!detail) {
      setSelectedAttachmentKey(null);
      setLocalAnnotations([]);
      setLocalNotes([]);
      setActiveAnnotation(null);
      setSelectionDraft(null);
      return;
    }
    setLocalAnnotations(detail.annotations);
    setLocalNotes(detail.notes);
    setActiveAnnotation(null);
    setSelectionDraft(null);

    const primary =
      pdfAttachments.find((a) => a.key === detail.summary.primaryPdfKey) ||
      pdfAttachments.find((a) => a.existsOnDisk) ||
      pdfAttachments[0] ||
      null;
    setSelectedAttachmentKey(primary?.key ?? null);
    if (!primary) {
      setViewMode("notes");
    } else {
      setViewMode("pdf");
    }
  }, [detail, pdfAttachments]);

  // Load PDF binary from Rust base64 IPC
  useEffect(() => {
    let cancelled = false;
    let activeTask: ReturnType<typeof getDocument> | null = null;

    async function loadPdf() {
      pageTextCacheRef.current.clear();
      pageViewportsRef.current.clear();
      setMatchedPages([]);
      setMatchCursor(0);
      setCurrentPage(1);

      if (!selectedAttachmentKey) {
        setPdfDoc(null);
        setNumPages(0);
        setPdfError(null);
        return;
      }

      setPdfLoading(true);
      setPdfError(null);
      try {
        const b64 = await zoteroReadPdfBase64(selectedAttachmentKey);
        if (cancelled) return;
        const bytes = base64ToUint8Array(b64);
        const task = getDocument({ data: bytes });
        activeTask = task;
        const doc = await task.promise;
        if (cancelled) {
          void task.destroy();
          return;
        }
        const firstPage = await doc.getPage(1);
        const vp1 = firstPage.getViewport({ scale: 1 });
        setBasePageWidth(vp1.width);
        setBasePageHeight(vp1.height);
        setPdfDoc(doc);
        setNumPages(doc.numPages);

        // Auto fit width if container is available
        const containerWidth = scrollContainerRef.current?.clientWidth ?? 0;
        if (containerWidth > 200) {
          const fit = Math.min(1.65, Math.max(0.75, (containerWidth - 56) / vp1.width));
          setScale(Number(fit.toFixed(2)));
        }
      } catch (err) {
        if (!cancelled) {
          setPdfDoc(null);
          setNumPages(0);
          setPdfError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (!cancelled) setPdfLoading(false);
      }
    }

    void loadPdf();

    return () => {
      cancelled = true;
      if (activeTask) {
        void activeTask.destroy();
      }
    };
  }, [selectedAttachmentKey]);

  // Annotations filtered to currently opened PDF attachment
  const activeAttachmentAnnotations = useMemo(() => {
    if (!selectedAttachmentKey) return localAnnotations;
    const matched = localAnnotations.filter(
      (a) => a.parentAttachmentKey === selectedAttachmentKey || !a.parentAttachmentKey,
    );
    return matched;
  }, [localAnnotations, selectedAttachmentKey]);

  const annotationsByPage = useMemo(() => {
    const map = new Map<number, ZoteroAnnotation[]>();
    for (const ann of activeAttachmentAnnotations) {
      const idx = ann.position?.pageIndex ?? 0;
      const list = map.get(idx) ?? [];
      list.push(ann);
      map.set(idx, list);
    }
    return map;
  }, [activeAttachmentAnnotations]);

  // Track visible page index on scroll
  const handleScroll = useCallback(() => {
    const container = scrollContainerRef.current;
    if (!container || numPages === 0) return;
    const containerTop = container.getBoundingClientRect().top + 80;
    let closestPage = 1;
    let minDist = Number.POSITIVE_INFINITY;
    pageElementsRef.current.forEach((el, pageNum) => {
      const rect = el.getBoundingClientRect();
      const dist = Math.abs(rect.top - containerTop);
      if (dist < minDist) {
        minDist = dist;
        closestPage = pageNum;
      }
    });
    setCurrentPage(closestPage);
  }, [numPages]);

  const jumpToPage = useCallback(
    (pageNum: number) => {
      const clamped = Math.max(1, Math.min(numPages || 1, pageNum));
      setCurrentPage(clamped);
      setViewMode("pdf");
      window.setTimeout(() => {
        const el = pageElementsRef.current.get(clamped);
        el?.scrollIntoView({ behavior: "smooth", block: "start" });
      }, 30);
    },
    [numPages],
  );

  const handleFitWidth = useCallback(() => {
    const containerWidth = scrollContainerRef.current?.clientWidth ?? 0;
    if (containerWidth > 200 && basePageWidth > 0) {
      const fit = Math.min(2.2, Math.max(0.6, (containerWidth - 56) / basePageWidth));
      setScale(Number(fit.toFixed(2)));
    }
  }, [basePageWidth]);

  // In-PDF search across pages
  async function handleRunPdfSearch() {
    const q = pdfSearchQuery.trim().toLowerCase();
    if (!pdfDoc || !q) {
      setMatchedPages([]);
      return;
    }
    setSearchingPdf(true);
    try {
      const hits: number[] = [];
      for (let i = 1; i <= pdfDoc.numPages; i += 1) {
        let cached = pageTextCacheRef.current.get(i);
        if (cached === undefined) {
          const page = await pdfDoc.getPage(i);
          const tc = await page.getTextContent();
          cached = tc.items
            .map((it) => ("str" in it ? it.str : ""))
            .join(" ")
            .toLowerCase();
          pageTextCacheRef.current.set(i, cached);
        }
        if (cached.includes(q)) hits.push(i);
      }
      setMatchedPages(hits);
      setMatchCursor(0);
      if (hits.length > 0) {
        jumpToPage(hits[0]);
      } else {
        showToast(`PDF 中未找到「${pdfSearchQuery}」`);
      }
    } finally {
      setSearchingPdf(false);
    }
  }

  // Handle text selection inside PDF pages -> compute PDF bottom-left rects
  const handlePdfMouseUp = useCallback(() => {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
      return;
    }
    const text = sel.toString().replace(/\s+/g, " ").trim();
    if (text.length < 2) return;

    const range = sel.getRangeAt(0);
    const commonEl =
      range.commonAncestorContainer instanceof HTMLElement
        ? range.commonAncestorContainer
        : range.commonAncestorContainer.parentElement;
    const pageEl = commonEl?.closest<HTMLElement>(".orion-pdf-page");
    if (!pageEl) return;

    const pageIndex = Number(pageEl.dataset.pageIndex ?? "-1");
    if (pageIndex < 0) return;

    const vpInfo = pageViewportsRef.current.get(pageIndex);
    if (!vpInfo) return;

    const pageRect = pageEl.getBoundingClientRect();
    const clientRects = Array.from(range.getClientRects()).filter(
      (r) => r.width > 1.5 && r.height > 1.5,
    );
    if (clientRects.length === 0) return;

    const pdfRects: [number, number, number, number][] = [];
    for (const r of clientRects) {
      const relLeft = Math.max(0, r.left - pageRect.left);
      const relRight = Math.min(pageRect.width, r.right - pageRect.left);
      const relTop = Math.max(0, r.top - pageRect.top);
      const relBottom = Math.min(pageRect.height, r.bottom - pageRect.top);
      if (relRight <= relLeft || relBottom <= relTop) continue;

      const [px1, py1] = vpInfo.viewport.convertToPdfPoint(relLeft, relBottom);
      const [px2, py2] = vpInfo.viewport.convertToPdfPoint(relRight, relTop);
      pdfRects.push([
        Number(Math.min(px1, px2).toFixed(2)),
        Number(Math.min(py1, py2).toFixed(2)),
        Number(Math.max(px1, px2).toFixed(2)),
        Number(Math.max(py1, py2).toFixed(2)),
      ]);
    }

    if (pdfRects.length === 0) return;

    const bounding = range.getBoundingClientRect();
    setSelectionDraft({
      pageIndex,
      pageHeightPt: vpInfo.heightPt,
      text,
      rects: mergeLineRects(pdfRects),
      anchorX: Math.min(window.innerWidth - 220, Math.max(220, bounding.left + bounding.width / 2)),
      anchorY: Math.max(64, bounding.top - 12),
    });
    setHighlightComment("");
  }, []);

  async function handleCreateHighlight(colorHex: string) {
    if (!detail || !selectedAttachmentKey || !selectionDraft) return;
    setSavingAnnotation(true);
    try {
      const created = await zoteroCreateAnnotation({
        parentItemKey: detail.summary.key,
        parentAttachmentKey: selectedAttachmentKey,
        annotationType: "highlight",
        text: selectionDraft.text,
        comment: highlightComment.trim() || null,
        color: colorHex,
        pageLabel: String(selectionDraft.pageIndex + 1),
        pageHeightPt: selectionDraft.pageHeightPt,
        position: {
          pageIndex: selectionDraft.pageIndex,
          rects: selectionDraft.rects,
        },
      });
      setLocalAnnotations((prev) => [...prev, created]);
      setSelectionDraft(null);
      window.getSelection()?.removeAllRanges();
      showToast(
        created.syncStatus === "pending"
          ? "高亮批注已加入回写队列（关闭 Zotero 后一键同步）"
          : "高亮批注已直写 Zotero",
      );
      await onZoteroMutated();
    } catch (err) {
      showToast(`保存高亮失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setSavingAnnotation(false);
    }
  }

  async function handleSaveSelectionAsIdea() {
    if (!detail || !selectionDraft) return;
    try {
      await ideaCreate({
        title: `精读摘录 (P.${selectionDraft.pageIndex + 1}) · ${detail.summary.title.slice(0, 42)}`,
        content: `> ${selectionDraft.text}\n\n来源文献：${detail.summary.title} (${detail.summary.year || ""})\n页码：第 ${selectionDraft.pageIndex + 1} 页`,
        status: "inbox",
        researchLine: detail.summary.tags[0] || "文献精读",
        tags: ["Zotero 摘录", ...detail.summary.tags.slice(0, 2)],
        source: "Zotero PDF 阅读器",
        priority: "medium",
        linkedZoteroKey: detail.summary.key,
      });
      setSelectionDraft(null);
      window.getSelection()?.removeAllRanges();
      showToast("选中段落已转存至想法记录");
    } catch (err) {
      showToast(`转存 Idea 失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async function handleUpdateAnnotationComment() {
    if (!activeAnnotation) return;
    setUpdatingAnn(true);
    try {
      const updated = await zoteroUpdateAnnotation({
        key: activeAnnotation.key,
        pendingWriteId: activeAnnotation.pendingWriteId,
        comment: editingComment.trim() || null,
        color: activeAnnotation.color,
      });
      setLocalAnnotations((prev) =>
        prev.map((a) => (a.key === updated.key ? updated : a)),
      );
      setActiveAnnotation(updated);
      showToast("批注评论已更新");
      await onZoteroMutated();
    } catch (err) {
      showToast(`更新批注失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setUpdatingAnn(false);
    }
  }

  async function handleCancelPendingWrite(pendingId: string) {
    try {
      await zoteroDeletePendingWrite(pendingId);
      setLocalAnnotations((prev) => prev.filter((a) => a.pendingWriteId !== pendingId));
      setLocalNotes((prev) => prev.filter((n) => n.pendingWriteId !== pendingId));
      if (activeAnnotation?.pendingWriteId === pendingId) {
        setActiveAnnotation(null);
      }
      showToast("已撤销该条待回写记录");
      await onZoteroMutated();
    } catch (err) {
      showToast(`撤销失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async function handleCreateChildNote(e: React.FormEvent) {
    e.preventDefault();
    if (!detail || !newNoteBody.trim()) return;
    setSavingNote(true);
    try {
      const html = renderMarkdownHtml(newNoteBody.trim());
      const created = await zoteroCreateNote({
        parentItemKey: detail.summary.key,
        title: newNoteTitle.trim() || "Orion 伴读笔记",
        contentMarkdownOrHtml: html,
        isHtml: true,
        tags: ["Orion-Studio"],
      });
      setLocalNotes((prev) => [created, ...prev]);
      setNewNoteTitle("");
      setNewNoteBody("");
      showToast(
        created.syncStatus === "pending"
          ? "笔记已加入回写队列（关闭 Zotero 后一键同步）"
          : "笔记已直写 Zotero",
      );
      await onZoteroMutated();
    } catch (err) {
      showToast(`创建笔记失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setSavingNote(false);
    }
  }

  const registerPageContainer = useCallback(
    (pageNum: number, el: HTMLDivElement | null) => {
      if (el) pageElementsRef.current.set(pageNum, el);
      else pageElementsRef.current.delete(pageNum);
    },
    [],
  );

  const registerPageViewport = useCallback(
    (pageIdx: number, vp: PageViewport, heightPt: number) => {
      pageViewportsRef.current.set(pageIdx, { viewport: vp, heightPt });
    },
    [],
  );

  const handleSelectAnnotation = useCallback((ann: ZoteroAnnotation) => {
    setActiveAnnotation(ann);
    setEditingComment(ann.comment ?? "");
  }, []);

  if (loadingDetail) {
    return (
      <div className="flex flex-1 items-center justify-center gap-2 bg-[var(--bg-canvas)] text-xs text-[var(--text-muted)]">
        <Loader2 className="h-4 w-4 animate-spin text-[var(--accent)]" />
        加载文献详情与批注...
      </div>
    );
  }

  if (!detail) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center bg-[var(--bg-canvas)] px-8 text-center">
        <BookOpen className="mb-3 h-10 w-10 text-[var(--text-muted)]/40" />
        <h3 className="text-sm font-semibold text-[var(--text-primary)]">
          从左侧 Zotero 文库选择一篇论文开始精读
        </h3>
        <p className="mt-1.5 max-w-md text-xs leading-relaxed text-[var(--text-muted)]">
          支持离线高精度 PDF 渲染、划词高亮批注并安全回写 Zotero 7 数据库，同时在右侧与本地 Codex CLI 伴读对话。
        </p>
      </div>
    );
  }

  const totalMetaCount = localAnnotations.length + localNotes.length;

  return (
    <section className="relative flex min-w-0 flex-1 flex-col bg-[var(--bg-canvas)]">
      {/* Top Reader Toolbar */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2">
        {/* Left: Attachment selector + View toggle */}
        <div className="flex min-w-0 items-center gap-2">
          <div className="flex rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-0.5 text-xs">
            <button
              type="button"
              data-ripple="true"
              onClick={() => setViewMode("pdf")}
              className={`relative inline-flex items-center gap-1 rounded-md px-2.5 py-1 font-medium transition-colors ${
                viewMode === "pdf"
                  ? "text-[var(--text-primary)]"
                  : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              }`}
            >
              {viewMode === "pdf" && (
                <motion.span
                  layoutId="zotero-pdf-mode"
                  transition={ORION_SPRING_PILL}
                  className="pointer-events-none absolute inset-0 rounded-md bg-[var(--bg-elevated)] shadow-xs"
                />
              )}
              <FileText className="relative z-10 h-3.5 w-3.5" />
              <span className="relative z-10">PDF 原文</span>
            </button>
            <button
              type="button"
              data-ripple="true"
              onClick={() => setViewMode("notes")}
              className={`relative inline-flex items-center gap-1 rounded-md px-2.5 py-1 font-medium transition-colors ${
                viewMode === "notes"
                  ? "text-[var(--text-primary)]"
                  : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              }`}
            >
              {viewMode === "notes" && (
                <motion.span
                  layoutId="zotero-pdf-mode"
                  transition={ORION_SPRING_PILL}
                  className="pointer-events-none absolute inset-0 rounded-md bg-[var(--bg-elevated)] shadow-xs"
                />
              )}
              <Highlighter className="relative z-10 h-3.5 w-3.5" />
              <span className="relative z-10 inline-flex items-center gap-1">
                批注与笔记 (<AnimatedNumber value={totalMetaCount} />)
              </span>
            </button>
          </div>

          {pdfAttachments.length > 1 && (
            <select
              value={selectedAttachmentKey ?? ""}
              onChange={(e) => setSelectedAttachmentKey(e.target.value || null)}
              className="h-7 max-w-[160px] truncate rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2 text-xs text-[var(--text-primary)] outline-none"
            >
              {pdfAttachments.map((att) => (
                <option key={att.key} value={att.key}>
                  {att.filename}
                </option>
              ))}
            </select>
          )}
        </div>

        {/* Center/Right: Page nav + Zoom + Search */}
        {viewMode === "pdf" && numPages > 0 && (
          <div className="flex items-center gap-1.5 text-xs">
            {/* Page Nav */}
            <div className="flex items-center rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-1">
              <button
                type="button"
                disabled={currentPage <= 1}
                onClick={() => jumpToPage(currentPage - 1)}
                className="p-1 text-[var(--text-secondary)] hover:text-[var(--text-primary)] disabled:opacity-35"
              >
                <ChevronLeft className="h-3.5 w-3.5" />
              </button>
              <span className="px-1.5 text-[11px] tabular-nums text-[var(--text-primary)]">
                {currentPage} / {numPages}
              </span>
              <button
                type="button"
                disabled={currentPage >= numPages}
                onClick={() => jumpToPage(currentPage + 1)}
                className="p-1 text-[var(--text-secondary)] hover:text-[var(--text-primary)] disabled:opacity-35"
              >
                <ChevronRight className="h-3.5 w-3.5" />
              </button>
            </div>

            {/* Zoom Controls */}
            <div className="flex items-center rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-1">
              <button
                type="button"
                onClick={() => setScale((s) => Number(Math.max(0.55, s - 0.15).toFixed(2)))}
                title="缩小"
                className="p-1 text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              >
                <ZoomOut className="h-3.5 w-3.5" />
              </button>
              <span className="w-11 text-center text-[11px] tabular-nums text-[var(--text-primary)]">
                {Math.round(scale * 100)}%
              </span>
              <button
                type="button"
                onClick={() => setScale((s) => Number(Math.min(2.4, s + 0.15).toFixed(2)))}
                title="放大"
                className="p-1 text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              >
                <ZoomIn className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={handleFitWidth}
                title="适合宽度"
                className="border-l border-[var(--border-subtle)] px-1.5 py-1 text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              >
                <Maximize2 className="h-3 w-3" />
              </button>
            </div>

            {/* Search toggle */}
            <button
              type="button"
              onClick={() => setSearchOpen((v) => !v)}
              title="页内文本搜索"
              className={`rounded-lg border p-1.5 transition-colors ${
                searchOpen
                  ? "border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--accent)]"
                  : "border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              }`}
            >
              <Search className="h-3.5 w-3.5" />
            </button>
          </div>
        )}
      </div>

      {/* Collapsible PDF Search Bar */}
      {searchOpen && viewMode === "pdf" && (
        <div className="flex shrink-0 items-center gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 text-xs">
          <Search className="h-3.5 w-3.5 text-[var(--text-muted)]" />
          <input
            type="text"
            value={pdfSearchQuery}
            onChange={(e) => setPdfSearchQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") void handleRunPdfSearch();
            }}
            placeholder="在 PDF 全文中搜索关键词，回车定位页码..."
            className="h-7 flex-1 bg-transparent text-xs text-[var(--text-primary)] outline-none"
          />
          {matchedPages.length > 0 && (
            <div className="flex items-center gap-1 text-[11px] tabular-nums text-[var(--text-muted)]">
              <span>
                第 {matchCursor + 1}/{matchedPages.length} 页命中 (P.{matchedPages[matchCursor]})
              </span>
              <button
                type="button"
                onClick={() => {
                  const next = (matchCursor - 1 + matchedPages.length) % matchedPages.length;
                  setMatchCursor(next);
                  jumpToPage(matchedPages[next]);
                }}
                className="rounded p-0.5 hover:bg-[var(--bg-hover)]"
              >
                <ChevronLeft className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={() => {
                  const next = (matchCursor + 1) % matchedPages.length;
                  setMatchCursor(next);
                  jumpToPage(matchedPages[next]);
                }}
                className="rounded p-0.5 hover:bg-[var(--bg-hover)]"
              >
                <ChevronRight className="h-3.5 w-3.5" />
              </button>
            </div>
          )}
          <button
            type="button"
            disabled={searchingPdf}
            onClick={() => void handleRunPdfSearch()}
            className="rounded-md bg-[var(--accent)] px-2.5 py-1 text-[11px] font-medium text-white"
          >
            {searchingPdf ? "搜索中..." : "查找"}
          </button>
          <button
            type="button"
            onClick={() => setSearchOpen(false)}
            className="p-1 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {/* Toast Notification */}
      {toastMsg && (
        <div className="pointer-events-none absolute top-14 left-1/2 z-40 -translate-x-1/2 rounded-full border border-emerald-500/40 bg-[var(--bg-elevated)] px-3.5 py-1.5 text-xs font-medium text-[var(--emerald,#10b981)] shadow-lg">
          {toastMsg}
        </div>
      )}

      {/* MAIN VIEW AREA */}
      {viewMode === "pdf" ? (
        <div
          ref={scrollContainerRef}
          onScroll={handleScroll}
          onMouseUp={handlePdfMouseUp}
          onMouseDown={() => {
            if (selectionDraft) setSelectionDraft(null);
          }}
          className="relative flex-1 overflow-auto bg-[var(--bg-canvas)] px-4 py-5"
        >
          {pdfLoading ? (
            <div className="flex h-full items-center justify-center gap-2 text-xs text-[var(--text-muted)]">
              <Loader2 className="h-5 w-5 animate-spin text-[var(--accent)]" />
              正在解码 PDF 文档...
            </div>
          ) : pdfError ? (
            <div className="mx-auto mt-16 max-w-md rounded-xl border border-red-500/35 bg-red-500/10 p-5 text-center">
              <AlertCircle className="mx-auto mb-2 h-6 w-6 text-[var(--danger,#ef4444)]" />
              <div className="text-xs font-semibold text-[var(--text-primary)]">
                无法读取 PDF 附件
              </div>
              <p className="mt-1 text-xs text-[var(--text-muted)]">{pdfError}</p>
              <button
                type="button"
                onClick={() => setViewMode("notes")}
                className="mt-3 rounded-lg bg-[var(--accent)] px-3.5 py-1.5 text-xs font-medium text-white"
              >
                切换到元数据与批注面板
              </button>
            </div>
          ) : !pdfDoc ? (
            <div className="mx-auto mt-16 max-w-md rounded-xl border border-dashed border-[var(--border-subtle)] bg-[var(--bg-surface)] p-6 text-center">
              <FileText className="mx-auto mb-2 h-7 w-7 text-[var(--text-muted)]/50" />
              <div className="text-xs font-semibold text-[var(--text-primary)]">
                该文献暂无本地 PDF 附件
              </div>
              <p className="mt-1 text-xs text-[var(--text-muted)]">
                可查看摘要、已有批注与笔记，或在右侧直接与 Codex 对话。
              </p>
              <button
                type="button"
                onClick={() => setViewMode("notes")}
                className="mt-3 rounded-lg bg-[var(--accent)] px-3.5 py-1.5 text-xs font-medium text-white"
              >
                查看摘要与笔记
              </button>
            </div>
          ) : (
            <div className="mx-auto flex flex-col items-center gap-5">
              {Array.from({ length: numPages }, (_, idx) => {
                const pageNum = idx + 1;
                return (
                  <PdfPageCanvas
                    key={`${selectedAttachmentKey}-${pageNum}`}
                    pdfDoc={pdfDoc}
                    pageNumber={pageNum}
                    scale={scale}
                    fallbackWidth={basePageWidth}
                    fallbackHeight={basePageHeight}
                    annotations={annotationsByPage.get(idx)}
                    isSearchHit={matchedPages.includes(pageNum)}
                    registerContainer={registerPageContainer}
                    registerViewport={registerPageViewport}
                    onSelectAnnotation={handleSelectAnnotation}
                  />
                );
              })}
            </div>
          )}
        </div>
      ) : (
        /* ANNOTATIONS & NOTES DRAWER VIEW */
        <div className="flex-1 overflow-y-auto px-5 py-5">
          <div className="mx-auto max-w-3xl space-y-5">
            {/* Metadata Header Card */}
            <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
              <h2 className="text-base font-bold leading-snug text-[var(--text-primary)]">
                {detail.summary.title}
              </h2>
              <p className="mt-1 text-xs text-[var(--text-muted)]">
                {detail.summary.authors.join(", ") || "未知作者"}
                {detail.summary.year ? ` · ${detail.summary.year}` : ""}
                {detail.summary.venue ? ` · ${detail.summary.venue}` : ""}
              </p>
              {detail.summary.abstractNote && (
                <div className="mt-3 space-y-2.5 border-t border-[var(--border-subtle)] pt-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="flex items-center gap-1.5 text-[11.5px] font-semibold text-[var(--text-primary)]">
                      <FileText className="h-3.5 w-3.5 text-[var(--accent)]" />
                      原文摘要 (Abstract)
                    </span>
                    <button
                      type="button"
                      disabled={translatingAbstractKey === detail.summary.key}
                      onClick={() => void handleTranslateZoteroAbstract()}
                      className="inline-flex items-center gap-1 rounded-md border border-[var(--accent)]/40 bg-[var(--accent-soft)] px-2 py-1 text-[11px] font-medium text-[var(--accent)] transition-colors hover:bg-[var(--accent)] hover:text-white disabled:cursor-not-allowed disabled:opacity-45"
                    >
                      {translatingAbstractKey === detail.summary.key ? (
                        <>
                          <Loader2 className="h-3 w-3 animate-spin" />
                          翻译中...
                        </>
                      ) : (
                        <>
                          <Languages className="h-3 w-3" />
                          {abstractZhCache[detail.summary.key] ? "重新翻译" : "GPT 翻译中文"}
                        </>
                      )}
                    </button>
                  </div>
                  <p className="whitespace-pre-wrap text-xs leading-relaxed text-[var(--text-secondary)]">
                    {detail.summary.abstractNote}
                  </p>

                  {abstractTranslateErr?.itemKey === detail.summary.key && (
                    <div className="flex items-start justify-between gap-2 rounded-lg border border-red-500/35 bg-red-500/10 px-3 py-2 text-[11.5px] text-[var(--danger,#ef4444)]">
                      <span className="flex items-start gap-1.5">
                        <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                        <span>摘要翻译失败：{abstractTranslateErr.message}</span>
                      </span>
                      <button
                        type="button"
                        onClick={() => setAbstractTranslateErr(null)}
                        className="rounded p-0.5 hover:bg-red-500/15"
                      >
                        <X className="h-3 w-3" />
                      </button>
                    </div>
                  )}

                  {abstractZhCache[detail.summary.key] && (
                    <div className="rounded-lg border border-[var(--accent)]/30 bg-[var(--accent-soft)]/45 p-3">
                      <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-1.5 text-[11.5px] font-semibold text-[var(--accent)]">
                          <Languages className="h-3.5 w-3.5" />
                          <span>中文摘要（GPT 翻译）</span>
                          <span className="rounded bg-[var(--bg-surface)] px-1.5 py-0.5 font-mono text-[10px] font-normal text-[var(--text-muted)]">
                            {abstractZhCache[detail.summary.key].model} ·{" "}
                            {(abstractZhCache[detail.summary.key].durationMs / 1000).toFixed(1)}s
                          </span>
                        </div>
                        <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() =>
                              void handleCopyZoteroAbstractZh(
                                detail.summary.key,
                                abstractZhCache[detail.summary.key].abstractZh,
                              )
                            }
                            className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--text-secondary)] hover:border-[var(--accent)] hover:text-[var(--text-primary)]"
                          >
                            {copiedAbstractZhKey === detail.summary.key ? (
                              <>
                                <Check className="h-3 w-3 text-[var(--emerald,#10b981)]" />
                                已复制
                              </>
                            ) : (
                              <>
                                <Copy className="h-3 w-3" />
                                复制译文
                              </>
                            )}
                          </button>
                          <button
                            type="button"
                            disabled={translatingAbstractKey === detail.summary.key}
                            onClick={() => void handleTranslateZoteroAbstract()}
                            className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--text-secondary)] hover:border-[var(--accent)] hover:text-[var(--text-primary)] disabled:opacity-45"
                          >
                            <RefreshCw
                              className={`h-3 w-3 ${translatingAbstractKey === detail.summary.key ? "animate-spin" : ""}`}
                            />
                            重新翻译
                          </button>
                        </div>
                      </div>
                      <p className="whitespace-pre-wrap text-xs leading-relaxed text-[var(--text-primary)]">
                        {abstractZhCache[detail.summary.key].abstractZh}
                      </p>
                    </div>
                  )}
                </div>
              )}
              {(detail.summary.doi || detail.summary.url) && (
                <div className="mt-3 flex flex-wrap gap-2">
                  {detail.summary.doi && (
                    <button
                      type="button"
                      onClick={() =>
                        void openExternalUrl(
                          detail.summary.doi.startsWith("http")
                            ? detail.summary.doi
                            : `https://doi.org/${detail.summary.doi}`,
                        )
                      }
                      className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1 text-[11px] text-[var(--accent)] hover:border-[var(--accent)]"
                    >
                      <ExternalLink className="h-3 w-3" />
                      DOI: {detail.summary.doi}
                    </button>
                  )}
                  {detail.summary.url && (
                    <button
                      type="button"
                      onClick={() => void openExternalUrl(detail.summary.url)}
                      className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1 text-[11px] text-[var(--text-secondary)] hover:border-[var(--accent)]"
                    >
                      <ExternalLink className="h-3 w-3" />
                      原文链接
                    </button>
                  )}
                </div>
              )}
            </div>

            {/* New Zotero Child Note Form */}
            <form
              onSubmit={(e) => void handleCreateChildNote(e)}
              className="space-y-2.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4"
            >
              <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--text-primary)]">
                <StickyNote className="h-3.5 w-3.5 text-[var(--emerald,#10b981)]" />
                新建 Zotero 子笔记（支持 Markdown，自动转 HTML 回写）
              </div>
              <input
                value={newNoteTitle}
                onChange={(e) => setNewNoteTitle(e.target.value)}
                placeholder="笔记标题（如：方法拆解与复现要点）"
                className="h-8 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
              />
              <textarea
                rows={3}
                value={newNoteBody}
                onChange={(e) => setNewNoteBody(e.target.value)}
                placeholder="记录精读思考、方法缺陷或可迁移点..."
                className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
              />
              <div className="flex justify-end">
                <button
                  type="submit"
                  disabled={savingNote || !newNoteBody.trim()}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent)] px-3.5 py-1.5 text-xs font-medium text-white hover:opacity-90 disabled:opacity-45"
                >
                  {savingNote ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Plus className="h-3.5 w-3.5" />
                  )}
                  写入 Zotero 笔记
                </button>
              </div>
            </form>

            {/* Annotations List */}
            <div className="space-y-2.5">
              <h3 className="flex items-center gap-1.5 text-xs font-semibold text-[var(--text-secondary)]">
                <Highlighter className="h-3.5 w-3.5 text-amber-400" />
                高亮与批注 ({localAnnotations.length})
              </h3>
              {localAnnotations.length === 0 ? (
                <div className="rounded-xl border border-dashed border-[var(--border-subtle)] py-6 text-center text-xs text-[var(--text-muted)]">
                  暂无高亮批注；在 PDF 原文页面划选文字即可一键高亮或提问 Codex。
                </div>
              ) : (
                localAnnotations.map((ann) => {
                  const badge = getSyncBadge(ann.syncStatus);
                  return (
                    <div
                      key={ann.key}
                      className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5"
                      style={{ borderLeftWidth: "3px", borderLeftColor: ann.color || "#ffd400" }}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            onClick={() => jumpToPage((ann.position?.pageIndex ?? 0) + 1)}
                            className="rounded bg-[var(--bg-elevated)] px-2 py-0.5 text-[11px] font-medium tabular-nums text-[var(--accent)] hover:underline"
                          >
                            P.{ann.pageLabel || (ann.position?.pageIndex ?? 0) + 1}
                          </button>
                          <span
                            className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${badge.cls}`}
                          >
                            {badge.shortLabel}
                          </span>
                        </div>
                        <div className="flex items-center gap-1.5">
                          {ann.text && (
                            <button
                              type="button"
                              onClick={() =>
                                onAskCodex({
                                  text: ann.text!,
                                  page: (ann.position?.pageIndex ?? 0) + 1,
                                })
                              }
                              className="rounded-md px-2 py-0.5 text-[11px] text-[var(--accent)] hover:bg-[var(--accent-soft)]"
                            >
                              问 Codex
                            </button>
                          )}
                          {ann.pendingWriteId && (
                            <button
                              type="button"
                              onClick={() => void handleCancelPendingWrite(ann.pendingWriteId!)}
                              title="撤销待回写"
                              className="rounded-md p-1 text-[var(--text-muted)] hover:bg-red-500/10 hover:text-[var(--danger,#ef4444)]"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          )}
                        </div>
                      </div>
                      {ann.text && (
                        <blockquote className="mt-2 text-xs leading-relaxed text-[var(--text-primary)]">
                          “{ann.text}”
                        </blockquote>
                      )}
                      {ann.comment && (
                        <p className="mt-2 rounded-lg bg-[var(--bg-canvas)] px-2.5 py-1.5 text-xs text-[var(--text-secondary)]">
                          {ann.comment}
                        </p>
                      )}
                    </div>
                  );
                })
              )}
            </div>

            {/* Zotero Child Notes List */}
            <div className="space-y-2.5">
              <h3 className="flex items-center gap-1.5 text-xs font-semibold text-[var(--text-secondary)]">
                <StickyNote className="h-3.5 w-3.5 text-emerald-400" />
                Zotero 子笔记 ({localNotes.length})
              </h3>
              {localNotes.length === 0 ? (
                <div className="rounded-xl border border-dashed border-[var(--border-subtle)] py-6 text-center text-xs text-[var(--text-muted)]">
                  暂无 Zotero 子笔记
                </div>
              ) : (
                localNotes.map((note) => {
                  const badge = getSyncBadge(note.syncStatus);
                  return (
                    <div
                      key={note.key}
                      className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4"
                    >
                      <div className="mb-2 flex items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                          <span className="text-xs font-semibold text-[var(--text-primary)]">
                            {note.title || "Zotero 笔记"}
                          </span>
                          <span
                            className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${badge.cls}`}
                          >
                            {badge.shortLabel}
                          </span>
                        </div>
                        {note.pendingWriteId && (
                          <button
                            type="button"
                            onClick={() => void handleCancelPendingWrite(note.pendingWriteId!)}
                            className="inline-flex items-center gap-1 rounded px-2 py-0.5 text-[11px] text-[var(--danger,#ef4444)] hover:bg-red-500/10"
                          >
                            <Trash2 className="h-3 w-3" />
                            撤销
                          </button>
                        )}
                      </div>
                      <div
                        className="orion-markdown text-xs"
                        dangerouslySetInnerHTML={{ __html: sanitizeHtml(note.noteHtml) }}
                      />
                    </div>
                  );
                })
              )}
            </div>

            {/* Pending Write Queue Details for this Item */}
            {pendingWrites.length > 0 && (
              <div className="space-y-2 rounded-xl border border-amber-500/30 bg-amber-500/8 p-4">
                <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--amber,#f59e0b)]">
                  <Clock className="h-3.5 w-3.5" />
                  本文献待回写队列 ({pendingWrites.length})
                </div>
                {pendingWrites.map((pw) => (
                  <div
                    key={pw.id}
                    className="flex items-center justify-between gap-2 rounded-lg bg-[var(--bg-surface)] px-3 py-2 text-xs"
                  >
                    <div className="min-w-0">
                      <span className="font-medium text-[var(--text-primary)]">
                        {pw.writeType === "annotation" ? "PDF 高亮批注" : "Zotero 子笔记"}
                      </span>
                      <span className="ml-2 text-[11px] text-[var(--text-muted)]">
                        {pw.createdAt.replace("T", " ").slice(0, 16)}
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={() => void handleCancelPendingWrite(pw.id)}
                      className="rounded-md px-2 py-0.5 text-[11px] text-[var(--danger,#ef4444)] hover:bg-red-500/10"
                    >
                      取消排队
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {/* Floating Text Selection Toolbar (Rendered Fixed Above Selection) */}
      {selectionDraft && viewMode === "pdf" && (
        <div
          onMouseDown={(e) => e.stopPropagation()}
          style={{
            left: `${selectionDraft.anchorX}px`,
            top: `${selectionDraft.anchorY}px`,
            transform: "translate(-50%, -100%)",
          }}
          className="fixed z-50 w-[330px] rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] p-2.5 shadow-2xl"
        >
          <div className="flex items-center justify-between gap-1.5">
            <button
              type="button"
              onClick={() => {
                onAskCodex({
                  text: selectionDraft.text,
                  page: selectionDraft.pageIndex + 1,
                });
                setSelectionDraft(null);
                window.getSelection()?.removeAllRanges();
              }}
              className="inline-flex items-center gap-1 rounded-lg bg-[var(--accent)] px-2.5 py-1.5 text-xs font-semibold text-white hover:opacity-90"
            >
              <Sparkles className="h-3.5 w-3.5" />
              问 Codex
            </button>

            <button
              type="button"
              onClick={() => void handleSaveSelectionAsIdea()}
              className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-xs font-medium text-[var(--text-primary)] hover:border-[var(--accent)]"
            >
              <Lightbulb className="h-3.5 w-3.5 text-amber-400" />
              存为 Idea
            </button>

            <button
              type="button"
              onClick={() => setSelectionDraft(null)}
              className="ml-auto rounded-md p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)]"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>

          {/* Color swatches + quick comment -> create Zotero highlight */}
          <div className="mt-2 border-t border-[var(--border-subtle)] pt-2">
            <div className="mb-1.5 flex items-center justify-between">
              <span className="text-[11px] text-[var(--text-muted)]">
                高亮批注 (P.{selectionDraft.pageIndex + 1})
              </span>
              <div className="flex items-center gap-1.5">
                {ZOTERO_COLORS.map((c) => (
                  <button
                    key={c.hex}
                    type="button"
                    title={c.name}
                    onClick={() => setHighlightColor(c.hex)}
                    className={`h-4 w-4 rounded-full transition-transform ${
                      highlightColor === c.hex
                        ? "scale-125 ring-2 ring-[var(--text-primary)] ring-offset-1 ring-offset-[var(--bg-elevated)]"
                        : "opacity-80"
                    }`}
                    style={{ backgroundColor: c.hex }}
                  />
                ))}
              </div>
            </div>
            <div className="flex gap-1.5">
              <input
                type="text"
                value={highlightComment}
                onChange={(e) => setHighlightComment(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    void handleCreateHighlight(highlightColor);
                  }
                }}
                placeholder="可选批注备注，回车直接高亮..."
                className="h-7 flex-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
              />
              <button
                type="button"
                disabled={savingAnnotation}
                onClick={() => void handleCreateHighlight(highlightColor)}
                className="inline-flex h-7 items-center gap-1 rounded-md bg-[var(--bg-surface)] px-2.5 text-xs font-medium text-[var(--text-primary)] border border-[var(--border-strong)] hover:border-[var(--accent)] disabled:opacity-50"
              >
                {savingAnnotation ? (
                  <Loader2 className="h-3 w-3 animate-spin" />
                ) : (
                  <Highlighter className="h-3 w-3" />
                )}
                高亮
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Active Highlight Popover Modal */}
      {activeAnnotation && (
        <div
          onClick={() => setActiveAnnotation(null)}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-md rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)] p-4 shadow-2xl"
          >
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <span
                  className="h-3 w-3 rounded-full"
                  style={{ backgroundColor: activeAnnotation.color || "#ffd400" }}
                />
                <span className="text-xs font-semibold text-[var(--text-primary)]">
                  第 {activeAnnotation.pageLabel || (activeAnnotation.position?.pageIndex ?? 0) + 1} 页批注
                </span>
                <span
                  className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${
                    getSyncBadge(activeAnnotation.syncStatus).cls
                  }`}
                >
                  {getSyncBadge(activeAnnotation.syncStatus).label}
                </span>
              </div>
              <button
                type="button"
                onClick={() => setActiveAnnotation(null)}
                className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)]"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>

            {activeAnnotation.text && (
              <blockquote className="mt-3 rounded-lg border-l-2 border-[var(--accent)] bg-[var(--bg-canvas)] px-3 py-2 text-xs leading-relaxed text-[var(--text-secondary)]">
                “{activeAnnotation.text}”
              </blockquote>
            )}

            <div className="mt-3">
              <label className="mb-1 block text-[11px] text-[var(--text-muted)]">
                批注评论
              </label>
              <textarea
                rows={3}
                value={editingComment}
                onChange={(e) => setEditingComment(e.target.value)}
                placeholder="输入批注评论..."
                className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-2.5 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
              />
            </div>

            <div className="mt-3 flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5">
                {activeAnnotation.text && (
                  <button
                    type="button"
                    onClick={() => {
                      onAskCodex({
                        text: activeAnnotation.text!,
                        page: (activeAnnotation.position?.pageIndex ?? 0) + 1,
                      });
                      setActiveAnnotation(null);
                    }}
                    className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] px-2.5 py-1 text-xs text-[var(--accent)] hover:bg-[var(--accent-soft)]"
                  >
                    <MessageSquarePlus className="h-3.5 w-3.5" />
                    问 Codex
                  </button>
                )}
                {activeAnnotation.pendingWriteId && (
                  <button
                    type="button"
                    onClick={() => void handleCancelPendingWrite(activeAnnotation.pendingWriteId!)}
                    className="inline-flex items-center gap-1 rounded-lg border border-red-500/30 px-2.5 py-1 text-xs text-[var(--danger,#ef4444)] hover:bg-red-500/10"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    删除
                  </button>
                )}
              </div>
              <button
                type="button"
                disabled={updatingAnn}
                onClick={() => void handleUpdateAnnotationComment()}
                className="inline-flex items-center gap-1 rounded-lg bg-[var(--accent)] px-3.5 py-1.5 text-xs font-medium text-white hover:opacity-90 disabled:opacity-50"
              >
                {updatingAnn ? <Loader2 className="h-3 w-3 animate-spin" /> : <Check className="h-3 w-3" />}
                保存评论
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}

const EMPTY_ANNOTATIONS: ZoteroAnnotation[] = [];

interface PdfPageCanvasProps {
  pdfDoc: PDFDocumentProxy;
  pageNumber: number;
  scale: number;
  fallbackWidth: number;
  fallbackHeight: number;
  annotations?: ZoteroAnnotation[];
  isSearchHit: boolean;
  registerContainer: (pageNum: number, el: HTMLDivElement | null) => void;
  registerViewport: (pageIdx: number, viewport: PageViewport, heightPt: number) => void;
  onSelectAnnotation: (ann: ZoteroAnnotation) => void;
}

const PdfPageCanvas = memo(function PdfPageCanvas({
  pdfDoc,
  pageNumber,
  scale,
  fallbackWidth,
  fallbackHeight,
  annotations = EMPTY_ANNOTATIONS,
  isSearchHit,
  registerContainer,
  registerViewport,
  onSelectAnnotation,
}: PdfPageCanvasProps) {
  const wrapperRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const textLayerRef = useRef<HTMLDivElement | null>(null);
  const registerViewportRef = useRef(registerViewport);
  registerViewportRef.current = registerViewport;
  const [isVisible, setIsVisible] = useState(pageNumber <= 3);
  const [viewport, setViewport] = useState<PageViewport | null>(null);

  const setRefs = useCallback(
    (el: HTMLDivElement | null) => {
      wrapperRef.current = el;
      registerContainer(pageNumber, el);
    },
    [registerContainer, pageNumber],
  );

  useEffect(() => {
    const el = wrapperRef.current;
    if (!el) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries[0]?.isIntersecting) {
          setIsVisible(true);
        }
      },
      { rootMargin: "500px 0px" },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!isVisible) return;
    let cancelled = false;
    let renderTask: ReturnType<PDFPageProxy["render"]> | null = null;
    let textLayerInstance: TextLayer | null = null;

    async function renderPage() {
      try {
        const page = await pdfDoc.getPage(pageNumber);
        if (cancelled) return;
        const vp1 = page.getViewport({ scale: 1 });
        const vp = page.getViewport({ scale });
        setViewport(vp);
        registerViewportRef.current(pageNumber - 1, vp, vp1.height);

        const canvas = canvasRef.current;
        const textDiv = textLayerRef.current;
        if (!canvas || !textDiv) return;

        const dpr = Math.min(window.devicePixelRatio || 1, 2.5);
        canvas.width = Math.floor(vp.width * dpr);
        canvas.height = Math.floor(vp.height * dpr);
        canvas.style.width = `${vp.width}px`;
        canvas.style.height = `${vp.height}px`;

        const ctx = canvas.getContext("2d");
        if (!ctx) return;
        ctx.clearRect(0, 0, canvas.width, canvas.height);

        const transform = dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : undefined;
        renderTask = page.render({
          canvas,
          canvasContext: ctx,
          viewport: vp,
          transform,
        });
        await renderTask.promise;
        if (cancelled) return;

        // Render selectable textLayer aligned to exact viewport
        textDiv.innerHTML = "";
        textDiv.style.width = `${vp.width}px`;
        textDiv.style.height = `${vp.height}px`;
        textDiv.style.setProperty("--total-scale-factor", String(vp.scale));

        const textContent = await page.getTextContent();
        if (cancelled) return;
        textLayerInstance = new TextLayer({
          textContentSource: textContent,
          container: textDiv,
          viewport: vp,
        });
        await textLayerInstance.render();
      } catch (err) {
        // Ignore expected cancellations on rapid zoom/switch
        if (!cancelled && err instanceof Error && err.name !== "RenderingCancelledException") {
          console.error(`PDF page ${pageNumber} render error:`, err);
        }
      }
    }

    void renderPage();

    return () => {
      cancelled = true;
      try {
        renderTask?.cancel();
      } catch {
        // noop
      }
      try {
        textLayerInstance?.cancel();
      } catch {
        // noop
      }
    };
  }, [pdfDoc, pageNumber, scale, isVisible]);

  const width = viewport ? viewport.width : fallbackWidth * scale;
  const height = viewport ? viewport.height : fallbackHeight * scale;

  // Convert Zotero bottom-left PDF rects to viewport CSS overlay rectangles
  const highlightOverlays = useMemo(() => {
    if (!viewport || annotations.length === 0) return [];
    const items: Array<{
      id: string;
      ann: ZoteroAnnotation;
      left: number;
      top: number;
      width: number;
      height: number;
    }> = [];

    for (const ann of annotations) {
      const rects = ann.position?.rects ?? [];
      rects.forEach((rect, rIdx) => {
        if (!Array.isArray(rect) || rect.length < 4) return;
        const [vx1, vy1] = viewport.convertToViewportPoint(rect[0], rect[1]);
        const [vx2, vy2] = viewport.convertToViewportPoint(rect[2], rect[3]);
        const left = Math.min(vx1, vx2);
        const top = Math.min(vy1, vy2);
        const w = Math.max(4, Math.abs(vx2 - vx1));
        const h = Math.max(6, Math.abs(vy2 - vy1));
        items.push({
          id: `${ann.key}-${rIdx}`,
          ann,
          left,
          top,
          width: w,
          height: h,
        });
      });
    }
    return items;
  }, [viewport, annotations]);

  // Click on page -> if selection collapsed and click hits a highlight rect, open comment popover
  function handlePageClick(e: React.MouseEvent<HTMLDivElement>) {
    const sel = window.getSelection();
    if (sel && !sel.isCollapsed && sel.toString().trim().length > 0) return;
    if (highlightOverlays.length === 0 || !wrapperRef.current) return;

    const bounds = wrapperRef.current.getBoundingClientRect();
    const x = e.clientX - bounds.left;
    const y = e.clientY - bounds.top;

    const hit = highlightOverlays.find(
      (h) => x >= h.left && x <= h.left + h.width && y >= h.top && y <= h.top + h.height,
    );
    if (hit) {
      onSelectAnnotation(hit.ann);
    }
  }

  return (
    <div
      ref={setRefs}
      data-page-index={pageNumber - 1}
      onClick={handlePageClick}
      style={{ width: `${width}px`, height: `${height}px` }}
      className={`orion-pdf-page relative shrink-0 overflow-hidden rounded-md bg-white shadow-lg transition-shadow ${
        isSearchHit ? "ring-2 ring-amber-400" : "ring-1 ring-black/15"
      }`}
    >
      <canvas ref={canvasRef} className="block" />

      {/* Zotero Highlight Overlay Layer (behind textLayer so text remains crisp & selectable) */}
      {highlightOverlays.length > 0 && (
        <div className="pointer-events-none absolute inset-0 z-[1]">
          {highlightOverlays.map((h) => (
            <div
              key={h.id}
              style={{
                left: `${h.left}px`,
                top: `${h.top}px`,
                width: `${h.width}px`,
                height: `${h.height}px`,
                backgroundColor: h.ann.color || "#ffd400",
                opacity: 0.34,
                mixBlendMode: "multiply",
              }}
              className="absolute rounded-[2px]"
            />
          ))}
        </div>
      )}

      {/* pdf.js Selectable TextLayer */}
      <div ref={textLayerRef} className="textLayer" />

      {/* Comment Indicator Pins on Right Margin for Annotated Highlights */}
      {annotations.length > 0 && viewport && (
        <div className="pointer-events-none absolute top-0 right-1.5 bottom-0 z-[4]">
          {annotations.map((ann) => {
            const firstRect = ann.position?.rects?.[0];
            if (!firstRect) return null;
            const [, vy1] = viewport.convertToViewportPoint(firstRect[0], firstRect[1]);
            const [, vy2] = viewport.convertToViewportPoint(firstRect[2], firstRect[3]);
            const top = Math.max(4, Math.min(vy1, vy2));
            return (
              <button
                key={`pin-${ann.key}`}
                type="button"
                title={ann.comment || ann.text || "查看批注"}
                onClick={(e) => {
                  e.stopPropagation();
                  onSelectAnnotation(ann);
                }}
                style={{ top: `${top}px`, backgroundColor: ann.color || "#ffd400" }}
                className="pointer-events-auto absolute right-0 flex h-4 w-4 items-center justify-center rounded-full text-[9px] font-bold text-slate-900 shadow ring-1 ring-black/20 hover:scale-110"
              >
                {ann.comment ? "评" : "•"}
              </button>
            );
          })}
        </div>
      )}

      {/* Subtle page number watermark */}
      <span className="pointer-events-none absolute right-2 bottom-1.5 z-[3] rounded bg-black/40 px-1.5 py-0.5 text-[10px] font-medium tabular-nums text-white">
        {pageNumber}
      </span>
    </div>
  );
});
