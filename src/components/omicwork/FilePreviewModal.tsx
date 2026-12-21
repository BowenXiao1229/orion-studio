import { useCallback, useEffect, useMemo, useState } from "react";
import {
  AlertCircle,
  Check,
  ChevronLeft,
  ChevronRight,
  Code2,
  Copy,
  ExternalLink,
  FileCode2,
  FileSpreadsheet,
  FileText,
  FolderOpen,
  Image as ImageIcon,
  Loader2,
  Maximize2,
  Minimize2,
  WrapText,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import type {
  FilePreviewResult,
  PreviewableFileKind,
  TablePreviewResult,
} from "../../types/omicwork";
import {
  copyTextToClipboard,
  formatOmicBytes,
  omicworkOpenPath,
  omicworkPreviewFile,
  omicworkPreviewTable,
  resolveOmicOpenTarget,
} from "../../lib/omicworkApi";
import { useI18n } from "../I18nContext";
import { useToast } from "../ToastContext";
import { Badge, MarkdownView, cn, getErrorMessage } from "../SharedUi";
import { SpringModal } from "../Motion";

export interface PreviewTarget {
  path: string;
  fileUri?: string;
  name?: string;
  previewKind?: PreviewableFileKind;
  external?: boolean;
  status?: "valid" | "stale";
  sizeBytes?: number;
}

export interface FilePreviewModalProps {
  open: boolean;
  sessionId: string | null;
  workspace?: string | null;
  target: PreviewTarget | null;
  onClose: () => void;
}

export function FilePreviewModal({
  open,
  sessionId,
  workspace,
  target,
  onClose,
}: FilePreviewModalProps) {
  const { tr } = useI18n();
  const toast = useToast();

  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [filePreview, setFilePreview] = useState<FilePreviewResult | null>(null);
  const [tablePreview, setTablePreview] = useState<TablePreviewResult | null>(null);
  const [tablePage, setTablePage] = useState(1);

  const [zoom, setZoom] = useState(1);
  const [fitImage, setFitImage] = useState(true);
  const [wrapLines, setWrapLines] = useState(false);
  const [rawMarkdown, setRawMarkdown] = useState(false);
  const [copiedPath, setCopiedPath] = useState(false);
  const [copiedContent, setCopiedContent] = useState(false);

  const isTableTarget = target?.previewKind === "table";

  const loadContent = useCallback(
    async (page = 1) => {
      if (!open || !sessionId || !target) return;
      setLoading(true);
      setError(null);
      try {
        if (target.previewKind === "table") {
          const tbl = await omicworkPreviewTable({
            sessionId,
            path: target.path,
            page,
            pageSize: 50,
          });
          setTablePreview(tbl);
          setFilePreview(null);
          setTablePage(tbl.page);
        } else {
          const file = await omicworkPreviewFile({
            sessionId,
            path: target.path,
          });
          setFilePreview(file);
          setTablePreview(null);
        }
      } catch (err) {
        setError(getErrorMessage(err));
      } finally {
        setLoading(false);
      }
    },
    [open, sessionId, target],
  );

  useEffect(() => {
    if (!open || !target) {
      setFilePreview(null);
      setTablePreview(null);
      setError(null);
      return;
    }
    setZoom(1);
    setFitImage(true);
    setRawMarkdown(false);
    setTablePage(1);
    void loadContent(1);
  }, [open, target, loadContent]);

  const resolvedName =
    filePreview?.name ||
    tablePreview?.name ||
    target?.name ||
    target?.path.split(/[\\/]/).pop() ||
    "";

  const resolvedSize = filePreview?.sizeBytes ?? target?.sizeBytes;
  const resolvedKind: PreviewableFileKind =
    tablePreview
      ? "table"
      : filePreview?.kind || target?.previewKind || "other";

  const codeLines = useMemo(() => {
    if (!filePreview?.content) return [];
    return filePreview.content.replace(/\r\n/g, "\n").split("\n");
  }, [filePreview?.content]);

  const handleCopyPath = async () => {
    if (!target?.path) return;
    const ok = await copyTextToClipboard(target.path);
    if (ok) {
      setCopiedPath(true);
      toast.success(tr("已复制文件路径", "File path copied"));
      window.setTimeout(() => setCopiedPath(false), 1800);
    }
  };

  const handleCopyContent = async () => {
    const content = filePreview?.content;
    if (!content) return;
    const ok = await copyTextToClipboard(content);
    if (ok) {
      setCopiedContent(true);
      toast.success(tr("已复制文件内容", "Content copied"));
      window.setTimeout(() => setCopiedContent(false), 1800);
    }
  };

  const handleOpenInOs = async (reveal: boolean) => {
    if (!target?.path) return;
    const openTarget =
      filePreview?.absPath ||
      tablePreview?.absPath ||
      resolveOmicOpenTarget(target.path, workspace, target.fileUri);
    try {
      await omicworkOpenPath(openTarget, reveal);
    } catch (err) {
      toast.error(getErrorMessage(err), tr("打开文件失败", "Failed to open path"));
    }
  };

  const HeaderIcon =
    resolvedKind === "image"
      ? ImageIcon
      : resolvedKind === "table"
        ? FileSpreadsheet
        : resolvedKind === "code" || resolvedKind === "json"
          ? FileCode2
          : FileText;

  return (
    <SpringModal
      open={open && Boolean(target)}
      onClose={onClose}
      closeOnBackdrop
      panelClassName="orion-modal-panel flex h-[86vh] w-[92vw] max-w-5xl flex-col overflow-hidden rounded-2xl"
      panelStyle={{
        backgroundColor: "var(--modal-bg, var(--bg-surface))",
        border: "var(--chrome-border-w, 1px) solid var(--modal-border, var(--border-strong))",
        boxShadow: "var(--shadow-modal)",
      }}
    >
      {/* Header */}
      <div
        className="orion-modal-header flex shrink-0 items-center justify-between gap-3 px-5 py-3.5"
        style={{
          borderBottom: "var(--chrome-border-w, 1px) solid var(--mac-hairline, var(--border-subtle))",
        }}
      >
        <div className="flex min-w-0 flex-1 items-center gap-2.5">
          <div
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border"
            style={{
              backgroundColor: "var(--bg-elevated)",
              borderColor: "var(--border-subtle)",
              color: "var(--accent)",
            }}
          >
            <HeaderIcon className="h-4 w-4" />
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <h2
                className="truncate text-[14px] font-semibold"
                style={{ color: "var(--text-primary)" }}
              >
                {resolvedName}
              </h2>
              {filePreview?.language && (
                <Badge variant="default" size="xs" className="font-mono">
                  {filePreview.language}
                </Badge>
              )}
              {tablePreview && (
                <Badge variant="accent" size="xs" className="font-mono">
                  {tablePreview.delimiter === "\t" ? "TSV" : "CSV"}
                </Badge>
              )}
              {typeof resolvedSize === "number" && (
                <Badge variant="muted" size="xs" className="tabular-nums">
                  {formatOmicBytes(resolvedSize)}
                </Badge>
              )}
              {target?.external && (
                <Badge variant="accent" size="xs">
                  {tr("外部只读", "External read-only")}
                </Badge>
              )}
              {target?.status === "stale" && (
                <Badge variant="amber" size="xs" dot>
                  {tr("待更新", "Stale")}
                </Badge>
              )}
            </div>
            {target?.path && (
              <button
                type="button"
                onClick={() => void handleCopyPath()}
                title={tr("点击复制完整路径", "Click to copy full path")}
                className="mt-0.5 flex max-w-full cursor-pointer items-center gap-1 truncate font-mono text-[11px] transition-opacity hover:opacity-80"
                style={{ color: "var(--text-muted)" }}
              >
                <span className="truncate">{target.path}</span>
                {copiedPath ? (
                  <Check className="h-3 w-3 shrink-0" style={{ color: "var(--emerald)" }} />
                ) : (
                  <Copy className="h-3 w-3 shrink-0 opacity-65" />
                )}
              </button>
            )}
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {resolvedKind === "image" && filePreview?.dataUri && (
            <div
              className="mr-1 flex items-center gap-0.5 rounded-lg border px-1 py-0.5"
              style={{
                backgroundColor: "var(--bg-elevated)",
                borderColor: "var(--border-subtle)",
              }}
            >
              <button
                type="button"
                className="orion-btn-ghost h-6 w-6 p-0"
                title={tr("缩小", "Zoom out")}
                onClick={() => {
                  setFitImage(false);
                  setZoom((z) => Math.max(0.25, Number((z - 0.25).toFixed(2))));
                }}
              >
                <ZoomOut className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                className="orion-btn-ghost h-6 px-1.5 font-mono text-[11px] tabular-nums"
                onClick={() => {
                  setFitImage(false);
                  setZoom(1);
                }}
                title={tr("重置缩放", "Reset zoom")}
              >
                {fitImage ? tr("适应", "Fit") : `${Math.round(zoom * 100)}%`}
              </button>
              <button
                type="button"
                className="orion-btn-ghost h-6 w-6 p-0"
                title={tr("放大", "Zoom in")}
                onClick={() => {
                  setFitImage(false);
                  setZoom((z) => Math.min(3, Number((z + 0.25).toFixed(2))));
                }}
              >
                <ZoomIn className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                className="orion-btn-ghost h-6 w-6 p-0"
                title={fitImage ? tr("原始尺寸", "Actual size") : tr("适应窗口", "Fit window")}
                onClick={() => {
                  setFitImage((f) => !f);
                  setZoom(1);
                }}
              >
                {fitImage ? (
                  <Maximize2 className="h-3.5 w-3.5" />
                ) : (
                  <Minimize2 className="h-3.5 w-3.5" />
                )}
              </button>
            </div>
          )}

          {resolvedKind === "markdown" && filePreview?.content && (
            <button
              type="button"
              className="orion-btn-secondary h-7 px-2.5 text-[11.5px]"
              onClick={() => setRawMarkdown((v) => !v)}
            >
              <Code2 className="h-3.5 w-3.5" />
              <span>{rawMarkdown ? tr("渲染视图", "Rendered") : tr("源码", "Raw")}</span>
            </button>
          )}

          {(resolvedKind === "code" ||
            resolvedKind === "json" ||
            resolvedKind === "text" ||
            (resolvedKind === "markdown" && rawMarkdown)) &&
            filePreview?.content && (
              <>
                <button
                  type="button"
                  className={cn(
                    "orion-btn-ghost h-7 px-2 text-[11.5px]",
                    wrapLines && "bg-[var(--bg-hover)] text-[var(--text-primary)]",
                  )}
                  onClick={() => setWrapLines((w) => !w)}
                  title={tr("切换自动换行", "Toggle line wrap")}
                >
                  <WrapText className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  className="orion-btn-secondary h-7 px-2.5 text-[11.5px]"
                  onClick={() => void handleCopyContent()}
                >
                  {copiedContent ? (
                    <Check className="h-3.5 w-3.5" style={{ color: "var(--emerald)" }} />
                  ) : (
                    <Copy className="h-3.5 w-3.5" />
                  )}
                  <span>{tr("复制内容", "Copy")}</span>
                </button>
              </>
            )}

          <button
            type="button"
            className="orion-btn-secondary h-7 px-2.5 text-[11.5px]"
            onClick={() => void handleOpenInOs(true)}
            title={tr("在系统文件管理器中定位", "Reveal in file manager")}
          >
            <FolderOpen className="h-3.5 w-3.5" />
            <span className="hidden sm:inline">{tr("定位文件", "Reveal")}</span>
          </button>

          <button
            type="button"
            className="orion-btn-primary h-7 px-2.5 text-[11.5px]"
            onClick={() => void handleOpenInOs(false)}
            title={tr("使用系统默认应用打开", "Open with system default app")}
          >
            <ExternalLink className="h-3.5 w-3.5" />
            <span className="hidden sm:inline">{tr("系统打开", "Open")}</span>
          </button>

          <button
            type="button"
            onClick={onClose}
            className="orion-modal-close orion-btn-ghost ml-1 p-1.5"
            aria-label={tr("关闭预览", "Close preview")}
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      </div>

      {/* Body */}
      <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
        {loading && !filePreview && !tablePreview ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-2.5">
            <Loader2 className="h-6 w-6 animate-spin" style={{ color: "var(--accent)" }} />
            <span className="text-[12.5px]" style={{ color: "var(--text-secondary)" }}>
              {tr("正在安全加载预览...", "Loading preview safely...")}
            </span>
          </div>
        ) : error ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
            <div
              className="flex h-11 w-11 items-center justify-center rounded-xl border"
              style={{
                backgroundColor: "var(--danger-soft)",
                borderColor: "var(--danger-border)",
                color: "var(--danger)",
              }}
            >
              <AlertCircle className="h-5 w-5" />
            </div>
            <div className="max-w-lg text-[13px] font-medium" style={{ color: "var(--text-primary)" }}>
              {tr("无法内联预览此文件", "Unable to preview this file inline")}
            </div>
            <p className="max-w-lg text-[12px] leading-relaxed" style={{ color: "var(--text-secondary)" }}>
              {error}
            </p>
            <div className="mt-1 flex items-center gap-2">
              <button
                type="button"
                className="orion-btn-primary h-8 px-3 text-[12px]"
                onClick={() => void handleOpenInOs(false)}
              >
                <ExternalLink className="h-3.5 w-3.5" />
                {tr("使用系统默认应用打开", "Open with System App")}
              </button>
              <button
                type="button"
                className="orion-btn-secondary h-8 px-3 text-[12px]"
                onClick={() => void handleOpenInOs(true)}
              >
                <FolderOpen className="h-3.5 w-3.5" />
                {tr("在文件夹中显示", "Reveal in Folder")}
              </button>
            </div>
          </div>
        ) : tablePreview ? (
          <div className="flex min-h-0 flex-1 flex-col">
            {/* Table Pagination Toolbar */}
            <div
              className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b px-4 py-2 text-[12px]"
              style={{
                borderColor: "var(--border-subtle)",
                backgroundColor: "var(--bg-elevated)",
              }}
            >
              <div className="flex flex-wrap items-center gap-2">
                <span className="tabular-nums" style={{ color: "var(--text-secondary)" }}>
                  {tr(
                    "第 {page} / {totalPages} 页 · 第 {startRow}–{endRow} 行（共 {totalRows} 行）",
                    "Page {page} / {totalPages} · Rows {startRow}–{endRow} of {totalRows}",
                    {
                      page: tablePreview.page,
                      totalPages: Math.max(1, tablePreview.totalPages),
                      startRow: tablePreview.startRow,
                      endRow: tablePreview.endRow,
                      totalRows: tablePreview.totalRows,
                    },
                  )}
                </span>
                {tablePreview.truncatedColumns && (
                  <Badge variant="amber" size="xs">
                    {tr("列数过多已截断展示", "Columns truncated")}
                  </Badge>
                )}
              </div>

              <div className="flex items-center gap-1.5">
                {loading && (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" style={{ color: "var(--accent)" }} />
                )}
                <button
                  type="button"
                  className="orion-btn-secondary h-7 px-2.5 text-[11.5px]"
                  disabled={loading || !tablePreview.hasPrev}
                  onClick={() => void loadContent(Math.max(1, tablePage - 1))}
                >
                  <ChevronLeft className="h-3.5 w-3.5" />
                  <span>{tr("上一页", "Prev")}</span>
                </button>
                <button
                  type="button"
                  className="orion-btn-secondary h-7 px-2.5 text-[11.5px]"
                  disabled={loading || !tablePreview.hasNext}
                  onClick={() => void loadContent(tablePage + 1)}
                >
                  <span>{tr("下一页", "Next")}</span>
                  <ChevronRight className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>

            {/* Table Grid */}
            {tablePreview.headers.length === 0 && tablePreview.rows.length === 0 ? (
              <div
                className="flex flex-1 items-center justify-center text-[13px]"
                style={{ color: "var(--text-muted)" }}
              >
                {tr("空表格文件", "Empty table file")}
              </div>
            ) : (
              <div className="min-h-0 flex-1 overflow-auto">
                <table className="w-full border-collapse text-left font-mono text-[12px]">
                  <thead className="sticky top-0 z-10">
                    <tr style={{ backgroundColor: "var(--bg-elevated)" }}>
                      <th
                        className="w-12 border-r border-b px-2.5 py-2 text-right text-[11px] font-medium tabular-nums select-none"
                        style={{
                          borderColor: "var(--border-subtle)",
                          color: "var(--text-muted)",
                        }}
                      >
                        #
                      </th>
                      {tablePreview.headers.map((header, idx) => (
                        <th
                          key={idx}
                          title={header}
                          className="max-w-[260px] truncate border-r border-b px-3 py-2 font-semibold whitespace-nowrap"
                          style={{
                            borderColor: "var(--border-subtle)",
                            color: "var(--text-primary)",
                          }}
                        >
                          {header || `col_${idx + 1}`}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {tablePreview.rows.map((row, rowIdx) => (
                      <tr
                        key={rowIdx}
                        className="transition-colors hover:bg-[var(--bg-hover)]"
                      >
                        <td
                          className="border-r border-b px-2.5 py-1.5 text-right text-[11px] tabular-nums select-none"
                          style={{
                            borderColor: "var(--border-subtle)",
                            color: "var(--text-muted)",
                            backgroundColor: "var(--bg-elevated)",
                          }}
                        >
                          {tablePreview.startRow + rowIdx}
                        </td>
                        {tablePreview.headers.map((_, colIdx) => {
                          const cell = row[colIdx] ?? "";
                          return (
                            <td
                              key={colIdx}
                              title={cell}
                              className="max-w-[280px] truncate border-r border-b px-3 py-1.5 whitespace-nowrap"
                              style={{
                                borderColor: "var(--border-subtle)",
                                color: "var(--text-secondary)",
                              }}
                            >
                              {cell}
                            </td>
                          );
                        })}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        ) : filePreview?.kind === "image" ? (
          filePreview.dataUri && filePreview.dataUri.startsWith("data:image/") ? (
            <div
              className="flex min-h-0 flex-1 items-center justify-center overflow-auto p-6"
              style={{ backgroundColor: "var(--bg-canvas)" }}
            >
              <img
                src={filePreview.dataUri}
                alt={filePreview.name}
                className="rounded-lg shadow-sm transition-transform duration-150"
                style={
                  fitImage
                    ? { maxWidth: "100%", maxHeight: "100%", objectFit: "contain" }
                    : {
                        transform: `scale(${zoom})`,
                        transformOrigin: "center center",
                      }
                }
              />
            </div>
          ) : (
            <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
              <ImageIcon className="h-10 w-10" style={{ color: "var(--text-muted)" }} />
              <p className="max-w-md text-[13px]" style={{ color: "var(--text-secondary)" }}>
                {filePreview.message ||
                  tr(
                    "图片体积较大，为保证界面流畅未内联加载，请直接用系统看图工具打开。",
                    "This image exceeds the inline preview cap. Open it directly with your system viewer.",
                  )}
              </p>
              <button
                type="button"
                className="orion-btn-primary h-8 px-3.5 text-[12px]"
                onClick={() => void handleOpenInOs(false)}
              >
                <ExternalLink className="h-3.5 w-3.5" />
                {tr("使用系统默认应用打开", "Open with System App")}
              </button>
            </div>
          )
        ) : filePreview?.kind === "markdown" &&
          typeof filePreview.content === "string" &&
          !rawMarkdown ? (
          <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5">
            {filePreview.truncated && (
              <div
                className="mb-3 rounded-lg border px-3 py-2 text-[12px]"
                style={{
                  backgroundColor: "var(--amber-soft)",
                  borderColor: "var(--amber-border)",
                  color: "var(--amber)",
                }}
              >
                {tr("文件较大，仅展示前部内容。", "File truncated for inline preview.")}
              </div>
            )}
            <MarkdownView content={filePreview.content} />
          </div>
        ) : typeof filePreview?.content === "string" ? (
          <div className="flex min-h-0 flex-1 flex-col">
            {filePreview.truncated && (
              <div
                className="shrink-0 border-b px-4 py-1.5 text-[11.5px]"
                style={{
                  backgroundColor: "var(--amber-soft)",
                  borderColor: "var(--amber-border)",
                  color: "var(--amber)",
                }}
              >
                {tr(
                  "文件超过内联预览体积上限，已截断展示。点击右上角「系统打开」查看完整文件。",
                  "File truncated for inline preview. Click Open above to view the full file.",
                )}
              </div>
            )}
            <div
              className="min-h-0 flex-1 overflow-auto p-4 font-mono text-[12px] leading-[1.62]"
              style={{ backgroundColor: "var(--bg-input)" }}
            >
              <table className="w-full border-collapse">
                <tbody>
                  {codeLines.map((line, idx) => (
                    <tr key={idx}>
                      <td
                        className="w-11 pr-3 text-right align-top text-[11px] tabular-nums select-none"
                        style={{ color: "var(--text-muted)" }}
                      >
                        {idx + 1}
                      </td>
                      <td
                        className={cn(
                          "select-text",
                          wrapLines ? "break-all whitespace-pre-wrap" : "whitespace-pre",
                        )}
                        style={{ color: "var(--text-primary)" }}
                      >
                        {line || "\u00A0"}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        ) : (
          <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
            <div
              className="flex h-12 w-12 items-center justify-center rounded-xl border"
              style={{
                backgroundColor: "var(--bg-elevated)",
                borderColor: "var(--border-subtle)",
                color: "var(--text-muted)",
              }}
            >
              <HeaderIcon className="h-6 w-6" />
            </div>
            <div className="text-[13.5px] font-medium" style={{ color: "var(--text-primary)" }}>
              {resolvedName}
            </div>
            <p className="max-w-md text-[12.5px] leading-relaxed" style={{ color: "var(--text-secondary)" }}>
              {filePreview?.message ||
                (isTableTarget
                  ? tr("暂无法解析此表格。", "Unable to parse this table.")
                  : tr(
                      "此二进制/专用生信格式（如 PDF / RDS / H5AD / BAM）不支持内联文本渲染，可直接用系统默认软件打开或定位到文件夹。",
                      "This binary or bioinformatics format (PDF / RDS / H5AD / BAM) cannot be rendered inline. Open it with a system application or reveal it in folder.",
                    ))}
            </p>
            <div className="mt-1 flex items-center gap-2">
              <button
                type="button"
                className="orion-btn-primary h-8 px-3.5 text-[12px]"
                onClick={() => void handleOpenInOs(false)}
              >
                <ExternalLink className="h-3.5 w-3.5" />
                {tr("使用系统应用打开", "Open with System App")}
              </button>
              <button
                type="button"
                className="orion-btn-secondary h-8 px-3.5 text-[12px]"
                onClick={() => void handleOpenInOs(true)}
              >
                <FolderOpen className="h-3.5 w-3.5" />
                {tr("在文件夹中显示", "Reveal in Folder")}
              </button>
            </div>
          </div>
        )}
      </div>
    </SpringModal>
  );
}
