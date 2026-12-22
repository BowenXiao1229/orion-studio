import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  Copy,
  ExternalLink,
  File,
  FileCode2,
  FileSpreadsheet,
  FileText,
  FolderOpen,
  Image as ImageIcon,
  Maximize2,
  Paperclip,
  Search,
  Sparkles,
  X,
} from "lucide-react";
import {
  OMICWORK_MAX_INLINE_IMAGE_BYTES,
  type BioAssetItem,
  type DecisionNode,
  type ResultEvidenceRef,
  type ResultItem,
  type ScanWorkspaceSummary,
} from "../../types/omicwork";
import { formatOmicBytes, omicworkPreviewFile } from "../../lib/omicworkApi";
import { useI18n } from "../I18nContext";
import { useTheme } from "../ThemeContext";
import { ActivePill, AnimatePresence, motion, useReducedMotion } from "../Motion";
import { Badge, EmptyState, MarkdownView, cn } from "../SharedUi";
import { ScanControlsBar } from "./ScanControlsBar";
import type { PreviewTarget } from "./FilePreviewModal";
import {
  buildResultFileTypeOptions,
  classifyResultFileType,
  extractResultFileExtension,
  filterResultFiles,
  resolveActiveResultFileFilter,
  type ResultFileTypeFilter,
  type ResultFileTypeGroup,
} from "./resultFileTypes";

export type OmicWorkAiTaskKind = "summarize_step" | "organize_milestone" | "ask";

export interface OmicWorkAiTriggerParams {
  taskKind: OmicWorkAiTaskKind;
  userPrompt?: string;
  focusDecisionId?: string;
  focusMilestoneId?: string;
}

export interface ResultsOutlineJumpRequest {
  targetType: "milestone" | "files";
  milestoneId?: string;
  nonce: number;
}

export interface ResultsTabProps {
  sessionId: string;
  results: ResultItem[];
  assets: BioAssetItem[];
  decisions: DecisionNode[];
  workspace: string | null;
  taskDir: string | null;
  scanScopeLabel: string | null;
  scannedScopeDirs: string[];
  availableSubDirs: string[];
  hasScannedAssets: boolean;
  focusId: string | null;
  busyScan: boolean;
  busyClearScanned: boolean;
  lastScanSummary: ScanWorkspaceSummary | null;
  onScanWorkspace: (subDir?: string) => Promise<{ ok: boolean }>;
  onClearScannedAssets: () => Promise<{ ok: boolean; clearedCount: number }>;
  onJumpToDecision: (decisionId: string) => void;
  onJumpToResult: (resultId: string) => void;
  onPreviewFile: (target: PreviewTarget) => void;
  onOpenPath: (path: string, revealInFolder?: boolean) => Promise<void>;
  onCopyPrompt: (prompt: string, label?: string) => Promise<void>;
  onInvokeAiTask: (params: OmicWorkAiTriggerParams) => void;
  jumpRequest?: ResultsOutlineJumpRequest | null;
  onActiveSectionChange?: (sectionId: string | null) => void;
}

const FILES_SECTION_ID = "__files__";
const FILES_DOM_ID = "omicwork-results-files";
const GALLERY_EASE: [number, number, number, number] = [0.22, 1, 0.36, 1];
const MAX_THUMB_CACHE_ENTRIES = 80;
const THUMB_DATA_URI_CACHE = new Map<string, string>();

function getCachedThumb(cacheKey: string): string | null {
  const hit = THUMB_DATA_URI_CACHE.get(cacheKey);
  if (!hit) return null;
  THUMB_DATA_URI_CACHE.delete(cacheKey);
  THUMB_DATA_URI_CACHE.set(cacheKey, hit);
  return hit;
}

function setCachedThumb(cacheKey: string, dataUri: string): void {
  if (THUMB_DATA_URI_CACHE.has(cacheKey)) {
    THUMB_DATA_URI_CACHE.delete(cacheKey);
  } else if (THUMB_DATA_URI_CACHE.size >= MAX_THUMB_CACHE_ENTRIES) {
    const oldestKey = THUMB_DATA_URI_CACHE.keys().next().value;
    if (oldestKey !== undefined) {
      THUMB_DATA_URI_CACHE.delete(oldestKey);
    }
  }
  THUMB_DATA_URI_CACHE.set(cacheKey, dataUri);
}

function getFileTypeIcon(group: ResultFileTypeGroup) {
  switch (group) {
    case "image":
      return ImageIcon;
    case "table":
      return FileSpreadsheet;
    case "code":
      return FileCode2;
    case "pdf":
    case "document":
      return FileText;
    default:
      return File;
  }
}

const OMIC_PALETTE = {
  dark: {
    sage: {
      fg: "#72c479",
      dot: "#65b86c",
      bar: "#65b86c",
      bg: "rgba(101, 184, 108, 0.14)",
      bgSubtle: "rgba(101, 184, 108, 0.06)",
      border: "rgba(114, 196, 121, 0.28)",
    },
    amber: {
      fg: "#e09f5a",
      dot: "#d6924a",
      bar: "#d6924a",
      bg: "rgba(214, 146, 74, 0.14)",
      bgSubtle: "rgba(214, 146, 74, 0.06)",
      border: "rgba(224, 159, 90, 0.28)",
    },
    rose: {
      fg: "#e07a78",
      dot: "#d46866",
      bar: "#d46866",
      bg: "rgba(212, 104, 102, 0.14)",
      bgSubtle: "rgba(212, 104, 102, 0.06)",
      border: "rgba(224, 122, 120, 0.28)",
    },
    milestone: {
      fg: "#76b3c8",
      bg: "rgba(118, 179, 200, 0.12)",
      bgSubtle: "rgba(118, 179, 200, 0.09)",
      border: "rgba(118, 179, 200, 0.25)",
    },
    decision: {
      fg: "#89a7d6",
      bg: "rgba(137, 167, 214, 0.11)",
      border: "rgba(137, 167, 214, 0.24)",
      rule: "rgba(137, 167, 214, 0.36)",
    },
    draft: {
      fg: "#9aa8bc",
      dot: "#8797ad",
      bg: "rgba(154, 168, 188, 0.10)",
      border: "rgba(154, 168, 188, 0.24)",
    },
    neutral: {
      fg: "#8c929c",
      dot: "#737984",
      bg: "rgba(140, 146, 156, 0.10)",
      border: "rgba(140, 146, 156, 0.22)",
    },
  },
  light: {
    sage: {
      fg: "#1f7a37",
      dot: "#2b9348",
      bar: "#2b9348",
      bg: "rgba(43, 147, 72, 0.10)",
      bgSubtle: "rgba(43, 147, 72, 0.045)",
      border: "rgba(43, 147, 72, 0.25)",
    },
    amber: {
      fg: "#b45d09",
      dot: "#d47514",
      bar: "#d47514",
      bg: "rgba(212, 117, 20, 0.10)",
      bgSubtle: "rgba(212, 117, 20, 0.045)",
      border: "rgba(212, 117, 20, 0.26)",
    },
    rose: {
      fg: "#be3a38",
      dot: "#d14946",
      bar: "#d14946",
      bg: "rgba(209, 73, 70, 0.09)",
      bgSubtle: "rgba(209, 73, 70, 0.04)",
      border: "rgba(209, 73, 70, 0.24)",
    },
    milestone: {
      fg: "#1d6886",
      bg: "rgba(29, 104, 134, 0.09)",
      bgSubtle: "rgba(29, 104, 134, 0.065)",
      border: "rgba(29, 104, 134, 0.22)",
    },
    decision: {
      fg: "#2d5a9e",
      bg: "rgba(45, 90, 158, 0.08)",
      border: "rgba(45, 90, 158, 0.21)",
      rule: "rgba(45, 90, 158, 0.34)",
    },
    draft: {
      fg: "#4a5d78",
      dot: "#627794",
      bg: "rgba(74, 93, 120, 0.08)",
      border: "rgba(74, 93, 120, 0.22)",
    },
    neutral: {
      fg: "#5c6675",
      dot: "#7a8596",
      bg: "rgba(92, 102, 117, 0.08)",
      border: "rgba(92, 102, 117, 0.20)",
    },
  },
} as const;

