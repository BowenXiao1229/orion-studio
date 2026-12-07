import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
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
  Crop,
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
  isTauriRuntime,
  openExternalUrl,
  scholarTranslateAbstract,
  zoteroCreateAnnotation,
  zoteroCreateNote,
  zoteroDeleteAnnotation,
  zoteroDeletePendingWrite,
  zoteroReadPdfBase64,
  zoteroSaveClipImage,
  zoteroUpdateAnnotation,
} from "../../lib/tauri";
import { renderMarkdownHtml, sanitizeHtml } from "../scholars/useOrionTheme";
import {
  ActivePill,
  AnimatePresence,
  AnimatedNumber,
  EASE_OUT_EXPO,
  FloatingToolbar,
  SPRING_SNAPPY,
  SpringModal,
  motion,
} from "../Motion";
import { useI18n } from "../I18nContext";
import "./pdf-layer.css";

function getSyncBadge(
  status: ZoteroSyncStatus,
  tr: (zh: string, en: string) => string,
): { label: string; shortLabel: string; cls: string } {
  if (status === "pending") {
    return {
      label: tr("待写回", "Pending Sync"),
      shortLabel: tr("待写回", "Pending"),
      cls: "bg-amber-500/15 text-[var(--amber,#f59e0b)]",
    };
  }
  if (status === "unsynced_local") {
    return {
      label: tr("已写入本地", "Saved Locally"),
      shortLabel: tr("本地", "Local"),
      cls: "bg-[var(--accent-soft)] text-[var(--accent)]",
    };
  }
  return {
    label: tr("已同步", "Synced"),
    shortLabel: tr("已同步", "Synced"),
    cls: "bg-emerald-500/15 text-[var(--emerald,#10b981)]",
  };
}

GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

export interface PdfQuotePayload {
  kind?: "text" | "region";
  text: string;
  page: number;
  imageDataUrl?: string;
  rect?: [number, number, number, number];
}

const ZOTERO_COLORS = [
  { hex: "#ffd400", zh: "黄色", en: "Yellow" },
  { hex: "#ff6666", zh: "红色", en: "Red" },
  { hex: "#5fb236", zh: "绿色", en: "Green" },
  { hex: "#2ea8e5", zh: "蓝色", en: "Blue" },
  { hex: "#a28ae5", zh: "紫色", en: "Purple" },
] as const;

const MIN_SCALE = 0.5;
const MAX_SCALE = 4.0;
const FIT_WIDTH_MAX_SCALE = 3.0;
const INITIAL_FIT_MIN_SCALE = 0.75;
const INITIAL_FIT_MAX_SCALE = 1.65;
const TOOLBAR_ZOOM_STEP = 0.15;
const SCROLL_PAD_X = 16; // matches px-4 (divisible by 4 -> exact physical px at 1x/1.25x/1.5x/2x/3x)
const MAX_CANVAS_PIXELS = 2 ** 25; // 33,554,432 px (matches pdf.js v6 default guard)
const MAX_CANVAS_DIM = 8192; // safe GPU texture limit across macOS WKWebView & Windows WebView2
const ZOOM_RENDER_DEBOUNCE_MS = 110;
const GESTURE_WHEEL_DEDUP_MS = 200;
const GESTURE_WATCHDOG_MS = 1500;

interface WebKitGestureEvent extends UIEvent {
  scale: number;
  rotation: number;
  clientX?: number;
  clientY?: number;
}

interface ZoomAnchor {
  pageNum: number;
  normX: number;
  normY: number;
  viewX: number;
  viewY: number;
}

interface PageRenderMetrics {
  cssWidth: number;
  cssHeight: number;
  canvasWidth: number;
  canvasHeight: number;
  outputScaleX: number;
  outputScaleY: number;
  roundX: number;
  roundY: number;
}

function clampScale(value: number, min = MIN_SCALE, max = MAX_SCALE): number {
  if (!Number.isFinite(value)) return 1.15;
  return Math.min(max, Math.max(min, Number(value.toFixed(4))));
}

/**
 * Farey-sequence rational approximation matching pdf.js's PDFPageView.
 * Returns [numerator, denominator] with denominator <= 8 so fractional DPRs
 * (1.25 -> 5/4, 1.5 -> 3/2, 1.75 -> 7/4) align cleanly to physical device pixels.
 */
function approximateFraction(x: number): [number, number] {
  if (Math.floor(x) === x) {
    return [x, 1];
  }
  const xinv = 1 / x;
  const limit = 8;
  if (xinv > limit) {
    return [1, limit];
  }
  if (Math.floor(xinv) === xinv) {
    return [1, xinv];
  }
  const x_ = x > 1 ? xinv : x;
  let a = 0;
  let b = 1;
  let c = 1;
  let d = 1;
  while (true) {
    const p = a + c;
    const q = b + d;
    if (q > limit) break;
    if (x_ <= p / q) {
      c = p;
      d = q;
    } else {
      a = p;
      b = q;
    }
  }
  if (x_ - a / b < c / d - x_) {
    return x_ === x ? [a, b] : [b, a];
  }
  return x_ === x ? [c, d] : [d, c];
}

function floorToDivide(x: number, div: number): number {
  const floored = Math.floor(x);
  if (div <= 1) return floored;
  return floored - (((floored % div) + div) % div);
}

/**
 * Compute pixel-grid-aligned CSS and canvas backing-store dimensions.
 * Guarantees:
 * - CSS dimensions are snapped to the DPR fraction denominator so css * dpr is an exact
 *   integer physical pixel count on 1x, 1.25x, 1.5x, 2x, and 3x displays.
 * - On low-DPI displays (1x and 1.25x), renders at an exact 2x integer multiple of DPR
 *   (2.0 on 1x, 2.5 on 1.25x) when within canvas memory limits for crisp small-font AA,
 *   stepping cleanly to 1x DPR before ever falling back to fractional clamping.
 * - Never exceeds MAX_CANVAS_PIXELS or MAX_CANVAS_DIM to avoid GPU/memory OOM at extreme zoom.
 * - outputScaleX = canvasWidth / cssWidth and outputScaleY = canvasHeight / cssHeight so
 *   PDF glyphs, TextLayer, highlights, hit-testing, and cropCanvasRegion align with 0px drift.
 */
function computePageRenderMetrics(
  vpWidth: number,
  vpHeight: number,
  rawDpr: number,
): PageRenderMetrics {
  const safeW = Math.max(1, Number.isFinite(vpWidth) ? vpWidth : 612);
  const safeH = Math.max(1, Number.isFinite(vpHeight) ? vpHeight : 792);
  const dpr = Math.max(1, Number.isFinite(rawDpr) ? rawDpr : 1);

  const [, dprDen] = approximateFraction(dpr);
  const roundX = Math.max(1, Math.round(dprDen));
  const roundY = roundX;

  const cssWidth = Math.max(roundX, floorToDivide(Math.floor(safeW + 1e-6), roundX));
  const cssHeight = Math.max(roundY, floorToDivide(Math.floor(safeH + 1e-6), roundY));

  const maxAreaScale = Math.sqrt(MAX_CANVAS_PIXELS / (cssWidth * cssHeight));
  const maxDimScale = Math.min(MAX_CANVAS_DIM / cssWidth, MAX_CANVAS_DIM / cssHeight);
  const maxAllowedScale = Math.min(maxAreaScale, maxDimScale);

  let targetScale = dpr;
  if (dpr < 1.5 && dpr * 2 <= maxAllowedScale) {
    targetScale = dpr * 2;
  } else if (targetScale > maxAllowedScale) {
    targetScale = maxAllowedScale;
  }

  const isExactDprMultiple =
    targetScale <= maxAllowedScale &&
    Math.abs(targetScale - dpr * Math.round(targetScale / dpr)) < 1e-4;

  let canvasWidth = Math.max(
    1,
    Math.min(
      MAX_CANVAS_DIM,
      isExactDprMultiple ? Math.round(cssWidth * targetScale) : Math.floor(cssWidth * targetScale),
    ),
  );
  let canvasHeight = Math.max(
    1,
    Math.min(
      MAX_CANVAS_DIM,
      isExactDprMultiple
        ? Math.round(cssHeight * targetScale)
        : Math.floor(cssHeight * targetScale),
    ),
  );

  if (canvasWidth * canvasHeight > MAX_CANVAS_PIXELS) {
    const shrink = Math.sqrt(MAX_CANVAS_PIXELS / (canvasWidth * canvasHeight));
    canvasWidth = Math.max(1, Math.floor(canvasWidth * shrink));
    canvasHeight = Math.max(1, Math.floor(canvasHeight * shrink));
  }

  return {
    cssWidth,
    cssHeight,
    canvasWidth,
    canvasHeight,
    outputScaleX: canvasWidth / cssWidth,
    outputScaleY: canvasHeight / cssHeight,
    roundX,
    roundY,
  };
}

function useDevicePixelRatio(): number {
  const [dpr, setDpr] = useState<number>(() =>
    typeof window !== "undefined" ? Math.max(1, window.devicePixelRatio || 1) : 1,
  );

  useEffect(() => {
    if (typeof window === "undefined") return;
    const syncDpr = () => {
      const next = Math.max(1, window.devicePixelRatio || 1);
      setDpr((prev) => (Math.abs(prev - next) > 0.001 ? next : prev));
    };

    const mql =
      typeof window.matchMedia === "function"
        ? window.matchMedia(`(resolution: ${dpr}dppx)`)
        : null;

    mql?.addEventListener("change", syncDpr);
    window.addEventListener("resize", syncDpr);
    return () => {
      mql?.removeEventListener("change", syncDpr);
      window.removeEventListener("resize", syncDpr);
    };
  }, [dpr]);

  return dpr;
}

interface CssBox {
  pageIndex: number;
  left: number;
  top: number;
  width: number;
  height: number;
}

interface SelectionDraft {
  kind: "text" | "region";
  pageIndex: number;
  pageHeightPt: number;
  text: string;
  rects: [number, number, number, number][];
  imageDataUrl?: string;
  imageWidthPx?: number;
  imageHeightPx?: number;
  boxCss?: CssBox;
  anchorX: number; // viewport client X
  anchorY: number; // viewport client Y
  placement: "top" | "bottom";
}

interface PdfReaderPaneProps {
  detail: ZoteroItemDetail | null;
  pendingWrites: ZoteroPendingWrite[];
  loadingDetail: boolean;
  onAskCodex: (quote: PdfQuotePayload) => void;
  onZoteroMutated: () => Promise<void>;
  onAnnotationsChange?: (annotations: ZoteroAnnotation[]) => void;
  onCurrentPageChange?: (page: number) => void;
  onDeletingAnnotationChange?: (key: string | null) => void;
  jumpToAnnotationRequest?: { key: string; nonce: number } | null;
  editAnnotationRequest?: { key: string; nonce: number } | null;
  deleteAnnotationRequest?: { key: string; nonce: number } | null;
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

function isDirectTextSpanTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.classList.contains("endOfContent")) return false;
  if (!target.closest(".textLayer")) return false;
  if (target.tagName === "SPAN" && target.childElementCount === 0) {
    return (target.textContent?.trim().length ?? 0) > 0;
  }
  return false;
}