type OmicPalette = (typeof OMIC_PALETTE)["dark"] | (typeof OMIC_PALETTE)["light"];

interface MilestoneStatusMeta {
  label: string;
  fg: string;
  dot: string;
  bg: string;
  border: string;
  isDraft: boolean;
}

function getMilestoneStatusMeta(
  rawStatus: string,
  pal: OmicPalette,
  tr: (zh: string, en: string) => string,
): MilestoneStatusMeta {
  const normalized = rawStatus.trim().toLowerCase();
  if (normalized === "stale") {
    return {
      label: tr("待重算", "Stale"),
      fg: pal.amber.fg,
      dot: pal.amber.dot,
      bg: pal.amber.bg,
      border: pal.amber.border,
      isDraft: false,
    };
  }
  if (normalized === "expired") {
    return {
      label: tr("已过期", "Expired"),
      fg: pal.amber.fg,
      dot: pal.amber.dot,
      bg: pal.amber.bg,
      border: pal.amber.border,
      isDraft: false,
    };
  }
  if (normalized === "needs_revision" || normalized === "needs_changes") {
    return {
      label: tr("需修订", "Needs revision"),
      fg: pal.rose.fg,
      dot: pal.rose.dot,
      bg: pal.rose.bg,
      border: pal.rose.border,
      isDraft: false,
    };
  }
  if (normalized === "draft") {
    return {
      label: tr("草稿", "Draft"),
      fg: pal.draft.fg,
      dot: pal.draft.dot,
      bg: pal.draft.bg,
      border: pal.draft.border,
      isDraft: true,
    };
  }
  if (normalized === "archived") {
    return {
      label: tr("已归档", "Archived"),
      fg: pal.neutral.fg,
      dot: pal.neutral.dot,
      bg: pal.neutral.bg,
      border: pal.neutral.border,
      isDraft: false,
    };
  }
  if (normalized === "superseded") {
    return {
      label: tr("已替代", "Superseded"),
      fg: pal.neutral.fg,
      dot: pal.neutral.dot,
      bg: pal.neutral.bg,
      border: pal.neutral.border,
      isDraft: false,
    };
  }
  if (normalized === "historical" || normalized === "history") {
    return {
      label: tr("历史", "Historical"),
      fg: pal.neutral.fg,
      dot: pal.neutral.dot,
      bg: pal.neutral.bg,
      border: pal.neutral.border,
      isDraft: false,
    };
  }
  return {
    label: tr("有效", "Valid"),
    fg: pal.sage.fg,
    dot: pal.sage.dot,
    bg: pal.sage.bg,
    border: pal.sage.border,
    isDraft: false,
  };
}

function getMilestoneDomId(milestoneId: string): string {
  return `omicwork-milestone-${milestoneId}`;
}

function findScrollContainer(el: HTMLElement | null): HTMLElement | null {
  let node = el?.parentElement ?? null;
  while (node) {
    const style = window.getComputedStyle(node);
    const overflowY = style.overflowY;
    if (overflowY === "auto" || overflowY === "scroll" || overflowY === "overlay") {
      return node;
    }
    node = node.parentElement;
  }
  return null;
}

function buildUpdateAllStalePrompt(
  sessionId: string,
  staleResults: ResultItem[],
  isEn: boolean,
): string {
  const list = staleResults
    .map((r) => (isEn ? `${r.id} (${r.title})` : `${r.id}（${r.title}）`))
    .join(isEn ? ", " : "、");
  if (isEn) {
    return `Please re-run and update ONLY the affected stale result(s) [${list}] in DAG dependency order for conversationId "${sessionId}". Keep unrelated valid results untouched and call omicwork_publish_milestone once verified.`;
  }
  return `请按上游依赖（DAG）顺序仅重做并更新以下过期结果：${list}（conversationId: "${sessionId}"）。不要重复运行仍有效的无关结果，完成后请调用 omicwork_publish_milestone 更新。`;
}

function buildUpdateSingleResultPrompt(
  sessionId: string,
  result: ResultItem,
  isEn: boolean,
): string {
  const reasons = result.staleReasons
    .map((sr) => (sr.feedback ? `${sr.decisionId}: ${sr.feedback}` : `${sr.decisionId}: ${sr.reason}`))
    .join("; ");
  if (isEn) {
    const why = reasons ? ` Context: ${reasons}.` : "";
    return `Please re-run and update ONLY stale result ${result.id} (${result.title}) for conversationId "${sessionId}".${why} Keep all other valid results untouched, then republish with omicwork_publish_milestone (milestoneId: "${result.id}").`;
  }
  const why = reasons ? `（变更说明：${reasons}）` : "";
  return `请仅重做并更新过期结果 ${result.id}（${result.title}，conversationId: "${sessionId}"）${why}。不要重复运行其他仍有效的结果，完成后请用 omicwork_publish_milestone（milestoneId: "${result.id}"）更新。`;
}

// Shared lazy image thumbnail hook with bounded in-memory cache for instant filter switching
function useLazyThumb(
  sessionId: string,
  path: string,
  enabled: boolean,
  sizeBytes: number,
  cacheVersion = "",
): string | null {
  const cacheKey = `${sessionId}::${path}::${sizeBytes}::${cacheVersion}`;
  const [dataUri, setDataUri] = useState<string | null>(() =>
    enabled && sizeBytes <= OMICWORK_MAX_INLINE_IMAGE_BYTES
      ? getCachedThumb(cacheKey)
      : null,
  );

  useEffect(() => {
    if (!enabled || sizeBytes > OMICWORK_MAX_INLINE_IMAGE_BYTES) {
      setDataUri(null);
      return;
    }
    const cached = getCachedThumb(cacheKey);
    if (cached) {
      setDataUri(cached);
      return;
    }
    let cancelled = false;
    void omicworkPreviewFile({ sessionId, path })
      .then((res) => {
        if (!cancelled && res.dataUri && res.dataUri.startsWith("data:image/")) {
          setCachedThumb(cacheKey, res.dataUri);
          setDataUri(res.dataUri);
        }
      })
      .catch(() => {
        // Non-fatal thumbnail load skip
      });
    return () => {
      cancelled = true;
    };
  }, [sessionId, path, enabled, sizeBytes, cacheKey]);

  return dataUri;
}

function EvidenceItemCard({
  sessionId,
  evidence,
  pal,
  onPreviewFile,
  onOpenPath,
}: {
  sessionId: string;
  evidence: ResultEvidenceRef;
  pal: OmicPalette;
  onPreviewFile: (target: PreviewTarget) => void;
  onOpenPath: (path: string, revealInFolder?: boolean) => Promise<void>;
}) {
  const { tr } = useI18n();
  const isImage = evidence.previewKind === "image";
  const thumbUri = useLazyThumb(sessionId, evidence.path, isImage && evidence.exists, evidence.sizeBytes);

  const KindIcon =
    evidence.previewKind === "image"
      ? ImageIcon
      : evidence.previewKind === "table"
        ? FileSpreadsheet
        : FileText;

  const openModal = () =>
    onPreviewFile({
      path: evidence.path,
      name: evidence.label,
      previewKind: evidence.previewKind,
      external: evidence.external,
      sizeBytes: evidence.sizeBytes,
    });

  return (
    <div
      className="flex flex-col overflow-hidden rounded-lg border transition-colors hover:border-[var(--border-strong)]"
      style={{
        backgroundColor: "var(--bg-elevated)",
        borderColor: "var(--border-subtle)",
      }}
    >
      {thumbUri && (
        <button
          type="button"
          onClick={openModal}
          className="group relative flex h-36 w-full cursor-pointer items-center justify-center overflow-hidden border-b"
          style={{
            backgroundColor: "var(--bg-canvas)",
            borderColor: "var(--border-subtle)",
          }}
        >
          <img
            src={thumbUri}
            alt={evidence.label}
            className="h-full w-full object-contain p-2 transition-transform duration-200 group-hover:scale-[1.02]"
          />
          <span
            className="pointer-events-none absolute right-2 bottom-2 inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10.5px] font-medium opacity-0 transition-opacity group-hover:opacity-100"
            style={{
              backgroundColor: "var(--glass-bg-elevated)",
              color: "var(--text-primary)",
              border: "1px solid var(--glass-border)",
            }}
          >
            <Maximize2 className="h-2.5 w-2.5" />
            {tr("放大查看", "Zoom")}
          </span>
        </button>
      )}

      <div className="flex flex-1 flex-col justify-between gap-1.5 p-2.5">
        <div className="flex items-start justify-between gap-2">
          <button
            type="button"
            onClick={openModal}
            className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 text-left text-[12.5px] font-medium transition-colors hover:underline"
            style={{ color: "var(--text-primary)" }}
            title={evidence.path}
          >
            <KindIcon className="h-3.5 w-3.5 shrink-0" style={{ color: "var(--text-muted)" }} />
            <span className="truncate">{evidence.label}</span>
          </button>
          <div className="flex shrink-0 items-center gap-0.5">
            <span className="mr-1 font-mono text-[10.5px] tabular-nums" style={{ color: "var(--text-muted)" }}>
              {formatOmicBytes(evidence.sizeBytes)}
            </span>
            <button
              type="button"
              className="orion-btn-ghost h-6 w-6 p-0"
              title={tr("定位文件", "Reveal in folder")}
              onClick={() => void onOpenPath(evidence.path, true)}
            >
              <FolderOpen className="h-3 w-3" />
            </button>
            <button
              type="button"
              className="orion-btn-ghost h-6 w-6 p-0"
              title={tr("系统打开", "Open with system app")}
              onClick={() => void onOpenPath(evidence.path, false)}
            >
              <ExternalLink className="h-3 w-3" />
            </button>
          </div>
        </div>

        {evidence.description && (
          <p className="line-clamp-2 text-[11.5px] leading-snug" style={{ color: "var(--text-secondary)" }}>
            {evidence.description}
          </p>
        )}

        <div className="flex flex-wrap items-center gap-1.5">
          <span
            className="min-w-0 flex-1 truncate font-mono text-[10.5px]"
            style={{ color: "var(--text-muted)" }}
            title={evidence.path}
          >
            {evidence.path}
          </span>
          {evidence.external && (
            <Badge variant="muted" size="xs">
              {tr("外部只读", "External")}
            </Badge>
          )}
          {!evidence.exists && (
            <span
              className="inline-flex items-center rounded-md border px-1.5 py-0.5 text-[11px] font-medium leading-none whitespace-nowrap"
              style={{
                backgroundColor: pal.amber.bg,
                borderColor: pal.amber.border,
                color: pal.amber.fg,
              }}
            >
              {tr("路径缺失", "Missing")}
            </span>
          )}
        </div>
      </div>
    </div>
  );
}