function extractTextInCssBox(pageEl: HTMLElement, box: CssBox): string {
  const pageRect = pageEl.getBoundingClientRect();
  const boxLeft = pageRect.left + box.left;
  const boxTop = pageRect.top + box.top;
  const boxRight = boxLeft + box.width;
  const boxBottom = boxTop + box.height;

  const spans = pageEl.querySelectorAll<HTMLSpanElement>(".textLayer span");
  const hits: Array<{ top: number; left: number; text: string }> = [];

  spans.forEach((sp) => {
    if (sp.childElementCount > 0 || sp.classList.contains("endOfContent")) return;
    const txt = sp.textContent?.trim();
    if (!txt) return;
    const r = sp.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return;

    const ix = Math.max(0, Math.min(r.right, boxRight) - Math.max(r.left, boxLeft));
    const iy = Math.max(0, Math.min(r.bottom, boxBottom) - Math.max(r.top, boxTop));
    const overlapArea = ix * iy;
    const spanArea = r.width * r.height;
    if (overlapArea > 0 && overlapArea / spanArea >= 0.25) {
      hits.push({ top: r.top, left: r.left, text: txt });
    }
  });

  hits.sort((a, b) => (Math.abs(a.top - b.top) > 5 ? a.top - b.top : a.left - b.left));
  return hits
    .map((h) => h.text)
    .join(" ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 1200);
}

function cropCanvasRegion(
  sourceCanvas: HTMLCanvasElement,
  pageCssWidth: number,
  pageCssHeight: number,
  box: CssBox,
): { dataUrl: string; widthPx: number; heightPx: number } | null {
  if (pageCssWidth <= 0 || pageCssHeight <= 0 || sourceCanvas.width <= 0 || sourceCanvas.height <= 0) {
    return null;
  }
  const scaleX = sourceCanvas.width / pageCssWidth;
  const scaleY = sourceCanvas.height / pageCssHeight;

  const sx = Math.max(0, Math.floor(box.left * scaleX));
  const sy = Math.max(0, Math.floor(box.top * scaleY));
  const sw = Math.min(sourceCanvas.width - sx, Math.max(2, Math.ceil(box.width * scaleX)));
  const sh = Math.min(sourceCanvas.height - sy, Math.max(2, Math.ceil(box.height * scaleY)));
  if (sw <= 1 || sh <= 1) return null;

  const MAX_SIDE = 1600;
  const ratio = Math.min(1, MAX_SIDE / Math.max(sw, sh));
  const outW = Math.max(2, Math.round(sw * ratio));
  const outH = Math.max(2, Math.round(sh * ratio));

  const outCanvas = document.createElement("canvas");
  outCanvas.width = outW;
  outCanvas.height = outH;
  const ctx = outCanvas.getContext("2d");
  if (!ctx) return null;

  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, outW, outH);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(sourceCanvas, sx, sy, sw, sh, 0, 0, outW, outH);

  let dataUrl = outCanvas.toDataURL("image/png");
  // Fallback to high-quality JPEG if PNG exceeds ~1.4MB
  if (dataUrl.length > 1_900_000) {
    dataUrl = outCanvas.toDataURL("image/jpeg", 0.92);
  }
  return { dataUrl, widthPx: outW, heightPx: outH };
}