function FigureGalleryTile({
  sessionId,
  asset,
  pal,
  autoLoadThumb,
  onPreviewFile,
  onOpenPath,
}: {
  sessionId: string;
  asset: BioAssetItem;
  pal: OmicPalette;
  autoLoadThumb: boolean;
  onPreviewFile: (target: PreviewTarget) => void;
  onOpenPath: (path: string, revealInFolder?: boolean) => Promise<void>;
}) {
  const { tr } = useI18n();
  const isImage = asset.previewKind === "image";
  const thumbUri = useLazyThumb(
    sessionId,
    asset.path,
    autoLoadThumb && isImage && asset.exists,
    asset.sizeBytes,
    asset.updatedAt,
  );

  const openModal = () =>
    onPreviewFile({
      path: asset.path,
      name: asset.name,
      previewKind: asset.previewKind,
      external: asset.external,
      status: asset.status,
      sizeBytes: asset.sizeBytes,
    });

  const fileTypeGroup = classifyResultFileType(asset);
  const TypeIcon = getFileTypeIcon(fileTypeGroup);
  const normalizedExt = extractResultFileExtension(asset);
  const extLabel = normalizedExt
    ? normalizedExt.replace(/^\./, "").toUpperCase()
    : asset.extension
      ? asset.extension.replace(/^\./, "").toUpperCase()
      : "OUT";

  return (
    <div
      className="flex flex-col overflow-hidden rounded-xl border transition-colors hover:border-[var(--border-strong)]"
      style={{
        backgroundColor: "var(--bg-surface)",
        borderColor: "var(--border-subtle)",
      }}
    >
      <button
        type="button"
        onClick={openModal}
        className="group relative flex h-32 w-full cursor-pointer items-center justify-center overflow-hidden border-b"
        style={{
          backgroundColor: "var(--bg-canvas)",
          borderColor: "var(--border-subtle)",
        }}
        title={asset.path}
      >
        {thumbUri ? (
          <img
            src={thumbUri}
            alt={asset.name}
            className="h-full w-full object-contain p-2 transition-transform duration-200 group-hover:scale-[1.02]"
          />
        ) : (
          <div className="flex flex-col items-center gap-1.5" style={{ color: "var(--text-muted)" }}>
            <TypeIcon className="h-5 w-5" />
            <span
              className="rounded border px-1.5 py-0.5 font-mono text-[10px]"
              style={{
                borderColor:
                  fileTypeGroup === "pdf" ? pal.rose.border : "var(--border-subtle)",
                backgroundColor:
                  fileTypeGroup === "pdf" ? pal.rose.bgSubtle : "transparent",
                color: fileTypeGroup === "pdf" ? pal.rose.fg : "var(--text-muted)",
              }}
            >
              {extLabel}
            </span>
          </div>
        )}
        {asset.status === "stale" && (
          <span
            className="absolute top-2 right-2 h-2 w-2 rounded-full"
            style={{ backgroundColor: pal.amber.dot }}
            title={tr("上游决策变更，结果待更新", "Stale")}
          />
        )}
      </button>

      <div className="flex flex-1 flex-col justify-between gap-1.5 p-2.5">
        <div className="min-w-0">
          <button
            type="button"
            onClick={openModal}
            className="block w-full cursor-pointer truncate text-left text-[12px] font-medium transition-colors hover:underline"
            style={{ color: "var(--text-primary)" }}
            title={asset.name}
          >
            {asset.name}
          </button>
          {asset.description && (
            <p className="mt-0.5 truncate text-[11px]" style={{ color: "var(--text-muted)" }}>
              {asset.description}
            </p>
          )}
        </div>

        <div className="flex items-center justify-between gap-1 pt-0.5">
          <span className="font-mono text-[10.5px] tabular-nums" style={{ color: "var(--text-muted)" }}>
            {formatOmicBytes(asset.sizeBytes)}
          </span>
          <div className="flex items-center gap-0.5">
            {asset.external && (
              <span
                className="mr-0.5 rounded border px-1 py-px text-[10px]"
                style={{
                  borderColor: "var(--border-subtle)",
                  color: "var(--text-muted)",
                }}
              >
                {tr("外部", "Ext")}
              </span>
            )}
            <button
              type="button"
              className="orion-btn-ghost h-6 w-6 p-0"
              title={tr("定位文件", "Reveal in folder")}
              onClick={() => void onOpenPath(asset.path, true)}
            >
              <FolderOpen className="h-3 w-3" />
            </button>
            <button
              type="button"
              className="orion-btn-ghost h-6 w-6 p-0"
              title={tr("系统打开", "Open with system app")}
              onClick={() => void onOpenPath(asset.path, false)}
            >
              <ExternalLink className="h-3 w-3" />
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

function MilestoneCard({
  sessionId,
  result,
  decisions,
  results,
  pal,
  collapsed,
  isHighlighted,
  onToggleCollapse,
  onJumpToDecision,
  onJumpToResult,
  onPreviewFile,
  onOpenPath,
  onCopyPrompt,
}: {
  sessionId: string;
  result: ResultItem;
  decisions: DecisionNode[];
  results: ResultItem[];
  pal: OmicPalette;
  collapsed: boolean;
  isHighlighted: boolean;
  onToggleCollapse: (milestoneId: string) => void;
  onJumpToDecision: (decisionId: string) => void;
  onJumpToResult: (resultId: string) => void;
  onPreviewFile: (target: PreviewTarget) => void;
  onOpenPath: (path: string, revealInFolder?: boolean) => Promise<void>;
  onCopyPrompt: (prompt: string, label?: string) => Promise<void>;
}) {
  const { tr, isEn, fmtRelative } = useI18n();
  const isStale = result.status === "stale";
  const statusMeta = getMilestoneStatusMeta(result.status as string, pal, tr);
  const assetCount = result.evidences.length || result.assetIds.length;

  const sections = [
    {
      num: "01",
      title: tr("本步回答了什么问题", "Question Answered"),
      content: result.sections.questionAnswered,
    },
    {
      num: "02",
      title: tr("遵循了哪几个前置决策", "Decisions Followed"),
      content: result.sections.decisionsFollowed,
    },
    {
      num: "03",
      title: tr("核心发现与证据解读", "Core Findings & Evidence"),
      content: result.sections.findingsAndEvidence,
    },
    {
      num: "04",
      title: tr("下一步需要人关注什么", "What Needs Attention Next"),
      content: result.sections.nextAttention,
    },
  ];

  return (
    <article
      id={getMilestoneDomId(result.id)}
      data-milestone-id={result.id}
      className={cn(
        "scroll-mt-4 overflow-hidden rounded-xl border transition-colors",
        isHighlighted && "orion-highlight-flash",
      )}
      style={{
        backgroundColor: "var(--bg-surface)",
        borderColor: isHighlighted
          ? pal.milestone.border
          : isStale
            ? pal.amber.border
            : "var(--border-subtle)",
        boxShadow: "var(--shadow-card)",
      }}
    >
      {/* Collapsible Header */}
      <div
        className={cn(
          "flex items-center justify-between gap-2 px-4 py-3 transition-colors hover:bg-[var(--bg-hover)]/45",
          !collapsed && "border-b",
        )}
        style={{
          borderColor: "var(--border-subtle)",
        }}
      >
        <button
          type="button"
          aria-expanded={!collapsed}
          onClick={() => onToggleCollapse(result.id)}
          className="flex min-w-0 flex-1 cursor-pointer items-center gap-2.5 text-left"
        >
          {collapsed ? (
            <ChevronRight
              className="h-4 w-4 shrink-0"
              style={{ color: "var(--text-muted)" }}
            />
          ) : (
            <ChevronDown
              className="h-4 w-4 shrink-0"
              style={{ color: "var(--text-muted)" }}
            />
          )}

          <span
            className="shrink-0 rounded-md border px-1.5 py-0.5 font-mono text-[11px] font-semibold leading-none tabular-nums"
            style={{
              backgroundColor: pal.milestone.bg,
              borderColor: pal.milestone.border,
              color: pal.milestone.fg,
            }}
          >
            {result.id}
          </span>

          <h3
            className={cn(
              "text-[14px] font-semibold tracking-tight",
              collapsed && result.summary
                ? "max-w-[52%] shrink-0 truncate"
                : "min-w-0 truncate",
            )}
            style={{ color: "var(--text-primary)" }}
            title={result.title}
          >
            {result.title}
          </h3>

          <span
            className={cn(
              "inline-flex shrink-0 items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px] font-medium leading-none",
              statusMeta.isDraft && "border-dashed",
            )}
            style={{
              backgroundColor: statusMeta.bg,
              borderColor: statusMeta.border,
              color: statusMeta.fg,
            }}
          >
            <span
              className="h-1.5 w-1.5 shrink-0 rounded-full"
              style={{ backgroundColor: statusMeta.dot }}
              aria-hidden="true"
            />
            {statusMeta.label}
          </span>

          {collapsed && result.summary && (
            <span
              className="hidden min-w-0 flex-1 truncate text-[12px] md:inline"
              style={{ color: "var(--text-muted)" }}
              title={result.summary}
            >
              · {result.summary}
            </span>
          )}
        </button>

        <div className="flex shrink-0 items-center gap-2.5">
          {assetCount > 0 && (
            <span
              className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 font-mono text-[11px] tabular-nums"
              style={{
                backgroundColor: "var(--bg-elevated)",
                color: "var(--text-secondary)",
              }}
              title={tr("挂载资产数", "Linked assets")}
            >
              <Paperclip className="h-3 w-3" style={{ color: "var(--text-muted)" }} />
              {assetCount}
            </span>
          )}

          <span className="hidden text-[11px] tabular-nums sm:inline" style={{ color: "var(--text-muted)" }}>
            {fmtRelative(result.updatedAt)}
          </span>

          {isStale && (
            <button
              type="button"
              className="orion-btn-secondary h-7 px-2 text-[11px]"
              onClick={() =>
                void onCopyPrompt(
                  buildUpdateSingleResultPrompt(sessionId, result, isEn),
                  tr("已复制 {id} 重算指令", "Copied recompute prompt for {id}", {
                    id: result.id,
                  }),
                )
              }
            >
              <Copy className="h-3 w-3" style={{ color: pal.amber.fg }} />
              <span className="hidden sm:inline">{tr("复制重算指令", "Copy Recompute")}</span>
            </button>
          )}
        </div>
      </div>

      {/* Expanded Body — Single clean surface, hairline dividers, zero nested box soup */}
      {!collapsed && (
        <div className="px-4 py-3.5 space-y-3.5">
          {/* Summary & Upstream Dependencies */}
          {(result.summary || result.dependsOn.length > 0) && (
            <div className="space-y-2">
              {result.summary && (
                <p className="text-[13px] leading-relaxed" style={{ color: "var(--text-secondary)" }}>
                  {result.summary}
                </p>
              )}

              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-[11.5px]" style={{ color: "var(--text-muted)" }}>
                  {tr("上游依赖", "Depends on")}
                </span>
                {result.dependsOn.length === 0 ? (
                  <span className="text-[11.5px]" style={{ color: "var(--text-muted)" }}>
                    · {tr("无显式前置依赖", "None")}
                  </span>
                ) : (
                  result.dependsOn.map((depId) => {
                    const d = decisions.find((item) => item.id === depId);
                    if (d) {
                      const needsAttention = d.status === "needs_changes";
                      const isPending = d.status === "pending_human";
                      const isTinted = needsAttention || isPending;
                      const dotColor = needsAttention
                        ? pal.rose.dot
                        : isPending
                          ? pal.amber.dot
                          : pal.sage.dot;
                      const idColor = needsAttention
                        ? pal.rose.fg
                        : isPending
                          ? pal.amber.fg
                          : pal.decision.fg;
                      const titleColor = needsAttention ? pal.rose.fg : pal.amber.fg;
                      return (
                        <button
                          key={depId}
                          type="button"
                          onClick={() => onJumpToDecision(d.id)}
                          title={`${d.id}: ${d.title}`}
                          className={cn(
                            "group inline-flex cursor-pointer items-center gap-1.5 rounded-md border px-2 py-0.5 text-[11px] transition-colors",
                            isTinted
                              ? "hover:border-[var(--border-strong)] hover:opacity-90"
                              : "border-[var(--border-subtle)] bg-[var(--bg-elevated)] hover:border-[var(--border-strong)] hover:bg-[var(--bg-hover)]",
                          )}
                          style={
                            isTinted
                              ? {
                                  backgroundColor: needsAttention ? pal.rose.bg : pal.amber.bg,
                                  borderColor: needsAttention ? pal.rose.border : pal.amber.border,
                                }
                              : undefined
                          }
                        >
                          <span
                            className="h-1.5 w-1.5 shrink-0 rounded-full"
                            style={{ backgroundColor: dotColor }}
                            aria-hidden="true"
                          />
                          <span
                            className="font-mono font-semibold tabular-nums"
                            style={{ color: idColor }}
                          >
                            {d.id}
                          </span>
                          <span
                            className={cn(
                              "max-w-[180px] truncate transition-colors",
                              !isTinted &&
                                "text-[var(--text-secondary)] group-hover:text-[var(--text-primary)]",
                            )}
                            style={isTinted ? { color: titleColor } : undefined}
                          >
                            {d.title}
                          </span>
                        </button>
                      );
                    }
                    const r = results.find((item) => item.id === depId);
                    if (r) {
                      const depStale = r.status === "stale";
                      return (
                        <button
                          key={depId}
                          type="button"
                          onClick={() => onJumpToResult(r.id)}
                          title={`${r.id}: ${r.title}`}
                          className={cn(
                            "group inline-flex cursor-pointer items-center gap-1.5 rounded-md border px-2 py-0.5 text-[11px] transition-colors",
                            depStale
                              ? "hover:border-[var(--border-strong)] hover:opacity-90"
                              : "border-[var(--border-subtle)] bg-[var(--bg-elevated)] hover:border-[var(--border-strong)] hover:bg-[var(--bg-hover)]",
                          )}
                          style={
                            depStale
                              ? {
                                  backgroundColor: pal.amber.bg,
                                  borderColor: pal.amber.border,
                                }
                              : undefined
                          }
                        >
                          <span
                            className="h-1.5 w-1.5 shrink-0 rounded-full"
                            style={{
                              backgroundColor: depStale ? pal.amber.dot : pal.sage.dot,
                            }}
                            aria-hidden="true"
                          />
                          <span
                            className="font-mono font-semibold tabular-nums"
                            style={{
                              color: depStale ? pal.amber.fg : pal.milestone.fg,
                            }}
                          >
                            {r.id}
                          </span>
                          <span
                            className={cn(
                              "max-w-[180px] truncate transition-colors",
                              !depStale &&
                                "text-[var(--text-secondary)] group-hover:text-[var(--text-primary)]",
                            )}
                            style={depStale ? { color: pal.amber.fg } : undefined}
                          >
                            {r.title}
                          </span>
                        </button>
                      );
                    }
                    return (
                      <span
                        key={depId}
                        className="inline-flex items-center rounded-md border px-2 py-0.5 font-mono text-[11px] tabular-nums"
                        style={{
                          backgroundColor: "var(--bg-elevated)",
                          borderColor: "var(--border-subtle)",
                          color: "var(--text-muted)",
                        }}
                      >
                        {depId}
                      </span>
                    );
                  })
                )}
              </div>
            </div>
          )}

          {/* Stale Notice — calm amber bar */}
          {isStale && result.staleReasons.length > 0 && (
            <div
              className="space-y-1 rounded-lg border px-3 py-2 text-[12px]"
              style={{
                backgroundColor: pal.amber.bg,
                borderColor: pal.amber.border,
              }}
            >
              <div className="flex items-center gap-1.5 font-medium" style={{ color: pal.amber.fg }}>
                <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                <span>{tr("受上游决策变更影响，需重算更新", "Marked stale after upstream decision change")}</span>
              </div>
              {result.staleReasons.map((sr, idx) => (
                <div key={idx} className="leading-snug" style={{ color: "var(--text-secondary)" }}>
                  <button
                    type="button"
                    className="mr-1.5 cursor-pointer font-mono font-medium underline underline-offset-2"
                    style={{ color: pal.amber.fg }}
                    onClick={() => onJumpToDecision(sr.decisionId)}
                  >
                    {sr.decisionId}
                  </button>
                  <span>{sr.feedback || sr.reason}</span>
                  {sr.viaPath.length > 1 && (
                    <span className="ml-1.5 font-mono text-[11px]" style={{ color: "var(--text-muted)" }}>
                      [{sr.viaPath.join(" → ")}]
                    </span>
                  )}
                </div>
              ))}
            </div>
          )}

          {/* 4 Plain-Language Sections — Editorial Hairline Rows */}
          <div
            className="border-t"
            style={{
              borderColor: "var(--border-subtle)",
            }}
          >
            {sections.map((sec, idx) => (
              <div
                key={sec.num}
                className={cn(
                  "grid grid-cols-1 gap-1.5 py-3 sm:grid-cols-[184px_minmax(0,1fr)] sm:gap-5",
                  idx < sections.length - 1 && "border-b",
                )}
                style={{ borderColor: "var(--border-subtle)" }}
              >
                <div className="flex items-center gap-2 self-start pt-0.5">
                  <span
                    className="inline-flex h-[18px] min-w-[22px] shrink-0 items-center justify-center rounded px-1 font-mono text-[10.5px] font-semibold leading-none tabular-nums"
                    style={{
                      backgroundColor: pal.milestone.bgSubtle,
                      color: pal.milestone.fg,
                    }}
                  >
                    {sec.num}
                  </span>
                  <h4
                    className="text-[12px] font-semibold leading-snug"
                    style={{ color: "var(--text-primary)", opacity: 0.88 }}
                  >
                    {sec.title}
                  </h4>
                </div>
                <div className="min-w-0">
                  {sec.content?.trim() ? (
                    <MarkdownView content={sec.content} className="text-[13px]" />
                  ) : (
                    <span className="text-[12px]" style={{ color: "var(--text-muted)" }}>
                      —
                    </span>
                  )}
                </div>
              </div>
            ))}
          </div>

          {/* Attached Evidences */}
          {result.evidences.length > 0 && (
            <div
              className="space-y-2.5 border-t pt-3.5"
              style={{ borderColor: "var(--border-subtle)" }}
            >
              <div className="flex items-center gap-2">
                <span
                  className="text-[11.5px] font-semibold"
                  style={{ color: "var(--text-secondary)" }}
                >
                  {tr("挂载图表与证据", "Linked Figures & Evidence")}
                </span>
                <span
                  className="font-mono text-[11px] tabular-nums"
                  style={{ color: "var(--text-muted)" }}
                >
                  {result.evidences.length}
                </span>
              </div>
              <div className="grid grid-cols-1 gap-2.5 md:grid-cols-2">
                {result.evidences.map((ev) => (
                  <EvidenceItemCard
                    key={ev.assetId || ev.path}
                    sessionId={sessionId}
                    evidence={ev}
                    pal={pal}
                    onPreviewFile={onPreviewFile}
                    onOpenPath={onOpenPath}
                  />
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </article>
  );
}

export function ResultsTab({
  sessionId,
  results,
  assets,
  decisions,
  workspace,
  taskDir,
  scanScopeLabel,
  scannedScopeDirs,
  availableSubDirs,
  hasScannedAssets,
  focusId,
  busyScan,
  busyClearScanned,
  lastScanSummary,
  onScanWorkspace,
  onClearScannedAssets,
  onJumpToDecision,
  onJumpToResult,
  onPreviewFile,
  onOpenPath,
  onCopyPrompt,
  onInvokeAiTask,
  jumpRequest,
  onActiveSectionChange,
}: ResultsTabProps) {
  const { tr, isEn } = useI18n();
  const { resolvedTheme } = useTheme();
  const pal = OMIC_PALETTE[resolvedTheme];
  const reducedMotion = useReducedMotion();
  const rootRef = useRef<HTMLDivElement | null>(null);
  const lastJumpNonceRef = useRef<number | null>(null);
  const lastFocusIdRef = useRef<string | null>(null);
  const suppressTrackUntilRef = useRef<number>(0);
  const lastActiveRef = useRef<string | null>(null);
  const onActiveChangeRef = useRef(onActiveSectionChange);
  onActiveChangeRef.current = onActiveSectionChange;

  const [collapsedMap, setCollapsedMap] = useState<Record<string, boolean>>({});
  const [flashMilestoneId, setFlashMilestoneId] = useState<string | null>(null);
  const [fileTypeFilter, setFileTypeFilter] = useState<ResultFileTypeFilter>("all");
  const [fileSearchQuery, setFileSearchQuery] = useState("");

  const staleResults = useMemo(
    () => results.filter((r) => r.status === "stale"),
    [results],
  );

  const figureAssets = useMemo(
    () => assets.filter((a) => a.category === "result"),
    [assets],
  );

  const fileTypeOptions = useMemo(
    () => buildResultFileTypeOptions(figureAssets),
    [figureAssets],
  );

  const effectiveFileTypeFilter = useMemo(
    () => resolveActiveResultFileFilter(fileTypeFilter, figureAssets),
    [fileTypeFilter, figureAssets],
  );

  const filteredFigureAssets = useMemo(
    () => filterResultFiles(figureAssets, effectiveFileTypeFilter, fileSearchQuery),
    [figureAssets, effectiveFileTypeFilter, fileSearchQuery],
  );

  // Sync filter state back to "all" whenever the selected category empties (e.g. after rescan/clear)
  useEffect(() => {
    if (effectiveFileTypeFilter !== fileTypeFilter) {
      setFileTypeFilter(effectiveFileTypeFilter);
    }
  }, [effectiveFileTypeFilter, fileTypeFilter]);

  // Reset collapse & file filter state when switching sessions
  useEffect(() => {
    setCollapsedMap({});
    setFlashMilestoneId(null);
    setFileTypeFilter("all");
    setFileSearchQuery("");
    lastActiveRef.current = null;
    lastFocusIdRef.current = null;
  }, [sessionId]);

  // Clear highlight flash timer cleanly
  useEffect(() => {
    if (!flashMilestoneId) return;
    const timer = window.setTimeout(() => setFlashMilestoneId(null), 1500);
    return () => window.clearTimeout(timer);
  }, [flashMilestoneId]);

  const allCollapsed = useMemo(
    () => results.length > 0 && results.every((r) => Boolean(collapsedMap[r.id])),
    [results, collapsedMap],
  );

  const handleToggleCollapse = useCallback((milestoneId: string) => {
    setCollapsedMap((prev) => ({ ...prev, [milestoneId]: !prev[milestoneId] }));
  }, []);

  const handleToggleAll = useCallback(() => {
    if (allCollapsed) {
      setCollapsedMap({});
    } else {
      const next: Record<string, boolean> = {};
      for (const r of results) {
        next[r.id] = true;
      }
      setCollapsedMap(next);
    }
  }, [allCollapsed, results]);

  const reportActiveSection = useCallback((nextId: string | null) => {
    if (lastActiveRef.current === nextId) return;
    lastActiveRef.current = nextId;
    onActiveChangeRef.current?.(nextId);
  }, []);

  // Scroll to element after expansion frame commits
  const scrollToDomId = useCallback((domId: string, highlightId?: string) => {
    suppressTrackUntilRef.current = Date.now() + 650;
    window.requestAnimationFrame(() => {
      window.requestAnimationFrame(() => {
        const el = document.getElementById(domId);
        if (el) {
          el.scrollIntoView({ behavior: "smooth", block: "start" });
          if (highlightId) {
            setFlashMilestoneId(highlightId);
          }
        }
      });
    });
  }, []);

  // Support focusId from cross-tab navigation (auto-expand + smooth scroll)
  useEffect(() => {
    if (!focusId) {
      lastFocusIdRef.current = null;
      return;
    }
    if (lastFocusIdRef.current === focusId) return;
    if (!results.some((r) => r.id === focusId)) return;
    lastFocusIdRef.current = focusId;
    setCollapsedMap((prev) => (prev[focusId] ? { ...prev, [focusId]: false } : prev));
    reportActiveSection(focusId);
    scrollToDomId(getMilestoneDomId(focusId), focusId);
  }, [focusId, results, reportActiveSection, scrollToDomId]);

  // Support sidebar outline jump requests
  useEffect(() => {
    if (!jumpRequest) return;
    if (lastJumpNonceRef.current === jumpRequest.nonce) return;
    lastJumpNonceRef.current = jumpRequest.nonce;

    if (jumpRequest.targetType === "files") {
      reportActiveSection(FILES_SECTION_ID);
      scrollToDomId(FILES_DOM_ID);
      return;
    }

    const milestoneId = jumpRequest.milestoneId;
    if (milestoneId && results.some((r) => r.id === milestoneId)) {
      setCollapsedMap((prev) => (prev[milestoneId] ? { ...prev, [milestoneId]: false } : prev));
      reportActiveSection(milestoneId);
      scrollToDomId(getMilestoneDomId(milestoneId), milestoneId);
    }
  }, [jumpRequest, results, reportActiveSection, scrollToDomId]);

  // Track active section in scroll viewport for left sidebar outline highlight
  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const scroller = findScrollContainer(root);

    const computeActive = () => {
      if (Date.now() < suppressTrackUntilRef.current) return;

      const targets: Array<{ id: string; el: HTMLElement }> = [];
      for (const r of results) {
        const el = document.getElementById(getMilestoneDomId(r.id));
        if (el) targets.push({ id: r.id, el });
      }
      const filesEl = document.getElementById(FILES_DOM_ID);
      if (filesEl) targets.push({ id: FILES_SECTION_ID, el: filesEl });

      if (targets.length === 0) {
        reportActiveSection(null);
        return;
      }

      if (scroller) {
        const atBottom =
          scroller.scrollHeight > scroller.clientHeight + 20 &&
          scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 28;
        if (atBottom && filesEl) {
          reportActiveSection(FILES_SECTION_ID);
          return;
        }
      }

      const viewportTop = scroller ? scroller.getBoundingClientRect().top : 0;
      const anchorOffset = viewportTop + 120;

      let activeId = targets[0].id;
      for (const item of targets) {
        const rect = item.el.getBoundingClientRect();
        if (rect.top <= anchorOffset) {
          activeId = item.id;
        } else {
          break;
        }
      }
      reportActiveSection(activeId);
    };

    computeActive();

    let rafId: number | null = null;
    const onScroll = () => {
      if (rafId !== null) return;
      rafId = window.requestAnimationFrame(() => {
        rafId = null;
        computeActive();
      });
    };

    const scrollTarget: EventTarget = scroller ?? window;
    scrollTarget.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("resize", onScroll, { passive: true });

    return () => {
      scrollTarget.removeEventListener("scroll", onScroll);
      window.removeEventListener("resize", onScroll);
      if (rafId !== null) window.cancelAnimationFrame(rafId);
    };
  }, [
    results,
    figureAssets.length,
    effectiveFileTypeFilter,
    filteredFigureAssets.length,
    collapsedMap,
    reportActiveSection,
  ]);

  return (
    <div ref={rootRef} className="space-y-4">
      {/* Top Action Row */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <h3 className="text-[13.5px] font-semibold" style={{ color: "var(--text-primary)" }}>
            {tr("阶段解读里程碑", "Milestone Interpretations")}
          </h3>
          <span
            className="rounded border px-1.5 py-0.5 font-mono text-[10.5px] tabular-nums"
            style={{
              backgroundColor: "var(--bg-elevated)",
              borderColor: "var(--border-subtle)",
              color: "var(--text-muted)",
            }}
          >
            {results.length}
          </span>
        </div>

        <div className="flex items-center gap-1.5">
          {results.length > 0 && (
            <button
              type="button"
              className="orion-btn-ghost h-7 px-2 text-[11.5px]"
              onClick={handleToggleAll}
            >
              {allCollapsed ? (
                <>
                  <ChevronsUpDown className="h-3.5 w-3.5" />
                  <span>{tr("全部展开", "Expand All")}</span>
                </>
              ) : (
                <>
                  <ChevronsDownUp className="h-3.5 w-3.5" />
                  <span>{tr("全部折叠", "Collapse All")}</span>
                </>
              )}
            </button>
          )}

          <button
            type="button"
            className="orion-btn-secondary h-7 px-2.5 text-[11.5px]"
            onClick={() => onInvokeAiTask({ taskKind: "organize_milestone" })}
          >
            <Sparkles className="h-3.5 w-3.5" style={{ color: pal.milestone.fg }} />
            <span>{tr("整理阶段解读", "Organize Milestone")}</span>
          </button>
        </div>
      </div>

      <ScanControlsBar
        hasWorkspace={Boolean(workspace)}
        taskDir={taskDir}
        scanScopeLabel={scanScopeLabel}
        scannedScopeDirs={scannedScopeDirs}
        availableSubDirs={availableSubDirs}
        hasScannedAssets={hasScannedAssets}
        busyScan={busyScan}
        busyClearScanned={busyClearScanned}
        lastScanSummary={lastScanSummary}
        onScanWorkspace={onScanWorkspace}
        onClearScannedAssets={onClearScannedAssets}
      />

      {/* Global Stale Banner — restrained amber */}
      {staleResults.length > 0 && (
        <section
          role="alert"
          className="flex flex-wrap items-center justify-between gap-3 rounded-xl border px-4 py-2.5"
          style={{
            backgroundColor: pal.amber.bg,
            borderColor: pal.amber.border,
          }}
        >
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5 text-[12.5px] font-medium" style={{ color: pal.amber.fg }}>
              <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
              <span>
                {tr(
                  "有 {count} 项下游结果因上游决策调整待重算",
                  "{count} downstream result(s) marked stale after upstream decision changes",
                  { count: staleResults.length },
                )}
              </span>
            </div>
            <p className="mt-0.5 truncate text-[11.5px]" style={{ color: "var(--text-secondary)" }}>
              {staleResults.map((r) => `${r.id} (${r.title})`).join(" · ")}
            </p>
          </div>
          <button
            type="button"
            className="orion-btn-secondary h-7 shrink-0 px-2.5 text-[11.5px]"
            onClick={() =>
              void onCopyPrompt(
                buildUpdateAllStalePrompt(sessionId, staleResults, isEn),
                tr("已复制全部过期结果重算指令", "Copied recompute-all-stale prompt"),
              )
            }
          >
            <Copy className="h-3 w-3" style={{ color: pal.amber.fg }} />
            <span>{tr("复制按 DAG 重算指令", "Copy Recompute All Stale")}</span>
          </button>
        </section>
      )}

      {/* Milestones */}
      {results.length === 0 ? (
        <div className="orion-card">
          <EmptyState
            compact
            icon={<CheckCircle2 className="h-5 w-5" />}
            title={tr("暂无阶段解读里程碑", "No milestone cards published yet")}
            description={tr(
              "完成一阶段分析后，可点击右上角「整理阶段解读」生成草稿，或由外部 AI 调用 omicwork_publish_milestone 发布。",
              "Click \"Organize Milestone\" above to draft a milestone interpretation, or publish via omicwork_publish_milestone from your AI harness.",
            )}
          />
        </div>
      ) : (
        <div className="space-y-3">
          {results.map((r) => (
            <MilestoneCard
              key={r.id}
              sessionId={sessionId}
              result={r}
              decisions={decisions}
              results={results}
              pal={pal}
              collapsed={Boolean(collapsedMap[r.id])}
              isHighlighted={focusId === r.id || flashMilestoneId === r.id}
              onToggleCollapse={handleToggleCollapse}
              onJumpToDecision={onJumpToDecision}
              onJumpToResult={onJumpToResult}
              onPreviewFile={onPreviewFile}
              onOpenPath={onOpenPath}
              onCopyPrompt={onCopyPrompt}
            />
          ))}
        </div>
      )}

      {/* Figures & Output Files Gallery */}
      <section
        id={FILES_DOM_ID}
        data-section-id={FILES_SECTION_ID}
        className="scroll-mt-4 space-y-3 border-t pt-4"
        style={{ borderColor: "var(--border-subtle)" }}
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <h3 className="text-[13.5px] font-semibold" style={{ color: "var(--text-primary)" }}>
              {tr("图表与结果文件", "Figures & Output Files")}
            </h3>
            <span
              className="rounded border px-1.5 py-0.5 font-mono text-[10.5px] tabular-nums"
              style={{
                backgroundColor: "var(--bg-elevated)",
                borderColor: "var(--border-subtle)",
                color: "var(--text-muted)",
              }}
            >
              {filteredFigureAssets.length === figureAssets.length
                ? figureAssets.length
                : `${filteredFigureAssets.length} / ${figureAssets.length}`}
            </span>
          </div>

          {figureAssets.length > 0 && (
            <div className="relative w-full sm:w-56">
              <Search
                className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2"
                style={{ color: "var(--text-muted)" }}
              />
              <input
                type="text"
                value={fileSearchQuery}
                onChange={(e) => setFileSearchQuery(e.target.value)}
                aria-label={tr("搜索图表与结果文件", "Search figures and result files")}
                placeholder={tr("筛选文件名或格式...", "Filter files or extension...")}
                className={cn(
                  "orion-input h-7 w-full pl-8 text-[11.5px]",
                  fileSearchQuery ? "pr-7" : "pr-2.5",
                )}
              />
              {fileSearchQuery && (
                <button
                  type="button"
                  onClick={() => setFileSearchQuery("")}
                  aria-label={tr("清空文件搜索", "Clear file filter")}
                  className="orion-btn-ghost absolute top-1/2 right-1 h-5 w-5 -translate-y-1/2 p-0"
                >
                  <X className="h-3 w-3" />
                </button>
              )}
            </div>
          )}
        </div>

        {/* File Type Filter Pills */}
        {figureAssets.length > 0 && (
          <div
            role="tablist"
            aria-label={tr("按文件类型筛选结果文件", "Filter result files by type")}
            className="flex flex-wrap items-center gap-1.5"
          >
            {fileTypeOptions.map((opt) => {
              const active = effectiveFileTypeFilter === opt.id;
              const PillIcon = opt.id === "all" ? null : getFileTypeIcon(opt.id);
              return (
                <button
                  key={opt.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  data-active={active ? "true" : "false"}
                  data-ripple="true"
                  onClick={() => setFileTypeFilter(opt.id)}
                  className={cn(
                    "relative inline-flex cursor-pointer items-center gap-1.5 rounded-lg border px-2.5 py-1 text-[11.5px] leading-none transition-colors",
                    active
                      ? "font-semibold"
                      : "font-medium hover:border-[var(--border-strong)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]",
                  )}
                  style={{
                    backgroundColor: active ? "transparent" : "var(--bg-surface)",
                    borderColor: active ? "transparent" : "var(--border-subtle)",
                    color: active ? "var(--text-primary)" : "var(--text-secondary)",
                  }}
                >
                  {active &&
                    (reducedMotion ? (
                      <span
                        aria-hidden="true"
                        className="pointer-events-none absolute inset-0 rounded-lg border"
                        style={{
                          backgroundColor: pal.milestone.bg,
                          borderColor: pal.milestone.border,
                        }}
                      />
                    ) : (
                      <ActivePill
                        layoutId={`omicwork-results-file-type-pill-${sessionId}`}
                        className="pointer-events-none absolute inset-0 rounded-lg border"
                        style={{
                          backgroundColor: pal.milestone.bg,
                          borderColor: pal.milestone.border,
                        }}
                      />
                    ))}
                  {PillIcon && (
                    <PillIcon
                      className="relative z-10 h-3 w-3 shrink-0"
                      style={{ color: active ? pal.milestone.fg : "var(--text-muted)" }}
                    />
                  )}
                  <span className="relative z-10 whitespace-nowrap">
                    {isEn ? opt.labelEn : opt.labelZh}
                  </span>
                  <span
                    className="relative z-10 rounded px-1 py-0.5 font-mono text-[10px] leading-none tabular-nums"
                    style={
                      active
                        ? {
                            backgroundColor: pal.milestone.bgSubtle,
                            color: pal.milestone.fg,
                          }
                        : {
                            backgroundColor: "var(--bg-elevated)",
                            color: "var(--text-muted)",
                          }
                    }
                  >
                    {opt.count}
                  </span>
                </button>
              );
            })}
          </div>
        )}

        {figureAssets.length === 0 ? (
          <div className="orion-card">
            <EmptyState
              compact
              icon={<ImageIcon className="h-5 w-5" />}
              title={tr("暂无图表或输出文件", "No figures or output files")}
              description={tr(
                "点击上方「扫描工作区」或发布里程碑后，PNG/PDF/SVG 图表和结果表会在此以画廊方式展示。",
                "Scan the workspace or publish milestones to view figures and output tables here.",
              )}
            />
          </div>
        ) : (
          <AnimatePresence mode="wait" initial={false}>
            <motion.div
              key={effectiveFileTypeFilter}
              initial={reducedMotion ? { opacity: 0 } : { opacity: 0, y: 6 }}
              animate={{ opacity: 1, y: 0 }}
              exit={reducedMotion ? { opacity: 0 } : { opacity: 0, y: -4 }}
              transition={{
                duration: reducedMotion ? 0.08 : 0.18,
                ease: GALLERY_EASE,
              }}
            >
              {filteredFigureAssets.length === 0 ? (
                <div className="orion-card">
                  <EmptyState
                    compact
                    icon={<Search className="h-5 w-5" />}
                    title={tr("当前筛选条件下暂无匹配文件", "No matching files for current filter")}
                    description={tr(
                      "可以清空搜索词或切换到「全部」查看该会话的全部结果文件。",
                      "Clear the search text or switch back to All to view every output file.",
                    )}
                    action={
                      <button
                        type="button"
                        className="orion-btn-secondary h-7 px-2.5 text-[11.5px]"
                        onClick={() => {
                          setFileTypeFilter("all");
                          setFileSearchQuery("");
                        }}
                      >
                        {tr("重置筛选", "Reset filters")}
                      </button>
                    }
                  />
                </div>
              ) : (
                (() => {
                  let imageThumbCount = 0;
                  return (
                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
                      {filteredFigureAssets.map((asset) => {
                        const isInlineImage = asset.previewKind === "image" && asset.exists;
                        const autoLoadThumb = isInlineImage && imageThumbCount < 12;
                        if (isInlineImage) imageThumbCount += 1;
                        return (
                          <FigureGalleryTile
                            key={asset.id}
                            sessionId={sessionId}
                            asset={asset}
                            pal={pal}
                            autoLoadThumb={autoLoadThumb}
                            onPreviewFile={onPreviewFile}
                            onOpenPath={onOpenPath}
                          />
                        );
                      })}
                    </div>
                  );
                })()
              )}
            </motion.div>
          </AnimatePresence>
        )}
      </section>
    </div>
  );
}