export function PdfReaderPane({
  detail,
  pendingWrites,
  loadingDetail,
  onAskCodex,
  onZoteroMutated,
  onAnnotationsChange,
  onCurrentPageChange,
  onDeletingAnnotationChange,
  jumpToAnnotationRequest,
  editAnnotationRequest,
  deleteAnnotationRequest,
}: PdfReaderPaneProps) {
  const { tr, fmtDateTime } = useI18n();
  const [viewMode, setViewMode] = useState<"pdf" | "notes">("pdf");
  const [selectedAttachmentKey, setSelectedAttachmentKey] = useState<string | null>(null);

  // Track which paper key is currently loaded so same-paper mutations NEVER reset scroll/view
  const prevItemKeyRef = useRef<string | null>(null);

  // PDF Document state
  const dpr = useDevicePixelRatio();
  const [pdfDoc, setPdfDoc] = useState<PDFDocumentProxy | null>(null);
  const [numPages, setNumPages] = useState(0);
  const [currentPage, setCurrentPage] = useState(1);
  const [scale, setScale] = useState(1.15);
  const [renderScale, setRenderScale] = useState(1.15);
  const [pdfLoading, setPdfLoading] = useState(false);
  const [pdfError, setPdfError] = useState<string | null>(null);
  const [basePageWidth, setBasePageWidth] = useState<number>(612);
  const [basePageHeight, setBasePageHeight] = useState<number>(792);
  const [containerLayout, setContainerLayout] = useState<{
    clientWidth: number;
    rectLeft: number;
  }>({ clientWidth: 0, rectLeft: 0 });

  const scaleRef = useRef(1.15);
  scaleRef.current = scale;
  const pdfDocRef = useRef<PDFDocumentProxy | null>(null);
  pdfDocRef.current = pdfDoc;
  const renderCommitTimerRef = useRef<number | null>(null);
  const pendingZoomAnchorRef = useRef<ZoomAnchor | null>(null);
  const lastPointerRef = useRef<{ x: number; y: number; inside: boolean }>({
    x: 0,
    y: 0,
    inside: false,
  });
  const gestureStateRef = useRef<{
    active: boolean;
    startScale: number;
    lastEndAt: number;
    watchdogTimer: number | null;
  }>({
    active: false,
    startScale: 1.15,
    lastEndAt: 0,
    watchdogTimer: null,
  });

  // Search within PDF
  const [searchOpen, setSearchOpen] = useState(false);
  const [pdfSearchQuery, setPdfSearchQuery] = useState("");
  const [searchingPdf, setSearchingPdf] = useState(false);
  const [matchedPages, setMatchedPages] = useState<number[]>([]);
  const [matchCursor, setMatchCursor] = useState(0);
  const pageTextCacheRef = useRef<Map<number, string>>(new Map());

  // Selection toolbar (both text selection & direct box-selection)
  const [selectionDraft, setSelectionDraft] = useState<SelectionDraft | null>(null);
  const [liveMarquee, setLiveMarquee] = useState<CssBox | null>(null);
  const [highlightColor, setHighlightColor] = useState<string>(ZOTERO_COLORS[0].hex);
  const [highlightComment, setHighlightComment] = useState("");
  const [savingAnnotation, setSavingAnnotation] = useState(false);
  const [savingIdeaClip, setSavingIdeaClip] = useState(false);

  // Active Highlight Popover Modal + Delete + Outline jump pulse
  const [activeAnnotation, setActiveAnnotation] = useState<ZoteroAnnotation | null>(null);
  const [editingComment, setEditingComment] = useState("");
  const [editingColor, setEditingColor] = useState<string>(ZOTERO_COLORS[0].hex);
  const [updatingAnn, setUpdatingAnn] = useState(false);
  const [deletingAnnKey, setDeletingAnnKey] = useState<string | null>(null);
  const [focusedAnnKey, setFocusedAnnKey] = useState<string | null>(null);
  const focusTimerRef = useRef<number | null>(null);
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

  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const pageElementsRef = useRef<Map<number, HTMLDivElement>>(new Map());
  const pageCanvasesRef = useRef<Map<number, HTMLCanvasElement>>(new Map());
  const pageViewportsRef = useRef<Map<number, { viewport: PageViewport; heightPt: number }>>(
    new Map(),
  );
  const suppressNextClickRef = useRef(false);

  // Box-selection drag ref (avoids stale closures during window pointermove/up)
  const boxDragRef = useRef<{
    active: boolean;
    dragging: boolean;
    pageIndex: number;
    pageEl: HTMLElement;
    startClientX: number;
    startClientY: number;
    startX: number;
    startY: number;
    currX: number;
    currY: number;
  } | null>(null);

  const showToast = useCallback((msg: string) => {
    setToastMsg(msg);
    window.setTimeout(() => {
      setToastMsg((curr) => (curr === msg ? null : curr));
    }, 3200);
  }, []);

  const updateLocalAnnotations = useCallback(
    (updater: ZoteroAnnotation[] | ((prev: ZoteroAnnotation[]) => ZoteroAnnotation[])) => {
      setLocalAnnotations((prev) => {
        const next = typeof updater === "function" ? updater(prev) : updater;
        onAnnotationsChange?.(next);
        return next;
      });
    },
    [onAnnotationsChange],
  );

  useEffect(() => {
    onCurrentPageChange?.(currentPage);
  }, [currentPage, onCurrentPageChange]);

  useEffect(() => {
    onDeletingAnnotationChange?.(deletingAnnKey);
  }, [deletingAnnKey, onDeletingAnnotationChange]);

  const handleTranslateZoteroAbstract = useCallback(async () => {
    if (!detail) return;
    const itemKey = detail.summary.key;
    const rawAbstract = detail.summary.abstractNote?.trim() || "";
    if (!rawAbstract) return;
    if (!isTauriRuntime()) {
      setAbstractTranslateErr({
        itemKey,
        message: tr("请在桌面端运行以翻译摘要", "Run in the desktop app to translate abstracts"),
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
  }, [detail, tr]);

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

  const pdfAttachments = useMemo(() => {
    if (!detail) return [];
    return detail.attachments.filter(
      (a) =>
        a.contentType.toLowerCase().includes("pdf") ||
        a.filename.toLowerCase().endsWith(".pdf"),
    );
  }, [detail]);

  // Sync local state when item detail changes — NEVER reset PDF attachment / viewMode / scroll on same-paper refresh!
  useEffect(() => {
    if (!detail) {
      prevItemKeyRef.current = null;
      setSelectedAttachmentKey(null);
      updateLocalAnnotations([]);
      setLocalNotes([]);
      setActiveAnnotation(null);
      setSelectionDraft(null);
      return;
    }

    const isPaperChanged = prevItemKeyRef.current !== detail.summary.key;
    updateLocalAnnotations(detail.annotations);
    setLocalNotes(detail.notes);

    if (isPaperChanged) {
      prevItemKeyRef.current = detail.summary.key;
      setActiveAnnotation(null);
      setSelectionDraft(null);
      setFocusedAnnKey(null);

      const primary =
        pdfAttachments.find((a) => a.key === detail.summary.primaryPdfKey) ||
        pdfAttachments.find((a) => a.existsOnDisk) ||
        pdfAttachments[0] ||
        null;
      setSelectedAttachmentKey(primary?.key ?? null);
      setViewMode(primary ? "pdf" : "notes");
    } else {
      // Keep activeAnnotation synced if its comment/color changed
      setActiveAnnotation((curr) => {
        if (!curr) return null;
        return detail.annotations.find((a) => a.key === curr.key) ?? null;
      });
    }
  }, [detail, pdfAttachments, updateLocalAnnotations]);

  // Load PDF binary from Rust base64 IPC
  useEffect(() => {
    let cancelled = false;
    let activeTask: ReturnType<typeof getDocument> | null = null;

    async function loadPdf() {
      pageTextCacheRef.current.clear();
      pageViewportsRef.current.clear();
      pageCanvasesRef.current.clear();
      pendingZoomAnchorRef.current = null;
      if (renderCommitTimerRef.current !== null) {
        window.clearTimeout(renderCommitTimerRef.current);
        renderCommitTimerRef.current = null;
      }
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
        pendingZoomAnchorRef.current = null;
        if (renderCommitTimerRef.current !== null) {
          window.clearTimeout(renderCommitTimerRef.current);
          renderCommitTimerRef.current = null;
        }
        const containerWidth = scrollContainerRef.current?.clientWidth ?? 0;
        if (containerWidth > 200) {
          const fit = Number(
            clampScale(
              (containerWidth - 56) / vp1.width,
              INITIAL_FIT_MIN_SCALE,
              INITIAL_FIT_MAX_SCALE,
            ).toFixed(2),
          );
          scaleRef.current = fit;
          setScale(fit);
          setRenderScale(fit);
        } else {
          setRenderScale(scaleRef.current);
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
    return localAnnotations.filter(
      (a) => a.parentAttachmentKey === selectedAttachmentKey || !a.parentAttachmentKey,
    );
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

  // Precision jump to a specific highlight (used by Outline Sidebar & Notes tab)
  const jumpToAnnotation = useCallback(
    (ann: ZoteroAnnotation) => {
      const pageIdx = ann.position?.pageIndex ?? 0;
      const pageNum = Math.max(1, Math.min(numPages || pageIdx + 1, pageIdx + 1));
      setCurrentPage(pageNum);
      setViewMode("pdf");

      if (focusTimerRef.current) {
        window.clearTimeout(focusTimerRef.current);
      }
      setFocusedAnnKey(ann.key);
      focusTimerRef.current = window.setTimeout(() => {
        setFocusedAnnKey((curr) => (curr === ann.key ? null : curr));
      }, 1900);

      const scrollToExactRect = () => {
        const container = scrollContainerRef.current;
        const pageEl = pageElementsRef.current.get(pageNum);
        if (!container || !pageEl) return;

        const firstRect = ann.position?.rects?.[0];
        const vpInfo = pageViewportsRef.current.get(pageIdx);
        if (firstRect && vpInfo) {
          const [, vy1] = vpInfo.viewport.convertToViewportPoint(firstRect[0], firstRect[1]);
          const [, vy2] = vpInfo.viewport.convertToViewportPoint(firstRect[2], firstRect[3]);
          const rectTopInPage = Math.min(vy1, vy2);
          const containerRect = container.getBoundingClientRect();
          const pageRect = pageEl.getBoundingClientRect();
          const pageTopInScroll = container.scrollTop + (pageRect.top - containerRect.top);
          const targetTop = Math.max(
            0,
            pageTopInScroll + rectTopInPage - container.clientHeight * 0.28,
          );
          container.scrollTo({ top: targetTop, behavior: "smooth" });
        } else {
          pageEl.scrollIntoView({ behavior: "smooth", block: "start" });
        }
      };

      window.setTimeout(scrollToExactRect, 40);
      // Refine scroll once lazy IntersectionObserver renders viewport if page was offscreen
      window.setTimeout(scrollToExactRect, 260);
    },
    [numPages],
  );

  const commitRenderScaleNow = useCallback(() => {
    if (renderCommitTimerRef.current !== null) {
      window.clearTimeout(renderCommitTimerRef.current);
      renderCommitTimerRef.current = null;
    }
    setRenderScale(scaleRef.current);
  }, []);

  const applyZoom = useCallback(
    (
      nextRawScale: number,
      anchorClientX: number | null,
      anchorClientY: number | null,
      immediate: boolean,
    ) => {
      const prevScale = scaleRef.current;
      const nextScale = clampScale(nextRawScale);
      if (Math.abs(nextScale - prevScale) < 0.0005) {
        if (immediate) {
          if (renderCommitTimerRef.current !== null) {
            window.clearTimeout(renderCommitTimerRef.current);
            renderCommitTimerRef.current = null;
          }
          setRenderScale(nextScale);
        }
        return;
      }

      // Clear stale selection toolbar / in-progress marquee when zoom changes
      setSelectionDraft(null);
      if (boxDragRef.current?.active) {
        boxDragRef.current.pageEl.classList.remove("orion-box-selecting");
        boxDragRef.current = null;
        setLiveMarquee(null);
      }

      const container = scrollContainerRef.current;
      if (container && pageElementsRef.current.size > 0) {
        const cRect = container.getBoundingClientRect();
        const clientX =
          anchorClientX !== null && Number.isFinite(anchorClientX)
            ? anchorClientX
            : cRect.left + container.clientWidth / 2;
        const clientY =
          anchorClientY !== null && Number.isFinite(anchorClientY)
            ? anchorClientY
            : cRect.top + container.clientHeight / 2;

        const viewX = Math.max(0, Math.min(container.clientWidth, clientX - cRect.left));
        const viewY = Math.max(0, Math.min(container.clientHeight, clientY - cRect.top));

        let anchorPageNum = 1;
        let anchorEl: HTMLDivElement | null = null;
        let minDist = Number.POSITIVE_INFINITY;
        pageElementsRef.current.forEach((el, pageNum) => {
          const rect = el.getBoundingClientRect();
          const dist =
            clientY < rect.top
              ? rect.top - clientY
              : clientY > rect.bottom
                ? clientY - rect.bottom
                : 0;
          if (dist < minDist) {
            minDist = dist;
            anchorPageNum = pageNum;
            anchorEl = el;
          }
        });

        if (anchorEl) {
          const pRect = (anchorEl as HTMLDivElement).getBoundingClientRect();
          const normX = pRect.width > 0 ? (clientX - pRect.left) / pRect.width : 0.5;
          const normY = pRect.height > 0 ? (clientY - pRect.top) / pRect.height : 0.5;
          pendingZoomAnchorRef.current = {
            pageNum: anchorPageNum,
            normX,
            normY,
            viewX,
            viewY,
          };
        }
      }

      scaleRef.current = nextScale;
      setScale(nextScale);

      if (renderCommitTimerRef.current !== null) {
        window.clearTimeout(renderCommitTimerRef.current);
        renderCommitTimerRef.current = null;
      }

      if (immediate) {
        setRenderScale(nextScale);
      } else {
        renderCommitTimerRef.current = window.setTimeout(() => {
          renderCommitTimerRef.current = null;
          setRenderScale(scaleRef.current);
        }, ZOOM_RENDER_DEBOUNCE_MS);
      }
    },
    [],
  );

  // Restore pointer-anchored scroll position synchronously before browser paint
  useLayoutEffect(() => {
    const anchor = pendingZoomAnchorRef.current;
    if (!anchor) return;
    pendingZoomAnchorRef.current = null;

    const container = scrollContainerRef.current;
    const pageEl = pageElementsRef.current.get(anchor.pageNum);
    if (!container || !pageEl) return;

    const cRect = container.getBoundingClientRect();
    const pRect = pageEl.getBoundingClientRect();

    const pageLeftInScroll = container.scrollLeft + (pRect.left - cRect.left);
    const pageTopInScroll = container.scrollTop + (pRect.top - cRect.top);

    const targetContentX = pageLeftInScroll + anchor.normX * pRect.width;
    const targetContentY = pageTopInScroll + anchor.normY * pRect.height;

    const maxScrollLeft = Math.max(0, container.scrollWidth - container.clientWidth);
    const maxScrollTop = Math.max(0, container.scrollHeight - container.clientHeight);
    container.scrollLeft = Math.max(0, Math.min(maxScrollLeft, targetContentX - anchor.viewX));
    container.scrollTop = Math.max(0, Math.min(maxScrollTop, targetContentY - anchor.viewY));
  }, [scale]);

  const pdfScrollMounted = !loadingDetail && Boolean(detail) && viewMode === "pdf";

  // Measure scroll container geometry for DPR-grid-aligned page centering
  useLayoutEffect(() => {
    if (!pdfScrollMounted) return;
    const container = scrollContainerRef.current;
    if (!container) return;

    const syncLayout = () => {
      const rect = container.getBoundingClientRect();
      const nextWidth = container.clientWidth;
      const nextLeft = Math.round(rect.left);
      setContainerLayout((prev) =>
        prev.clientWidth === nextWidth && prev.rectLeft === nextLeft
          ? prev
          : { clientWidth: nextWidth, rectLeft: nextLeft },
      );
    };

    syncLayout();
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(syncLayout) : null;
    ro?.observe(container);
    window.addEventListener("resize", syncLayout);
    return () => {
      ro?.disconnect();
      window.removeEventListener("resize", syncLayout);
    };
  }, [pdfScrollMounted]);

  // Imperative { passive: false } Alt+MouseWheel & macOS trackpad pinch-to-zoom listeners
  useEffect(() => {
    if (!pdfScrollMounted) return;
    const container = scrollContainerRef.current;
    if (!container) return;

    const clearGestureWatchdog = () => {
      if (gestureStateRef.current.watchdogTimer !== null) {
        window.clearTimeout(gestureStateRef.current.watchdogTimer);
        gestureStateRef.current.watchdogTimer = null;
      }
    };

    const finishGesture = () => {
      clearGestureWatchdog();
      if (gestureStateRef.current.active) {
        gestureStateRef.current.active = false;
        gestureStateRef.current.lastEndAt = performance.now();
        commitRenderScaleNow();
      }
    };

    const armGestureWatchdog = () => {
      clearGestureWatchdog();
      gestureStateRef.current.watchdogTimer = window.setTimeout(() => {
        finishGesture();
      }, GESTURE_WATCHDOG_MS);
    };

    const onPointerMove = (e: PointerEvent) => {
      lastPointerRef.current = { x: e.clientX, y: e.clientY, inside: true };
    };

    const onPointerLeave = () => {
      lastPointerRef.current.inside = false;
    };

    const onWheel = (e: WheelEvent) => {
      const isAltZoom = e.altKey && !e.metaKey;
      const isCtrlPinchZoom = e.ctrlKey && !e.metaKey;
      if (!isAltZoom && !isCtrlPinchZoom) return;

      // Stop scrolling, native Alt+wheel behavior, and native browser/webview pinch zoom
      e.preventDefault();
      e.stopPropagation();

      if (!pdfDocRef.current) return;

      // De-duplicate macOS WKWebView dual emission (gesture* + synthetic ctrlKey wheel)
      if (
        isCtrlPinchZoom &&
        !isAltZoom &&
        (gestureStateRef.current.active ||
          performance.now() - gestureStateRef.current.lastEndAt < GESTURE_WHEEL_DEDUP_MS)
      ) {
        return;
      }

      if (e.deltaY === 0) return;

      let dy = e.deltaY;
      if (e.deltaMode === 1) {
        dy *= 16;
      } else if (e.deltaMode === 2) {
        dy *= container.clientHeight || 600;
      }

      const isTrackpadPinch = isCtrlPinchZoom && !isAltZoom && e.deltaMode === 0 && Math.abs(dy) < 40;
      const clampedDy = Math.max(-180, Math.min(180, dy));
      const sensitivity = isTrackpadPinch ? 0.008 : 0.0012;
      const exponent = Math.max(-0.35, Math.min(0.35, -clampedDy * sensitivity));
      const nextScale = clampScale(scaleRef.current * Math.exp(exponent));

      applyZoom(nextScale, e.clientX, e.clientY, false);
    };

    const onGestureStart = (rawEvent: Event) => {
      const e = rawEvent as WebKitGestureEvent;
      e.preventDefault();
      e.stopPropagation();
      if (!pdfDocRef.current) return;

      gestureStateRef.current.active = true;
      gestureStateRef.current.startScale = scaleRef.current;
      armGestureWatchdog();
    };

    const onGestureChange = (rawEvent: Event) => {
      const e = rawEvent as WebKitGestureEvent;
      e.preventDefault();
      e.stopPropagation();
      if (!pdfDocRef.current) return;

      if (!gestureStateRef.current.active) {
        gestureStateRef.current.active = true;
        gestureStateRef.current.startScale = scaleRef.current;
      }
      armGestureWatchdog();

      const gestureRatio = Number.isFinite(e.scale) && e.scale > 0 ? e.scale : 1;
      const nextScale = clampScale(gestureStateRef.current.startScale * gestureRatio);

      const hasEventCoords =
        typeof e.clientX === "number" &&
        typeof e.clientY === "number" &&
        Number.isFinite(e.clientX) &&
        Number.isFinite(e.clientY) &&
        (e.clientX !== 0 || e.clientY !== 0);

      const anchorX = hasEventCoords
        ? e.clientX!
        : lastPointerRef.current.inside
          ? lastPointerRef.current.x
          : null;
      const anchorY = hasEventCoords
        ? e.clientY!
        : lastPointerRef.current.inside
          ? lastPointerRef.current.y
          : null;

      applyZoom(nextScale, anchorX, anchorY, false);
    };

    const onGestureEnd = (rawEvent: Event) => {
      const e = rawEvent as WebKitGestureEvent;
      e.preventDefault();
      e.stopPropagation();
      finishGesture();
    };

    const onWindowBlur = () => {
      finishGesture();
    };

    container.addEventListener("pointermove", onPointerMove, { passive: true });
    container.addEventListener("pointerleave", onPointerLeave, { passive: true });
    container.addEventListener("wheel", onWheel, { passive: false });
    container.addEventListener("gesturestart", onGestureStart, { passive: false });
    container.addEventListener("gesturechange", onGestureChange, { passive: false });
    container.addEventListener("gestureend", onGestureEnd, { passive: false });
    window.addEventListener("blur", onWindowBlur);

    return () => {
      clearGestureWatchdog();
      if (gestureStateRef.current.active) {
        gestureStateRef.current.active = false;
        gestureStateRef.current.lastEndAt = performance.now();
      }
      container.removeEventListener("pointermove", onPointerMove);
      container.removeEventListener("pointerleave", onPointerLeave);
      container.removeEventListener("wheel", onWheel);
      container.removeEventListener("gesturestart", onGestureStart);
      container.removeEventListener("gesturechange", onGestureChange);
      container.removeEventListener("gestureend", onGestureEnd);
      window.removeEventListener("blur", onWindowBlur);
    };
  }, [pdfScrollMounted, applyZoom, commitRenderScaleNow]);

  useEffect(() => {
    return () => {
      if (renderCommitTimerRef.current !== null) {
        window.clearTimeout(renderCommitTimerRef.current);
        renderCommitTimerRef.current = null;
      }
      if (gestureStateRef.current.watchdogTimer !== null) {
        window.clearTimeout(gestureStateRef.current.watchdogTimer);
        gestureStateRef.current.watchdogTimer = null;
      }
    };
  }, []);

  const handleFitWidth = useCallback(() => {
    const containerWidth = scrollContainerRef.current?.clientWidth ?? 0;
    if (containerWidth > 200 && basePageWidth > 0) {
      const fit = Number(
        clampScale((containerWidth - 56) / basePageWidth, MIN_SCALE, FIT_WIDTH_MAX_SCALE).toFixed(
          2,
        ),
      );
      applyZoom(fit, null, null, true);
    }
  }, [basePageWidth, applyZoom]);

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
        showToast(tr("未找到「{q}」", 'No matches for "{q}"', { q: pdfSearchQuery }));
      }
    } finally {
      setSearchingPdf(false);
    }
  }

  // =========================================================================
  // Req 6: Direct Mouse Drag Box-Selection (NO extra button!) + Text Selection
  // =========================================================================
  const handlePdfPointerDown = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    const rawTarget = e.target as HTMLElement | null;
    if (!rawTarget) return;

    // Ignore interactive controls inside page or floating toolbar
    if (
      rawTarget.closest("button, input, textarea, select, [data-floating-toolbar='true']")
    ) {
      return;
    }

    const pageEl = rawTarget.closest<HTMLElement>(".orion-pdf-page");
    if (!pageEl) {
      setSelectionDraft(null);
      return;
    }

    const onText = isDirectTextSpanTarget(rawTarget);
    const forceBox = e.altKey;

    if (onText && !forceBox) {
      // Standard text selection path: let browser select text naturally
      setSelectionDraft(null);
      return;
    }

    // Arm direct box-selection on non-text/figure/margin areas (or Alt+Drag anywhere)
    const pageIndex = Number(pageEl.dataset.pageIndex ?? "-1");
    if (pageIndex < 0) return;

    e.preventDefault();
    window.getSelection()?.removeAllRanges();
    setSelectionDraft(null);

    const pageRect = pageEl.getBoundingClientRect();
    const startX = Math.max(0, Math.min(pageRect.width, e.clientX - pageRect.left));
    const startY = Math.max(0, Math.min(pageRect.height, e.clientY - pageRect.top));

    boxDragRef.current = {
      active: true,
      dragging: false,
      pageIndex,
      pageEl,
      startClientX: e.clientX,
      startClientY: e.clientY,
      startX,
      startY,
      currX: startX,
      currY: startY,
    };
  }, []);

  useEffect(() => {
    function handleWindowPointerMove(e: PointerEvent) {
      const drag = boxDragRef.current;
      if (!drag || !drag.active) return;

      const dist = Math.hypot(e.clientX - drag.startClientX, e.clientY - drag.startClientY);
      if (!drag.dragging) {
        if (dist < 6) return;
        drag.dragging = true;
        drag.pageEl.classList.add("orion-box-selecting");
        window.getSelection()?.removeAllRanges();
      }

      // Gentle edge auto-scroll when dragging near top/bottom of scroll container
      const container = scrollContainerRef.current;
      if (container) {
        const cRect = container.getBoundingClientRect();
        if (e.clientY < cRect.top + 44) {
          container.scrollTop -= 12;
        } else if (e.clientY > cRect.bottom - 44) {
          container.scrollTop += 12;
        }
      }

      const pageRect = drag.pageEl.getBoundingClientRect();
      drag.currX = Math.max(0, Math.min(pageRect.width, e.clientX - pageRect.left));
      drag.currY = Math.max(0, Math.min(pageRect.height, e.clientY - pageRect.top));

      const left = Math.min(drag.startX, drag.currX);
      const top = Math.min(drag.startY, drag.currY);
      const width = Math.abs(drag.currX - drag.startX);
      const height = Math.abs(drag.currY - drag.startY);

      setLiveMarquee({
        pageIndex: drag.pageIndex,
        left,
        top,
        width,
        height,
      });
    }

    function finishBoxDrag() {
      const drag = boxDragRef.current;
      if (!drag || !drag.active) return;
      boxDragRef.current = null;
      drag.pageEl.classList.remove("orion-box-selecting");
      setLiveMarquee(null);

      if (!drag.dragging) return;

      suppressNextClickRef.current = true;
      window.requestAnimationFrame(() => {
        suppressNextClickRef.current = false;
      });

      const left = Math.min(drag.startX, drag.currX);
      const top = Math.min(drag.startY, drag.currY);
      const width = Math.abs(drag.currX - drag.startX);
      const height = Math.abs(drag.currY - drag.startY);

      if (width < 16 || height < 16) return;

      const pageRect = drag.pageEl.getBoundingClientRect();
      const canvas = pageCanvasesRef.current.get(drag.pageIndex);
      const vpInfo = pageViewportsRef.current.get(drag.pageIndex);
      if (!canvas || !vpInfo) return;

      const boxCss: CssBox = {
        pageIndex: drag.pageIndex,
        left,
        top,
        width,
        height,
      };
      const cropped = cropCanvasRegion(canvas, pageRect.width, pageRect.height, boxCss);
      if (!cropped) return;

      const extractedText = extractTextInCssBox(drag.pageEl, boxCss);
      const [px1, py1] = vpInfo.viewport.convertToPdfPoint(left, top + height);
      const [px2, py2] = vpInfo.viewport.convertToPdfPoint(left + width, top);
      const pdfRect: [number, number, number, number] = [
        Number(Math.min(px1, px2).toFixed(2)),
        Number(Math.min(py1, py2).toFixed(2)),
        Number(Math.max(px1, px2).toFixed(2)),
        Number(Math.max(py1, py2).toFixed(2)),
      ];

      const boxTopClient = pageRect.top + top;
      const boxBottomClient = pageRect.top + top + height;
      const boxCenterX = pageRect.left + left + width / 2;
      const placeBottom = boxTopClient < 240 && boxBottomClient < window.innerHeight - 190;

      setSelectionDraft({
        kind: "region",
        pageIndex: drag.pageIndex,
        pageHeightPt: vpInfo.heightPt,
        text: extractedText,
        rects: [pdfRect],
        imageDataUrl: cropped.dataUrl,
        imageWidthPx: cropped.widthPx,
        imageHeightPx: cropped.heightPx,
        boxCss,
        anchorX: Math.min(window.innerWidth - 190, Math.max(190, boxCenterX)),
        anchorY: placeBottom
          ? Math.min(window.innerHeight - 24, boxBottomClient + 12)
          : Math.max(68, boxTopClient - 12),
        placement: placeBottom ? "bottom" : "top",
      });
      setHighlightComment("");
    }

    window.addEventListener("pointermove", handleWindowPointerMove);
    window.addEventListener("pointerup", finishBoxDrag);
    window.addEventListener("pointercancel", finishBoxDrag);
    return () => {
      window.removeEventListener("pointermove", handleWindowPointerMove);
      window.removeEventListener("pointerup", finishBoxDrag);
      window.removeEventListener("pointercancel", finishBoxDrag);
    };
  }, []);

  // Dismiss floating selection toolbar on Escape
  useEffect(() => {
    if (!selectionDraft) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setSelectionDraft(null);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [selectionDraft]);

  // Handle text selection inside PDF pages -> compute PDF bottom-left rects
  const handlePdfMouseUp = useCallback(() => {
    if (boxDragRef.current?.dragging) return;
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
    const placeBottom = bounding.top < 175 && bounding.bottom < window.innerHeight - 150;

    setSelectionDraft({
      kind: "text",
      pageIndex,
      pageHeightPt: vpInfo.heightPt,
      text,
      rects: mergeLineRects(pdfRects),
      anchorX: Math.min(
        window.innerWidth - 185,
        Math.max(185, bounding.left + bounding.width / 2),
      ),
      anchorY: placeBottom
        ? Math.min(window.innerHeight - 24, bounding.bottom + 12)
        : Math.max(68, bounding.top - 12),
      placement: placeBottom ? "bottom" : "top",
    });
    setHighlightComment("");
  }, []);

  async function handleCreateHighlight(colorHex: string) {
    if (!detail || !selectedAttachmentKey || !selectionDraft) return;
    setSavingAnnotation(true);
    try {
      const isRegion = selectionDraft.kind === "region";
      const created = await zoteroCreateAnnotation({
        parentItemKey: detail.summary.key,
        parentAttachmentKey: selectedAttachmentKey,
        annotationType: isRegion ? "image" : "highlight",
        text: selectionDraft.text.trim() || null,
        comment: highlightComment.trim() || null,
        color: colorHex,
        pageLabel: String(selectionDraft.pageIndex + 1),
        pageHeightPt: selectionDraft.pageHeightPt,
        position: {
          pageIndex: selectionDraft.pageIndex,
          rects: selectionDraft.rects,
        },
      });
      updateLocalAnnotations((prev) =>
        [...prev, created].sort((a, b) => a.sortIndex.localeCompare(b.sortIndex)),
      );
      setSelectionDraft(null);
      window.getSelection()?.removeAllRanges();
      showToast(
        created.syncStatus === "pending"
          ? tr("已添加高亮（待写回 Zotero）", "Highlight added (pending sync to Zotero)")
          : tr("已写入 Zotero 高亮", "Highlight saved to Zotero"),
      );
      await onZoteroMutated();
    } catch (err) {
      showToast(
        tr("保存高亮失败：{err}", "Failed to save highlight: {err}", {
          err: err instanceof Error ? err.message : String(err),
        }),
      );
    } finally {
      setSavingAnnotation(false);
    }
  }

  async function handleSaveSelectionAsIdea() {
    if (!detail || !selectionDraft) return;
    setSavingIdeaClip(true);
    try {
      const pageNum = selectionDraft.pageIndex + 1;
      let imagePath = "";

      if (selectionDraft.kind === "region" && selectionDraft.imageDataUrl) {
        if (isTauriRuntime()) {
          const saved = await zoteroSaveClipImage({
            imageBase64: selectionDraft.imageDataUrl,
            prefix: `idea_p${pageNum}`,
          });
          imagePath = saved.filePath;
        }
      }

      const isRegion = selectionDraft.kind === "region";
      const titlePrefix = isRegion
        ? tr("图解摘录 (P.{p})", "Figure Excerpt (p.{p})", { p: pageNum })
        : tr("精读摘录 (P.{p})", "Reading Excerpt (p.{p})", { p: pageNum });
      const contentLines: string[] = [];
      if (selectionDraft.text.trim()) {
        contentLines.push(`> ${selectionDraft.text.trim()}`);
      }
      contentLines.push(
        tr("来源：{title}{year} · 第 {p} 页", "Source: {title}{year} · Page {p}", {
          title: detail.summary.title,
          year: detail.summary.year ? ` (${detail.summary.year})` : "",
          p: pageNum,
        }),
      );

      window.dispatchEvent(
        new CustomEvent("orion:open-quick-idea", {
          detail: {
            title: `${titlePrefix} · ${detail.summary.title.slice(0, 42)}`,
            content: contentLines.join("\n\n"),
            researchLine: detail.summary.tags[0] || "",
            tags: [
              isRegion ? tr("PDF 框选", "PDF Clip") : tr("Zotero 摘录", "Zotero Excerpt"),
              ...detail.summary.tags.slice(0, 2),
            ],
            source: tr("Zotero 伴读", "Zotero Reader"),
            linkedZoteroKey: detail.summary.key,
            imagePath,
          },
        }),
      );

      setSelectionDraft(null);
      window.getSelection()?.removeAllRanges();
    } catch (err) {
      showToast(
        tr("转存 Idea 失败：{err}", "Failed to save to Idea: {err}", {
          err: err instanceof Error ? err.message : String(err),
        }),
      );
    } finally {
      setSavingIdeaClip(false);
    }
  }

  async function handleCopySelectionImage() {
    if (!selectionDraft?.imageDataUrl) return;
    try {
      const res = await fetch(selectionDraft.imageDataUrl);
      const blob = await res.blob();
      if (typeof ClipboardItem !== "undefined" && navigator.clipboard?.write) {
        await navigator.clipboard.write([new ClipboardItem({ [blob.type]: blob })]);
        showToast(tr("已复制框选图片", "Snapshot copied to clipboard"));
      } else {
        showToast(tr("当前环境不支持复制图片", "Image copy is not supported in this environment"));
      }
    } catch {
      showToast(tr("复制图片失败", "Failed to copy snapshot"));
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
        color: editingColor,
      });
      updateLocalAnnotations((prev) =>
        prev.map((a) => (a.key === updated.key ? updated : a)),
      );
      setActiveAnnotation(updated);
      showToast(tr("已保存批注", "Annotation saved"));
      await onZoteroMutated();
    } catch (err) {
      showToast(
        tr("更新批注失败：{err}", "Failed to update annotation: {err}", {
          err: err instanceof Error ? err.message : String(err),
        }),
      );
    } finally {
      setUpdatingAnn(false);
    }
  }

  const handleDeleteAnnotation = useCallback(
    async (ann: ZoteroAnnotation) => {
      if (!detail) return;
      setDeletingAnnKey(ann.key);
      try {
        const res = await zoteroDeleteAnnotation({
          key: ann.key,
          parentItemKey: detail.summary.key,
          pendingWriteId: ann.pendingWriteId,
        });
        updateLocalAnnotations((prev) => prev.filter((a) => a.key !== ann.key));
        setActiveAnnotation((curr) => (curr?.key === ann.key ? null : curr));
        if (res.mode === "queued") {
          showToast(tr("已删除高亮（待写回 Zotero 同步）", "Highlight deleted (pending sync to Zotero)"));
        } else if (res.mode === "cancelled_pending") {
          showToast(tr("已删除高亮", "Highlight deleted"));
        } else {
          showToast(tr("已从 Zotero 删除高亮", "Highlight deleted from Zotero"));
        }
        await onZoteroMutated();
      } catch (err) {
        showToast(
          tr("删除高亮失败：{err}", "Failed to delete highlight: {err}", {
            err: err instanceof Error ? err.message : String(err),
          }),
        );
      } finally {
        setDeletingAnnKey((curr) => (curr === ann.key ? null : curr));
      }
    },
    [detail, onZoteroMutated, showToast, tr, updateLocalAnnotations],
  );

  async function handleCancelPendingWrite(pendingId: string) {
    try {
      await zoteroDeletePendingWrite(pendingId);
      updateLocalAnnotations((prev) => prev.filter((a) => a.pendingWriteId !== pendingId));
      setLocalNotes((prev) => prev.filter((n) => n.pendingWriteId !== pendingId));
      if (activeAnnotation?.pendingWriteId === pendingId) {
        setActiveAnnotation(null);
      }
      showToast(tr("已撤销待写回记录", "Pending change cancelled"));
      await onZoteroMutated();
    } catch (err) {
      showToast(
        tr("撤销失败：{err}", "Failed to cancel: {err}", {
          err: err instanceof Error ? err.message : String(err),
        }),
      );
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
        title: newNoteTitle.trim() || tr("伴读笔记", "Reading Note"),
        contentMarkdownOrHtml: html,
        isHtml: true,
        tags: ["Orion-Studio"],
      });
      setLocalNotes((prev) => [created, ...prev]);
      setNewNoteTitle("");
      setNewNoteBody("");
      showToast(
        created.syncStatus === "pending"
          ? tr("已加入写回队列", "Queued for Zotero sync")
          : tr("已写入 Zotero 笔记", "Note saved to Zotero"),
      );
      await onZoteroMutated();
    } catch (err) {
      showToast(
        tr("创建笔记失败：{err}", "Failed to create note: {err}", {
          err: err instanceof Error ? err.message : String(err),
        }),
      );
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

  const registerPageCanvas = useCallback(
    (pageIdx: number, canvas: HTMLCanvasElement | null) => {
      if (canvas) pageCanvasesRef.current.set(pageIdx, canvas);
      else pageCanvasesRef.current.delete(pageIdx);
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
    if (suppressNextClickRef.current) return;
    setActiveAnnotation(ann);
    setEditingComment(ann.comment ?? "");
    setEditingColor(ann.color || ZOTERO_COLORS[0].hex);
  }, []);

  // Respond to Outline Sidebar external jump / edit / delete requests
  const lastJumpNonceRef = useRef<number>(0);
  useEffect(() => {
    if (!jumpToAnnotationRequest || jumpToAnnotationRequest.nonce === lastJumpNonceRef.current) {
      return;
    }
    lastJumpNonceRef.current = jumpToAnnotationRequest.nonce;
    const ann = localAnnotations.find((a) => a.key === jumpToAnnotationRequest.key);
    if (ann) jumpToAnnotation(ann);
  }, [jumpToAnnotationRequest, localAnnotations, jumpToAnnotation]);

  const lastEditNonceRef = useRef<number>(0);
  useEffect(() => {
    if (!editAnnotationRequest || editAnnotationRequest.nonce === lastEditNonceRef.current) {
      return;
    }
    lastEditNonceRef.current = editAnnotationRequest.nonce;
    const ann = localAnnotations.find((a) => a.key === editAnnotationRequest.key);
    if (ann) handleSelectAnnotation(ann);
  }, [editAnnotationRequest, localAnnotations, handleSelectAnnotation]);

  const lastDeleteNonceRef = useRef<number>(0);
  useEffect(() => {
    if (!deleteAnnotationRequest || deleteAnnotationRequest.nonce === lastDeleteNonceRef.current) {
      return;
    }
    lastDeleteNonceRef.current = deleteAnnotationRequest.nonce;
    const ann = localAnnotations.find((a) => a.key === deleteAnnotationRequest.key);
    if (ann) void handleDeleteAnnotation(ann);
  }, [deleteAnnotationRequest, localAnnotations, handleDeleteAnnotation]);

  if (loadingDetail) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-4 bg-[var(--bg-canvas)] px-8">
        <div className="h-[420px] w-[320px] animate-pulse rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)]/80 shadow-md" />
        <div className="flex items-center gap-2 text-xs text-[var(--text-muted)]">
          <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--accent)]" />
          {tr("加载文献...", "Loading paper...")}
        </div>
      </div>
    );
  }

  if (!detail) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center bg-[var(--bg-canvas)] px-8 text-center">
        <BookOpen className="mb-3 h-9 w-9 text-[var(--text-muted)]/35" />
        <div className="text-sm font-medium text-[var(--text-primary)]">
          {tr("从左侧选择一篇文献开始阅读", "Select a paper from the library to start reading")}
        </div>
      </div>
    );
  }

  const totalMetaCount = localAnnotations.length + localNotes.length;

  return (
    <section className="relative flex min-w-0 flex-1 flex-col bg-[var(--bg-canvas)]">
      {/* Top Reader Toolbar */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2">
        {/* Left: View toggle with spring pill + Attachment selector */}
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
                <ActivePill
                  layoutId="zotero-pdf-mode"
                  className="pointer-events-none absolute inset-0 rounded-md bg-[var(--bg-elevated)] shadow-xs"
                />
              )}
              <FileText className="relative z-10 h-3.5 w-3.5" />
              <span className="relative z-10">{tr("PDF 原文", "PDF")}</span>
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
                <ActivePill
                  layoutId="zotero-pdf-mode"
                  className="pointer-events-none absolute inset-0 rounded-md bg-[var(--bg-elevated)] shadow-xs"
                />
              )}
              <Highlighter className="relative z-10 h-3.5 w-3.5" />
              <span className="relative z-10 inline-flex items-center gap-1">
                {tr("批注与笔记", "Annotations & Notes")} (<AnimatedNumber value={totalMetaCount} />)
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
                title={tr("上一页", "Previous page")}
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
                title={tr("下一页", "Next page")}
                className="p-1 text-[var(--text-secondary)] hover:text-[var(--text-primary)] disabled:opacity-35"
              >
                <ChevronRight className="h-3.5 w-3.5" />
              </button>
            </div>

            {/* Zoom Controls */}
            <div className="flex items-center rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-1">
              <button
                type="button"
                disabled={scale <= MIN_SCALE + 0.001}
                onClick={() =>
                  applyZoom(
                    Number(clampScale(scaleRef.current - TOOLBAR_ZOOM_STEP).toFixed(2)),
                    null,
                    null,
                    true,
                  )
                }
                title={tr("缩小 (Alt + 滚轮 / 双指捏合)", "Zoom out (Alt + Wheel / Pinch)")}
                className="p-1 text-[var(--text-secondary)] hover:text-[var(--text-primary)] disabled:opacity-35"
              >
                <ZoomOut className="h-3.5 w-3.5" />
              </button>
              <span
                title={tr("Alt + 滚轮或触控板双指捏合缩放", "Zoom with Alt + Wheel or trackpad pinch")}
                className="w-11 text-center text-[11px] tabular-nums text-[var(--text-primary)]"
              >
                {Math.round(scale * 100)}%
              </span>
              <button
                type="button"
                disabled={scale >= MAX_SCALE - 0.001}
                onClick={() =>
                  applyZoom(
                    Number(clampScale(scaleRef.current + TOOLBAR_ZOOM_STEP).toFixed(2)),
                    null,
                    null,
                    true,
                  )
                }
                title={tr("放大 (Alt + 滚轮 / 双指捏合)", "Zoom in (Alt + Wheel / Pinch)")}
                className="p-1 text-[var(--text-secondary)] hover:text-[var(--text-primary)] disabled:opacity-35"
              >
                <ZoomIn className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={handleFitWidth}
                title={tr("适合宽度", "Fit width")}
                className="border-l border-[var(--border-subtle)] px-1.5 py-1 text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              >
                <Maximize2 className="h-3 w-3" />
              </button>
            </div>

            {/* Search toggle */}
            <button
              type="button"
              onClick={() => setSearchOpen((v) => !v)}
              title={tr("页内搜索", "Find in PDF")}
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
            placeholder={tr("搜索 PDF 关键词...", "Search in PDF...")}
            className="h-7 flex-1 bg-transparent text-xs text-[var(--text-primary)] outline-none"
          />
          {matchedPages.length > 0 && (
            <div className="flex items-center gap-1 text-[11px] tabular-nums text-[var(--text-muted)]">
              <span>
                {matchCursor + 1}/{matchedPages.length} (
                {tr("P.{p}", "p.{p}", { p: matchedPages[matchCursor] })})
              </span>
              <button
                type="button"
                onClick={() => {
                  const next = (matchCursor - 1 + matchedPages.length) % matchedPages.length;
                  setMatchCursor(next);
                  jumpToPage(matchedPages[next]);
                }}
                title={tr("上一处匹配", "Previous match")}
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
                title={tr("下一处匹配", "Next match")}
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
            {searchingPdf ? tr("搜索中...", "Searching...") : tr("查找", "Find")}
          </button>
          <button
            type="button"
            onClick={() => setSearchOpen(false)}
            title={tr("关闭搜索", "Close search")}
            className="p-1 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {/* Animated Toast Notification */}
      <AnimatePresence>
        {toastMsg && (
          <motion.div
            initial={{ opacity: 0, y: -10, scale: 0.96 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: -8, scale: 0.96 }}
            transition={SPRING_SNAPPY}
            className="orion-glass-surface pointer-events-none absolute top-14 left-1/2 z-40 -translate-x-1/2 rounded-full border-emerald-500/40 px-3.5 py-1.5 text-xs font-medium text-[var(--emerald,#10b981)]"
          >
            {toastMsg}
          </motion.div>
        )}
      </AnimatePresence>

      {/* MAIN VIEW AREA */}
      {viewMode === "pdf" ? (
        <div
          ref={scrollContainerRef}
          onScroll={handleScroll}
          onPointerDown={handlePdfPointerDown}
          onMouseUp={handlePdfMouseUp}
          className="relative flex-1 overflow-auto bg-[var(--bg-canvas)]"
        >
          {pdfLoading ? (
            <div className="mx-auto flex flex-col items-center gap-5 px-4 py-7">
              <div
                style={{
                  width: `${Math.min(680, Math.round(basePageWidth * scale))}px`,
                  height: `${Math.min(860, Math.round(basePageHeight * scale))}px`,
                }}
                className="flex flex-col items-center justify-center gap-2.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)]/80 shadow-md"
              >
                <Loader2 className="h-5 w-5 animate-spin text-[var(--accent)]" />
                <span className="text-xs text-[var(--text-muted)]">
                  {tr("正在打开 PDF...", "Opening PDF...")}
                </span>
              </div>
            </div>
          ) : pdfError ? (
            <div className="mx-auto mt-16 max-w-md rounded-xl border border-red-500/35 bg-red-500/10 p-5 text-center">
              <AlertCircle className="mx-auto mb-2 h-6 w-6 text-[var(--danger,#ef4444)]" />
              <div className="text-xs font-semibold text-[var(--text-primary)]">
                {tr("无法读取 PDF 附件", "Unable to open PDF attachment")}
              </div>
              <p className="mt-1 text-xs text-[var(--text-muted)]">{pdfError}</p>
              <button
                type="button"
                onClick={() => setViewMode("notes")}
                className="mt-3 rounded-lg bg-[var(--accent)] px-3.5 py-1.5 text-xs font-medium text-white"
              >
                {tr("查看批注与笔记", "View Annotations & Notes")}
              </button>
            </div>
          ) : !pdfDoc ? (
            <div className="mx-auto mt-16 max-w-md rounded-xl border border-dashed border-[var(--border-subtle)] bg-[var(--bg-surface)] p-6 text-center">
              <FileText className="mx-auto mb-2 h-7 w-7 text-[var(--text-muted)]/50" />
              <div className="text-xs font-semibold text-[var(--text-primary)]">
                {tr("暂无本地 PDF 附件", "No local PDF attachment")}
              </div>
              <button
                type="button"
                onClick={() => setViewMode("notes")}
                className="mt-3 rounded-lg bg-[var(--accent)] px-3.5 py-1.5 text-xs font-medium text-white"
              >
                {tr("查看摘要与笔记", "View Abstract & Notes")}
              </button>
            </div>
          ) : (
            /* Plain non-transformed container (no ancestor scale/transform layer) with w-max so zoomed pages never clip on the left */
            <div
              key={selectedAttachmentKey ?? "pdf-empty"}
              className="flex w-max min-w-full flex-col items-start gap-5 px-4 py-5"
            >
              {Array.from({ length: numPages }, (_, idx) => {
                const pageNum = idx + 1;
                const pageMarquee =
                  liveMarquee && liveMarquee.pageIndex === idx ? liveMarquee : null;
                const pageDraftBox =
                  selectionDraft?.kind === "region" &&
                  selectionDraft.boxCss &&
                  selectionDraft.boxCss.pageIndex === idx
                    ? selectionDraft.boxCss
                    : null;

                return (
                  <PdfPageCanvas
                    key={`${selectedAttachmentKey}-${pageNum}`}
                    pdfDoc={pdfDoc}
                    pageNumber={pageNum}
                    scale={scale}
                    renderScale={renderScale}
                    dpr={dpr}
                    viewportContentWidth={Math.max(0, containerLayout.clientWidth - SCROLL_PAD_X * 2)}
                    containerRectLeft={containerLayout.rectLeft}
                    fallbackWidth={basePageWidth}
                    fallbackHeight={basePageHeight}
                    annotations={annotationsByPage.get(idx)}
                    focusedAnnotationKey={focusedAnnKey}
                    isSearchHit={matchedPages.includes(pageNum)}
                    activeMarquee={pageMarquee}
                    selectedRegionBox={pageDraftBox}
                    registerContainer={registerPageContainer}
                    registerCanvas={registerPageCanvas}
                    registerViewport={registerPageViewport}
                    onSelectAnnotation={handleSelectAnnotation}
                  />
                );
              })}
            </div>
          )}
        </div>
      ) : (
        /* ANNOTATIONS & NOTES VIEW */
        <div className="flex-1 overflow-y-auto px-5 py-5">
          <div className="mx-auto max-w-3xl space-y-5">
            {/* Metadata Card */}
            <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
              <h2 className="text-base font-bold leading-snug text-[var(--text-primary)]">
                {detail.summary.title}
              </h2>
              <p className="mt-1 text-xs text-[var(--text-muted)]">
                {detail.summary.authors.join(", ") || tr("未知作者", "Unknown Author")}
                {detail.summary.year ? ` · ${detail.summary.year}` : ""}
                {detail.summary.venue ? ` · ${detail.summary.venue}` : ""}
              </p>
              {detail.summary.abstractNote && (
                <div className="mt-3 space-y-2.5 border-t border-[var(--border-subtle)] pt-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="flex items-center gap-1.5 text-[11.5px] font-semibold text-[var(--text-primary)]">
                      <FileText className="h-3.5 w-3.5 text-[var(--accent)]" />
                      {tr("摘要", "Abstract")}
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
                          {tr("翻译中...", "Translating...")}
                        </>
                      ) : (
                        <>
                          <Languages className="h-3 w-3" />
                          {abstractZhCache[detail.summary.key]
                            ? tr("重新翻译", "Retranslate")
                            : tr("译为中文", "Translate to Chinese")}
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
                        <span>{abstractTranslateErr.message}</span>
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
                          <span>{tr("中文摘要", "Chinese Abstract")}</span>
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
                                {tr("已复制", "Copied")}
                              </>
                            ) : (
                              <>
                                <Copy className="h-3 w-3" />
                                {tr("复制", "Copy")}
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
                            {tr("重译", "Retranslate")}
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
                      {tr("原文链接", "Open URL")}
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
                {tr("新建 Zotero 子笔记", "New Zotero Note")}
              </div>
              <input
                value={newNoteTitle}
                onChange={(e) => setNewNoteTitle(e.target.value)}
                placeholder={tr("笔记标题", "Note title")}
                className="h-8 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
              />
              <textarea
                rows={3}
                value={newNoteBody}
                onChange={(e) => setNewNoteBody(e.target.value)}
                placeholder={tr("输入笔记内容（支持 Markdown）...", "Write a note (Markdown supported)...")}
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
                  {tr("保存笔记", "Save Note")}
                </button>
              </div>
            </form>

            {/* Annotations List */}
            <div className="space-y-2.5">
              <h3 className="flex items-center gap-1.5 text-xs font-semibold text-[var(--text-secondary)]">
                <Highlighter className="h-3.5 w-3.5 text-amber-400" />
                {tr("高亮与批注 ({n})", "Highlights & Annotations ({n})", {
                  n: localAnnotations.length,
                })}
              </h3>
              {localAnnotations.length === 0 ? (
                <div className="rounded-xl border border-dashed border-[var(--border-subtle)] py-6 text-center text-xs text-[var(--text-muted)]">
                  {tr("暂无高亮批注", "No highlights or annotations yet")}
                </div>
              ) : (
                localAnnotations.map((ann) => {
                  const badge = getSyncBadge(ann.syncStatus, tr);
                  const isDeleting = deletingAnnKey === ann.key;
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
                            onClick={() => jumpToAnnotation(ann)}
                            className="rounded bg-[var(--bg-elevated)] px-2 py-0.5 text-[11px] font-medium tabular-nums text-[var(--accent)] hover:underline"
                          >
                            {tr("P.{p}", "p.{p}", {
                              p: ann.pageLabel || (ann.position?.pageIndex ?? 0) + 1,
                            })}
                          </button>
                          {ann.annotationType === "image" && (
                            <span className="inline-flex items-center gap-0.5 rounded bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[10px] text-[var(--text-secondary)]">
                              <Crop className="h-2.5 w-2.5" />
                              {tr("框选", "Area")}
                            </span>
                          )}
                          <span
                            className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${badge.cls}`}
                          >
                            {badge.shortLabel}
                          </span>
                        </div>
                        <div className="flex items-center gap-1">
                          {ann.text && (
                            <button
                              type="button"
                              onClick={() =>
                                onAskCodex({
                                  kind: "text",
                                  text: ann.text!,
                                  page: (ann.position?.pageIndex ?? 0) + 1,
                                })
                              }
                              className="rounded-md px-2 py-0.5 text-[11px] text-[var(--accent)] hover:bg-[var(--accent-soft)]"
                            >
                              {tr("问 AI", "Ask AI")}
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => handleSelectAnnotation(ann)}
                            className="rounded-md px-2 py-0.5 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                          >
                            {tr("编辑", "Edit")}
                          </button>
                          <button
                            type="button"
                            disabled={isDeleting}
                            onClick={() => void handleDeleteAnnotation(ann)}
                            title={tr("删除高亮", "Delete highlight")}
                            className="rounded-md p-1 text-[var(--text-muted)] hover:bg-red-500/10 hover:text-[var(--danger,#ef4444)] disabled:opacity-45"
                          >
                            {isDeleting ? (
                              <Loader2 className="h-3.5 w-3.5 animate-spin" />
                            ) : (
                              <Trash2 className="h-3.5 w-3.5" />
                            )}
                          </button>
                        </div>
                      </div>
                      {ann.text && (
                        <blockquote className="mt-2 text-xs leading-relaxed text-[var(--text-primary)]">
                          {tr("“{text}”", '"{text}"', { text: ann.text })}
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
                {tr("Zotero 子笔记 ({n})", "Zotero Notes ({n})", { n: localNotes.length })}
              </h3>
              {localNotes.length === 0 ? (
                <div className="rounded-xl border border-dashed border-[var(--border-subtle)] py-6 text-center text-xs text-[var(--text-muted)]">
                  {tr("暂无子笔记", "No child notes yet")}
                </div>
              ) : (
                localNotes.map((note) => {
                  const badge = getSyncBadge(note.syncStatus, tr);
                  return (
                    <div
                      key={note.key}
                      className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4"
                    >
                      <div className="mb-2 flex items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                          <span className="text-xs font-semibold text-[var(--text-primary)]">
                            {note.title || tr("Zotero 笔记", "Zotero Note")}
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
                            {tr("撤销", "Cancel")}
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
                  {tr("待写回队列 ({n})", "Pending Sync Queue ({n})", {
                    n: pendingWrites.length,
                  })}
                </div>
                {pendingWrites.map((pw) => (
                  <div
                    key={pw.id}
                    className="flex items-center justify-between gap-2 rounded-lg bg-[var(--bg-surface)] px-3 py-2 text-xs"
                  >
                    <div className="min-w-0">
                      <span className="font-medium text-[var(--text-primary)]">
                        {pw.writeType === "annotation"
                          ? tr("新建高亮", "New Highlight")
                          : pw.writeType === "delete_annotation"
                            ? tr("删除高亮", "Delete Highlight")
                            : tr("新建子笔记", "New Note")}
                      </span>
                      <span className="ml-2 text-[11px] text-[var(--text-muted)]">
                        {fmtDateTime(pw.createdAt)}
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={() => void handleCancelPendingWrite(pw.id)}
                      className="rounded-md px-2 py-0.5 text-[11px] text-[var(--danger,#ef4444)] hover:bg-red-500/10"
                    >
                      {tr("撤销", "Cancel")}
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {/* Spring Floating Action Bar (Both Text Selection & Direct Box-Selection) */}
      <div
        data-floating-toolbar="true"
        style={
          selectionDraft
            ? {
                left: `${selectionDraft.anchorX}px`,
                top: `${selectionDraft.anchorY}px`,
                transform:
                  selectionDraft.placement === "top"
                    ? "translate(-50%, -100%)"
                    : "translate(-50%, 0)",
              }
            : { left: 0, top: 0, pointerEvents: "none" }
        }
        className="fixed z-50"
      >
        <FloatingToolbar
          open={Boolean(selectionDraft && viewMode === "pdf")}
          placement={selectionDraft?.placement ?? "top"}
          onMouseDown={(e) => e.stopPropagation()}
          className="orion-glass-popover w-[352px] rounded-xl p-2.5"
        >
          {selectionDraft && (
            <>
              {/* Region Thumbnail Preview when Box-Selected */}
              {selectionDraft.kind === "region" && selectionDraft.imageDataUrl && (
                <div className="mb-2 flex items-center gap-2.5 rounded-lg border border-[var(--glass-inset-border)] bg-[var(--glass-inset-bg)] p-1.5">
                  <img
                    src={selectionDraft.imageDataUrl}
                    alt={tr("框选区域", "Selected area")}
                    className="h-14 max-w-[112px] shrink-0 rounded border border-black/10 bg-white object-contain"
                  />
                  <div className="min-w-0 flex-1 text-[11px]">
                    <div className="flex items-center gap-1.5 font-semibold text-[var(--text-primary)]">
                      <Crop className="h-3 w-3 text-[var(--accent)]" />
                      <span>
                        {tr("框选区域 · P.{p}", "Selected Area · p.{p}", {
                          p: selectionDraft.pageIndex + 1,
                        })}
                      </span>
                    </div>
                    {selectionDraft.imageWidthPx && selectionDraft.imageHeightPx && (
                      <div className="mt-0.5 tabular-nums text-[10px] text-[var(--text-muted)]">
                        {selectionDraft.imageWidthPx} × {selectionDraft.imageHeightPx} px
                      </div>
                    )}
                    {selectionDraft.text && (
                      <div className="mt-0.5 line-clamp-1 text-[10.5px] text-[var(--text-secondary)]">
                        {selectionDraft.text}
                      </div>
                    )}
                  </div>
                </div>
              )}

              {/* Primary Action Row */}
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  data-ripple="true"
                  onClick={() => {
                    onAskCodex({
                      kind: selectionDraft.kind,
                      text: selectionDraft.text,
                      page: selectionDraft.pageIndex + 1,
                      imageDataUrl: selectionDraft.imageDataUrl,
                      rect: selectionDraft.rects[0],
                    });
                    setSelectionDraft(null);
                    window.getSelection()?.removeAllRanges();
                  }}
                  className="inline-flex items-center gap-1 rounded-lg bg-[var(--accent)] px-2.5 py-1.5 text-xs font-semibold text-white transition-transform hover:opacity-92 active:scale-[0.97]"
                >
                  <Sparkles className="h-3.5 w-3.5" />
                  {tr("问 AI", "Ask AI")}
                </button>

                <button
                  type="button"
                  data-ripple="true"
                  disabled={savingIdeaClip}
                  onClick={() => void handleSaveSelectionAsIdea()}
                  className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-xs font-medium text-[var(--text-primary)] transition-colors hover:border-[var(--accent)] disabled:opacity-50"
                >
                  {savingIdeaClip ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin text-amber-400" />
                  ) : (
                    <Lightbulb className="h-3.5 w-3.5 text-amber-400" />
                  )}
                  {tr("存为 Idea", "Save to Idea")}
                </button>

                {selectionDraft.kind === "region" && selectionDraft.imageDataUrl && (
                  <button
                    type="button"
                    onClick={() => void handleCopySelectionImage()}
                    title={tr("复制截图", "Copy Snapshot")}
                    className="inline-flex items-center justify-center rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-1.5 text-[var(--text-secondary)] hover:border-[var(--accent)] hover:text-[var(--text-primary)]"
                  >
                    <Copy className="h-3.5 w-3.5" />
                  </button>
                )}

                <button
                  type="button"
                  onClick={() => setSelectionDraft(null)}
                  title={tr("关闭", "Close")}
                  className="ml-auto rounded-md p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)]"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>

              {/* Color Swatches + Quick Comment -> Highlight */}
              <div className="mt-2 border-t border-[var(--border-subtle)] pt-2">
                <div className="mb-1.5 flex items-center justify-between">
                  <span className="text-[11px] text-[var(--text-muted)]">
                    {selectionDraft.kind === "region"
                      ? tr("框选高亮 · P.{p}", "Area Highlight · p.{p}", {
                          p: selectionDraft.pageIndex + 1,
                        })
                      : tr("高亮批注 · P.{p}", "Highlight · p.{p}", {
                          p: selectionDraft.pageIndex + 1,
                        })}
                  </span>
                  <div className="flex items-center gap-1.5">
                    {ZOTERO_COLORS.map((c) => (
                      <button
                        key={c.hex}
                        type="button"
                        title={tr(c.zh, c.en)}
                        onClick={() => setHighlightColor(c.hex)}
                        className={`h-4 w-4 rounded-full transition-transform hover:scale-115 ${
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
                    placeholder={tr("备注（可选，Enter 高亮）", "Comment (optional, Enter to save)")}
                    className="h-7 flex-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                  />
                  <button
                    type="button"
                    data-ripple="true"
                    disabled={savingAnnotation}
                    onClick={() => void handleCreateHighlight(highlightColor)}
                    className="inline-flex h-7 items-center gap-1 rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 text-xs font-medium text-[var(--text-primary)] hover:border-[var(--accent)] disabled:opacity-50"
                  >
                    {savingAnnotation ? (
                      <Loader2 className="h-3 w-3 animate-spin" />
                    ) : (
                      <Highlighter className="h-3 w-3" />
                    )}
                    {tr("高亮", "Highlight")}
                  </button>
                </div>
              </div>
            </>
          )}
        </FloatingToolbar>
      </div>

      {/* Active Highlight Popover SpringModal (with universal Delete Highlight button!) */}
      <SpringModal
        open={Boolean(activeAnnotation)}
        onClose={() => setActiveAnnotation(null)}
        panelClassName="w-full max-w-md rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)] p-4 shadow-2xl"
      >
        {activeAnnotation && (
          <>
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <span
                  className="h-3 w-3 rounded-full"
                  style={{ backgroundColor: editingColor || activeAnnotation.color || "#ffd400" }}
                />
                <span className="text-xs font-semibold text-[var(--text-primary)]">
                  {tr("第 {p} 页批注", "Page {p} Annotation", {
                    p: activeAnnotation.pageLabel || (activeAnnotation.position?.pageIndex ?? 0) + 1,
                  })}
                </span>
                <span
                  className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${
                    getSyncBadge(activeAnnotation.syncStatus, tr).cls
                  }`}
                >
                  {getSyncBadge(activeAnnotation.syncStatus, tr).label}
                </span>
              </div>
              <button
                type="button"
                onClick={() => setActiveAnnotation(null)}
                title={tr("关闭", "Close")}
                className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)]"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>

            {activeAnnotation.text && (
              <blockquote className="mt-3 max-h-32 overflow-y-auto rounded-lg border-l-2 border-[var(--accent)] bg-[var(--bg-canvas)] px-3 py-2 text-xs leading-relaxed text-[var(--text-secondary)]">
                {tr("“{text}”", '"{text}"', { text: activeAnnotation.text })}
              </blockquote>
            )}

            {/* Color picker */}
            <div className="mt-3 flex items-center justify-between">
              <span className="text-[11px] text-[var(--text-muted)]">
                {tr("高亮颜色", "Highlight Color")}
              </span>
              <div className="flex items-center gap-1.5">
                {ZOTERO_COLORS.map((c) => (
                  <button
                    key={c.hex}
                    type="button"
                    title={tr(c.zh, c.en)}
                    onClick={() => setEditingColor(c.hex)}
                    className={`h-4 w-4 rounded-full transition-transform hover:scale-110 ${
                      editingColor.toLowerCase() === c.hex.toLowerCase()
                        ? "scale-120 ring-2 ring-[var(--text-primary)] ring-offset-1 ring-offset-[var(--bg-surface)]"
                        : "opacity-75"
                    }`}
                    style={{ backgroundColor: c.hex }}
                  />
                ))}
              </div>
            </div>

            <div className="mt-3">
              <label className="mb-1 block text-[11px] text-[var(--text-muted)]">
                {tr("批注备注", "Comment")}
              </label>
              <textarea
                rows={3}
                value={editingComment}
                onChange={(e) => setEditingComment(e.target.value)}
                placeholder={tr("输入备注...", "Add a comment...")}
                className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-2.5 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
              />
            </div>

            <div className="mt-3.5 flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5">
                {activeAnnotation.text && (
                  <button
                    type="button"
                    onClick={() => {
                      onAskCodex({
                        kind: "text",
                        text: activeAnnotation.text!,
                        page: (activeAnnotation.position?.pageIndex ?? 0) + 1,
                      });
                      setActiveAnnotation(null);
                    }}
                    className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] px-2.5 py-1.5 text-xs text-[var(--accent)] hover:bg-[var(--accent-soft)]"
                  >
                    <MessageSquarePlus className="h-3.5 w-3.5" />
                    {tr("问 AI", "Ask AI")}
                  </button>
                )}
                <button
                  type="button"
                  disabled={deletingAnnKey === activeAnnotation.key}
                  onClick={() => void handleDeleteAnnotation(activeAnnotation)}
                  className="inline-flex items-center gap-1 rounded-lg border border-red-500/35 px-2.5 py-1.5 text-xs font-medium text-[var(--danger,#ef4444)] transition-colors hover:bg-red-500/12 disabled:opacity-50"
                >
                  {deletingAnnKey === activeAnnotation.key ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Trash2 className="h-3.5 w-3.5" />
                  )}
                  {tr("删除高亮", "Delete Highlight")}
                </button>
              </div>
              <button
                type="button"
                disabled={updatingAnn}
                onClick={() => void handleUpdateAnnotationComment()}
                className="inline-flex items-center gap-1 rounded-lg bg-[var(--accent)] px-3.5 py-1.5 text-xs font-medium text-white hover:opacity-90 disabled:opacity-50"
              >
                {updatingAnn ? (
                  <Loader2 className="h-3 w-3 animate-spin" />
                ) : (
                  <Check className="h-3 w-3" />
                )}
                {tr("保存", "Save")}
              </button>
            </div>
          </>
        )}
      </SpringModal>
    </section>
  );
}

const EMPTY_ANNOTATIONS: ZoteroAnnotation[] = [];

interface PdfPageCanvasProps {
  pdfDoc: PDFDocumentProxy;
  pageNumber: number;
  scale: number;
  renderScale: number;
  dpr: number;
  viewportContentWidth: number;
  containerRectLeft: number;
  fallbackWidth: number;
  fallbackHeight: number;
  annotations?: ZoteroAnnotation[];
  focusedAnnotationKey?: string | null;
  isSearchHit: boolean;
  activeMarquee?: CssBox | null;
  selectedRegionBox?: CssBox | null;
  registerContainer: (pageNum: number, el: HTMLDivElement | null) => void;
  registerCanvas: (pageIdx: number, canvas: HTMLCanvasElement | null) => void;
  registerViewport: (pageIdx: number, viewport: PageViewport, heightPt: number) => void;
  onSelectAnnotation: (ann: ZoteroAnnotation) => void;
}

const PdfPageCanvas = memo(function PdfPageCanvas({
  pdfDoc,
  pageNumber,
  scale,
  renderScale,
  dpr,
  viewportContentWidth,
  containerRectLeft,
  fallbackWidth,
  fallbackHeight,
  annotations = EMPTY_ANNOTATIONS,
  focusedAnnotationKey,
  isSearchHit,
  activeMarquee,
  selectedRegionBox,
  registerContainer,
  registerCanvas,
  registerViewport,
  onSelectAnnotation,
}: PdfPageCanvasProps) {
  const { tr } = useI18n();
  const wrapperRef = useRef<HTMLDivElement | null>(null);
  const canvasSlotRef = useRef<HTMLDivElement | null>(null);
  const activeCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const textLayerRef = useRef<HTMLDivElement | null>(null);
  const textContentCacheRef = useRef<{
    doc: PDFDocumentProxy;
    content: Awaited<ReturnType<PDFPageProxy["getTextContent"]>>;
  } | null>(null);
  const registerCanvasRef = useRef(registerCanvas);
  registerCanvasRef.current = registerCanvas;
  const registerViewportRef = useRef(registerViewport);
  registerViewportRef.current = registerViewport;
  const hasActiveInteractionRef = useRef(false);
  hasActiveInteractionRef.current = Boolean(activeMarquee || selectedRegionBox);

  const [isVisible, setIsVisible] = useState(pageNumber <= 3);
  const [pageDimsPt, setPageDimsPt] = useState<{ width: number; height: number } | null>(null);
  const [renderedViewport, setRenderedViewport] = useState<PageViewport | null>(null);

  const setWrapperRefs = useCallback(
    (el: HTMLDivElement | null) => {
      wrapperRef.current = el;
      registerContainer(pageNumber, el);
    },
    [registerContainer, pageNumber],
  );

  // Release active canvas backing store when page unmounts
  useEffect(() => {
    return () => {
      const prev = activeCanvasRef.current;
      if (prev) {
        prev.width = 0;
        prev.height = 0;
        activeCanvasRef.current = null;
      }
      registerCanvasRef.current(pageNumber - 1, null);
    };
  }, [pageNumber]);

  // Lazy-render visible/nearby pages & evict far-offscreen canvases to bound GPU memory
  useEffect(() => {
    const el = wrapperRef.current;
    if (!el) return;
    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries[0];
        if (!entry) return;
        if (entry.isIntersecting) {
          setIsVisible(true);
          return;
        }
        const sel = window.getSelection();
        const hasSelectionInPage = Boolean(
          sel &&
            !sel.isCollapsed &&
            ((sel.anchorNode && el.contains(sel.anchorNode)) ||
              (sel.focusNode && el.contains(sel.focusNode))),
        );
        if (!hasSelectionInPage && !hasActiveInteractionRef.current) {
          setIsVisible(false);
        }
      },
      { rootMargin: "1200px 0px" },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!isVisible) {
      const slot = canvasSlotRef.current;
      const prev = activeCanvasRef.current;
      if (prev) {
        prev.width = 0;
        prev.height = 0;
        prev.remove();
        activeCanvasRef.current = null;
      } else if (slot && slot.childElementCount > 0) {
        slot.replaceChildren();
      }
      registerCanvasRef.current(pageNumber - 1, null);
      if (textLayerRef.current) {
        textLayerRef.current.innerHTML = "";
      }
      return;
    }

    let cancelled = false;
    let renderTask: ReturnType<PDFPageProxy["render"]> | null = null;
    let textLayerInstance: TextLayer | null = null;
    let pendingCanvas: HTMLCanvasElement | null = null;

    async function renderPage() {
      try {
        const page = await pdfDoc.getPage(pageNumber);
        if (cancelled) return;
        const vp1 = page.getViewport({ scale: 1 });
        const vp = page.getViewport({ scale: renderScale });
        setPageDimsPt((prev) =>
          prev &&
          Math.abs(prev.width - vp1.width) < 0.01 &&
          Math.abs(prev.height - vp1.height) < 0.01
            ? prev
            : { width: vp1.width, height: vp1.height },
        );
        setRenderedViewport(vp);
        registerViewportRef.current(pageNumber - 1, vp, vp1.height);

        const slot = canvasSlotRef.current;
        const textDiv = textLayerRef.current;
        if (!slot || !textDiv) return;

        const metrics = computePageRenderMetrics(vp.width, vp.height, dpr);

        // Render onto a fresh off-DOM canvas so:
        // 1. Existing painted canvas remains visible during re-render (zero white flash)
        // 2. pdf.js v6 natively acquires an opaque { alpha: false } 2D context
        // 3. Rapid zoom cancellation can never collide on pdf.js's #canvasInUse guard
        const nextCanvas = document.createElement("canvas");
        pendingCanvas = nextCanvas;
        nextCanvas.width = metrics.canvasWidth;
        nextCanvas.height = metrics.canvasHeight;
        nextCanvas.className = "orion-pdf-canvas";
        nextCanvas.setAttribute("role", "presentation");

        const transform =
          metrics.outputScaleX !== 1 || metrics.outputScaleY !== 1
            ? [metrics.outputScaleX, 0, 0, metrics.outputScaleY, 0, 0]
            : undefined;

        renderTask = page.render({
          canvas: nextCanvas,
          viewport: vp,
          transform,
        });
        await renderTask.promise;
        if (cancelled) {
          nextCanvas.width = 0;
          nextCanvas.height = 0;
          return;
        }

        // Atomically swap crisp canvas into DOM & release previous backing store
        const prevCanvas = activeCanvasRef.current;
        slot.replaceChildren(nextCanvas);
        pendingCanvas = null;
        activeCanvasRef.current = nextCanvas;
        registerCanvasRef.current(pageNumber - 1, nextCanvas);
        if (prevCanvas && prevCanvas !== nextCanvas) {
          prevCanvas.width = 0;
          prevCanvas.height = 0;
        }

        // Rebuild selectable TextLayer synced to exact snapped viewport dimensions
        textDiv.innerHTML = "";
        let textContent =
          textContentCacheRef.current && textContentCacheRef.current.doc === pdfDoc
            ? textContentCacheRef.current.content
            : null;
        if (!textContent) {
          textContent = await page.getTextContent();
          if (cancelled) return;
          textContentCacheRef.current = { doc: pdfDoc, content: textContent };
        }
        textLayerInstance = new TextLayer({
          textContentSource: textContent,
          container: textDiv,
          viewport: vp,
        });
        await textLayerInstance.render();
      } catch (err) {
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
      if (pendingCanvas) {
        pendingCanvas.width = 0;
        pendingCanvas.height = 0;
        pendingCanvas = null;
      }
    };
  }, [pdfDoc, pageNumber, renderScale, dpr, isVisible]);

  // Synchronously derive live viewport during smooth pinch/wheel frames so highlights & pins track 1:1
  const displayViewport = useMemo(() => {
    if (!renderedViewport) return null;
    if (Math.abs(renderedViewport.scale - scale) < 1e-4) return renderedViewport;
    return renderedViewport.clone({ scale });
  }, [renderedViewport, scale]);

  useEffect(() => {
    if (displayViewport && pageDimsPt) {
      registerViewportRef.current(pageNumber - 1, displayViewport, pageDimsPt.height);
    }
  }, [displayViewport, pageDimsPt, pageNumber]);

  const baseW = pageDimsPt?.width ?? fallbackWidth;
  const baseH = pageDimsPt?.height ?? fallbackHeight;
  const rawLiveWidth = displayViewport ? displayViewport.width : baseW * scale;
  const rawLiveHeight = displayViewport ? displayViewport.height : baseH * scale;

  const liveMetrics = useMemo(
    () => computePageRenderMetrics(rawLiveWidth, rawLiveHeight, dpr),
    [rawLiveWidth, rawLiveHeight, dpr],
  );

  const width = liveMetrics.cssWidth;
  const height = liveMetrics.cssHeight;

  // Snap horizontal centering margin to the monitor's physical pixel grid (zero .5px blur)
  const marginLeft = useMemo(() => {
    if (viewportContentWidth <= width) return 0;
    const rawMargin = Math.floor((viewportContentWidth - width) / 2);
    if (liveMetrics.roundX <= 1) return rawMargin;
    const rawAbsX = containerRectLeft + SCROLL_PAD_X + rawMargin;
    const snappedAbsX = floorToDivide(rawAbsX, liveMetrics.roundX);
    return Math.max(0, snappedAbsX - containerRectLeft - SCROLL_PAD_X);
  }, [viewportContentWidth, width, containerRectLeft, liveMetrics.roundX]);

  // Convert Zotero bottom-left PDF rects to viewport CSS overlay rectangles
  const highlightOverlays = useMemo(() => {
    if (!displayViewport || annotations.length === 0) return [];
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
        const [vx1, vy1] = displayViewport.convertToViewportPoint(rect[0], rect[1]);
        const [vx2, vy2] = displayViewport.convertToViewportPoint(rect[2], rect[3]);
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
  }, [displayViewport, annotations]);

  // Click on page -> if selection collapsed and click hits a highlight rect, open comment/delete popover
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

  const displayBox = activeMarquee ?? selectedRegionBox ?? null;

  const pageStyle = {
    width: `${width}px`,
    height: `${height}px`,
    marginLeft: `${marginLeft}px`,
    "--total-scale-factor": String(scale),
    "--scale-round-x": `${liveMetrics.roundX}px`,
    "--scale-round-y": `${liveMetrics.roundY}px`,
  } as React.CSSProperties;

  return (
    <div
      ref={setWrapperRefs}
      data-page-index={pageNumber - 1}
      onClick={handlePageClick}
      style={pageStyle}
      className={`orion-pdf-page relative shrink-0 overflow-hidden rounded-md bg-white shadow-lg transition-shadow ${
        isSearchHit ? "ring-2 ring-amber-400" : "ring-1 ring-black/15"
      }`}
    >
      <div ref={canvasSlotRef} className="orion-pdf-canvas-slot" />

      {/* Zotero Highlight Overlay Layer (behind textLayer so text stays crisp & selectable) */}
      {highlightOverlays.length > 0 && (
        <div className="pointer-events-none absolute inset-0 z-[1]">
          {highlightOverlays.map((h) => {
            const isFocused = focusedAnnotationKey === h.ann.key;
            const isAreaClip = h.ann.annotationType === "image";
            const color = h.ann.color || "#ffd400";
            return (
              <div
                key={h.id}
                style={{
                  left: `${h.left}px`,
                  top: `${h.top}px`,
                  width: `${h.width}px`,
                  height: `${h.height}px`,
                  backgroundColor: color,
                  opacity: isAreaClip ? 0.2 : 0.35,
                  border: isAreaClip ? `1.5px solid ${color}` : undefined,
                  mixBlendMode: isAreaClip ? "normal" : "multiply",
                }}
                className={`orion-ann-rect absolute rounded-[2px] ${
                  isFocused ? "orion-ann-rect--focused orion-highlight-flash" : ""
                }`}
              />
            );
          })}
        </div>
      )}

      {/* pdf.js Selectable TextLayer */}
      <div ref={textLayerRef} className="textLayer" />

      {/* Live / Confirmed Box-Selection Marquee Overlay */}
      {displayBox && (
        <div
          className="orion-marquee-box z-[5]"
          style={{
            left: `${displayBox.left}px`,
            top: `${displayBox.top}px`,
            width: `${displayBox.width}px`,
            height: `${displayBox.height}px`,
          }}
        >
          <span className="orion-marquee-handle -top-[4px] -left-[4px]" />
          <span className="orion-marquee-handle -top-[4px] -right-[4px]" />
          <span className="orion-marquee-handle -bottom-[4px] -left-[4px]" />
          <span className="orion-marquee-handle -right-[4px] -bottom-[4px]" />
          {activeMarquee && activeMarquee.width > 42 && activeMarquee.height > 26 && (
            <motion.span
              initial={{ opacity: 0, y: 2 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.14, ease: EASE_OUT_EXPO }}
              className="absolute right-1.5 bottom-1.5 rounded bg-black/75 px-1.5 py-0.5 text-[10px] font-medium tabular-nums text-white backdrop-blur-xs"
            >
              {Math.round(activeMarquee.width)} × {Math.round(activeMarquee.height)}
            </motion.span>
          )}
        </div>
      )}

      {/* Comment Indicator Pins on Right Margin for Annotated Highlights */}
      {annotations.length > 0 && displayViewport && (
        <div className="pointer-events-none absolute top-0 right-1.5 bottom-0 z-[4]">
          {annotations.map((ann) => {
            const firstRect = ann.position?.rects?.[0];
            if (!firstRect) return null;
            const [, vy1] = displayViewport.convertToViewportPoint(firstRect[0], firstRect[1]);
            const [, vy2] = displayViewport.convertToViewportPoint(firstRect[2], firstRect[3]);
            const top = Math.max(4, Math.min(vy1, vy2));
            return (
              <button
                key={`pin-${ann.key}`}
                type="button"
                title={ann.comment || ann.text || tr("查看批注", "View annotation")}
                onClick={(e) => {
                  e.stopPropagation();
                  onSelectAnnotation(ann);
                }}
                style={{ top: `${top}px`, backgroundColor: ann.color || "#ffd400" }}
                className="pointer-events-auto absolute right-0 flex h-4 w-4 items-center justify-center rounded-full text-[9px] font-bold text-slate-900 shadow ring-1 ring-black/20 transition-transform hover:scale-115"
              >
                {ann.comment ? tr("评", "C") : "•"}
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
