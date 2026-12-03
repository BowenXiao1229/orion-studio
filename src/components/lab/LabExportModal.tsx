import { useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  Archive,
  BookOpen,
  Calendar,
  Check,
  CheckCircle2,
  Download,
  ExternalLink,
  FileCode2,
  FileText,
  FlaskConical,
  FolderOpen,
  Image as ImageIcon,
  Loader2,
  Printer,
  StickyNote,
} from "lucide-react";
import { isTauriRuntime, labLogList, saveFile, topicList } from "../../lib/tauri";
import {
  formatFileSize,
  labDailyNoteListV2,
  labExportAllRecords,
  labExportOpenPath,
  labExportPreviewHtml,
  labExportSummary,
  type LabExportFormat,
  type LabExportResult,
  type LabExportSummary,
} from "../../lib/labApi";
import { useI18n } from "../I18nContext";
import { Modal, todayIsoDate } from "../SharedUi";

interface LabExportModalProps {
  open: boolean;
  initialDate?: string | null;
  onClose: () => void;
  onToast?: (msg: string) => void;
}

const UNASSIGNED_TOKEN = "__unassigned__";

function shiftDateDays(baseIso: string, delta: number): string {
  const parts = baseIso.split("-").map(Number);
  if (parts.length !== 3 || parts.some(Number.isNaN)) return todayIsoDate();
  const d = new Date(parts[0], parts[1] - 1, parts[2]);
  d.setDate(d.getDate() + delta);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export function LabExportModal({
  open,
  initialDate,
  onClose,
  onToast,
}: LabExportModalProps) {
  const { locale, isEn, tr } = useI18n();

  const [scopeMode, setScopeMode] = useState<"all" | "custom">("all");
  const [dateFrom, setDateFrom] = useState<string>(() => shiftDateDays(todayIsoDate(), -29));
  const [dateTo, setDateTo] = useState<string>(() => todayIsoDate());
  const [researchLine, setResearchLine] = useState<string>("");
  const [researchLines, setResearchLines] = useState<string[]>([]);

  const [includeNotes, setIncludeNotes] = useState(true);
  const [includeLogs, setIncludeLogs] = useState(true);
  const [includeSops, setIncludeSops] = useState(false);

  const [format, setFormat] = useState<LabExportFormat>("markdown_zip");
  const [embedImages, setEmbedImages] = useState(true);
  const [customTitle, setCustomTitle] = useState("");

  const [summary, setSummary] = useState<LabExportSummary | null>(null);
  const [loadingSummary, setLoadingSummary] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [printingFallback, setPrintingFallback] = useState(false);
  const [result, setResult] = useState<LabExportResult | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Load research lines when modal opens
  useEffect(() => {
    if (!open) return;
    setResult(null);
    setErrorMsg(null);
    if (!isTauriRuntime()) return;

    let cancelled = false;
    void (async () => {
      try {
        const [topics, logs, notes] = await Promise.all([
          topicList().catch(() => []),
          labLogList().catch(() => []),
          labDailyNoteListV2({ limit: 500 }).catch(() => []),
        ]);
        if (cancelled) return;
        const set = new Set<string>();
        for (const t of topics) if (t.name.trim()) set.add(t.name.trim());
        for (const l of logs) if (l.researchLine.trim()) set.add(l.researchLine.trim());
        for (const n of notes) if (n.researchLine.trim()) set.add(n.researchLine.trim());
        setResearchLines(Array.from(set).sort((a, b) => a.localeCompare(b)));
      } catch {
        // ignore
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [open]);

  const effectiveDateFrom = scopeMode === "custom" ? dateFrom.trim() || null : null;
  const effectiveDateTo = scopeMode === "custom" ? dateTo.trim() || null : null;
  const invalidDateRange =
    scopeMode === "custom" &&
    Boolean(effectiveDateFrom) &&
    Boolean(effectiveDateTo) &&
    (effectiveDateFrom as string) > (effectiveDateTo as string);

  // Fetch live export summary counts whenever filter scope changes
  useEffect(() => {
    if (!open || invalidDateRange) return;
    if (!isTauriRuntime()) {
      setSummary({
        notesCount: 0,
        imagesCount: 0,
        logsCount: 0,
        sopsCount: 0,
        dateMin: null,
        dateMax: null,
      });
      return;
    }

    let cancelled = false;
    setLoadingSummary(true);
    void (async () => {
      try {
        const data = await labExportSummary({
          dateFrom: effectiveDateFrom,
          dateTo: effectiveDateTo,
          researchLine: researchLine || null,
          // Query all three buckets so every checkbox always shows its live available count
          includeNotes: true,
          includeLogs: true,
          includeSops: true,
        });
        if (!cancelled) {
          setSummary(data);
        }
      } catch (err) {
        if (!cancelled) {
          setErrorMsg(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (!cancelled) setLoadingSummary(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [open, effectiveDateFrom, effectiveDateTo, researchLine, invalidDateRange]);

  const selectedCounts = useMemo(() => {
    const notes = includeNotes ? (summary?.notesCount ?? 0) : 0;
    const images = includeNotes ? (summary?.imagesCount ?? 0) : 0;
    const logs = includeLogs ? (summary?.logsCount ?? 0) : 0;
    const sops = includeSops ? (summary?.sopsCount ?? 0) : 0;
    return {
      notes,
      images,
      logs,
      sops,
      totalRecords: notes + logs + sops,
    };
  }, [includeNotes, includeLogs, includeSops, summary]);

  const anySectionSelected = includeNotes || includeLogs || includeSops;
  const canExport =
    !exporting &&
    !loadingSummary &&
    !invalidDateRange &&
    anySectionSelected &&
    (summary === null || selectedCounts.totalRecords > 0);

  function applyQuickRange(kind: "today" | "day" | "7d" | "30d") {
    const today = todayIsoDate();
    setScopeMode("custom");
    setResult(null);
    setErrorMsg(null);
    if (kind === "today") {
      setDateFrom(today);
      setDateTo(today);
    } else if (kind === "day" && initialDate) {
      setDateFrom(initialDate);
      setDateTo(initialDate);
    } else if (kind === "7d") {
      setDateFrom(shiftDateDays(today, -6));
      setDateTo(today);
    } else {
      setDateFrom(shiftDateDays(today, -29));
      setDateTo(today);
    }
  }

  function buildDefaultFilename(fmt: LabExportFormat): string {
    const stamp =
      scopeMode === "custom" && (effectiveDateFrom || effectiveDateTo)
        ? `${effectiveDateFrom ?? "start"}_to_${effectiveDateTo ?? "now"}`
        : todayIsoDate();
    const ext = fmt === "markdown_zip" ? "zip" : fmt === "pdf" ? "pdf" : "json";
    return `Orion_LabRecords_${stamp}.${ext}`;
  }

  async function handleExport() {
    if (!canExport) return;
    if (!isTauriRuntime()) {
      setErrorMsg(
        tr(
          "导出实验记录需要在 Orion Studio 桌面端执行。",
          "Exporting lab records requires the Orion Studio desktop app.",
        ),
      );
      return;
    }

    setErrorMsg(null);
    setResult(null);

    const filterMeta: Record<LabExportFormat, { name: string; extensions: string[] }> = {
      markdown_zip: {
        name: tr("Markdown 压缩包 (*.zip)", "Markdown Archive (*.zip)"),
        extensions: ["zip"],
      },
      pdf: {
        name: tr("PDF 实验报告 (*.pdf)", "PDF Lab Report (*.pdf)"),
        extensions: ["pdf"],
      },
      json: {
        name: tr("JSON 完整备份 (*.json)", "JSON Backup (*.json)"),
        extensions: ["json"],
      },
    };

    const outputPath = await saveFile({
      title: tr("导出实验记录", "Export Lab Records"),
      defaultPath: buildDefaultFilename(format),
      filters: [filterMeta[format]],
    });
    if (!outputPath) return;

    setExporting(true);
    try {
      const res = await labExportAllRecords({
        outputPath,
        format,
        title: customTitle.trim() || null,
        locale,
        dateFrom: effectiveDateFrom,
        dateTo: effectiveDateTo,
        researchLine: researchLine || null,
        includeNotes,
        includeLogs,
        includeSops,
        embedImages: format === "json" ? embedImages : false,
      });
      setResult(res);
      if (res.ok) {
        onToast?.(res.message);
      } else {
        setErrorMsg(res.message);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setExporting(false);
    }
  }

  async function handleFallbackPrintPdf() {
    if (printingFallback || !isTauriRuntime()) return;
    setPrintingFallback(true);
    setErrorMsg(null);
    try {
      const html = await labExportPreviewHtml({
        title: customTitle.trim() || null,
        locale,
        dateFrom: effectiveDateFrom,
        dateTo: effectiveDateTo,
        researchLine: researchLine || null,
        includeNotes,
        includeLogs,
        includeSops,
      });
      const iframe = document.createElement("iframe");
      iframe.style.position = "fixed";
      iframe.style.right = "0";
      iframe.style.bottom = "0";
      iframe.style.width = "0";
      iframe.style.height = "0";
      iframe.style.border = "0";
      iframe.setAttribute("aria-hidden", "true");
      document.body.appendChild(iframe);

      const doc = iframe.contentWindow?.document;
      if (!doc || !iframe.contentWindow) {
        document.body.removeChild(iframe);
        throw new Error(tr("无法初始化打印预览容器", "Unable to initialize print preview frame"));
      }
      doc.open();
      doc.write(html);
      doc.close();

      const cleanup = () => {
        if (iframe.parentNode) {
          iframe.parentNode.removeChild(iframe);
        }
      };

      iframe.contentWindow.onafterprint = cleanup;
      window.setTimeout(() => {
        try {
          iframe.contentWindow?.focus();
          iframe.contentWindow?.print();
        } finally {
          window.setTimeout(cleanup, 60_000);
        }
      }, 250);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setPrintingFallback(false);
    }
  }

  const formatOptions: Array<{
    id: LabExportFormat;
    title: string;
    ext: string;
    desc: string;
    icon: typeof Archive;
  }> = [
    {
      id: "markdown_zip",
      title: tr("Markdown + 图片压缩包", "Markdown + Images ZIP"),
      ext: ".zip",
      desc: tr(
        "按日期分组生成 Markdown 文档，并打包全部随手记原图，兼容 Obsidian / Typora。",
        "Date-grouped Markdown files with all original images bundled; Obsidian & Typora ready.",
      ),
      icon: Archive,
    },
    {
      id: "pdf",
      title: tr("原生排版 PDF 报告", "Publication-Grade PDF"),
      ext: ".pdf",
      desc: tr(
        "内嵌所有随手记截图与实验步骤清单，生成可打印、可归档的完整实验报告。",
        "Embeds all note images and step checklists into a clean printable lab report.",
      ),
      icon: FileText,
    },
    {
      id: "json",
      title: tr("结构化 JSON 备份", "Structured JSON Archive"),
      ext: ".json",
      desc: tr(
        "完整导出结构化字段（支持可选 Base64 内嵌图片），便于脚本分析与长期备份。",
        "Full structured JSON export with optional Base64 embedded images for backup or analysis.",
      ),
      icon: FileCode2,
    },
  ];

  return (
    <Modal
      open={open}
      onClose={onClose}
      size="lg"
      title={
        <span className="inline-flex items-center gap-2">
          <Download className="h-4 w-4 text-[var(--accent)]" />
          <span>{tr("导出实验记录", "Export Lab Records")}</span>
        </span>
      }
      subtitle={tr(
        "将随手记（含粘贴图片）、实验执行记录与可选 SOP 一键打包归档",
        "Export quick notes (with pasted images), experiment logs, and optional SOPs",
      )}
      footer={
        <div className="flex w-full flex-wrap items-center justify-between gap-2">
          <div className="text-[11px] text-[var(--text-muted)]">
            {loadingSummary ? (
              <span className="inline-flex items-center gap-1.5">
                <Loader2 className="h-3 w-3 animate-spin text-[var(--accent)]" />
                {tr("统计记录数量中...", "Counting matching records...")}
              </span>
            ) : summary ? (
              <span>
                {tr(
                  "已选：{notes} 随手记（{images} 图）· {logs} 实验 · {sops} SOP",
                  "Selected: {notes} notes ({images} imgs) · {logs} logs · {sops} SOPs",
                  {
                    notes: selectedCounts.notes,
                    images: selectedCounts.images,
                    logs: selectedCounts.logs,
                    sops: selectedCounts.sops,
                  },
                )}
              </span>
            ) : null}
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="orion-btn-secondary h-8 rounded-xl px-3.5 text-xs"
            >
              {tr("关闭", "Close")}
            </button>
            <button
              type="button"
              disabled={!canExport}
              onClick={() => void handleExport()}
              className="orion-btn-primary h-8 rounded-xl px-4 text-xs font-semibold disabled:opacity-45"
            >
              {exporting ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Download className="h-3.5 w-3.5" />
              )}
              {exporting
                ? tr("正在导出...", "Exporting...")
                : tr("选择位置并导出", "Choose Location & Export")}
            </button>
          </div>
        </div>
      }
    >
      <div className="space-y-4">
        {/* 1. Scope & Filters */}
        <section className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/70 p-3.5">
          <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-semibold text-[var(--text-primary)]">
              {tr("1. 导出范围", "1. Export Scope")}
            </span>
            {summary?.dateMin && summary?.dateMax && (
              <span className="rounded-md bg-[var(--bg-surface)] px-2 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
                {summary.dateMin === summary.dateMax
                  ? summary.dateMin
                  : `${summary.dateMin} ~ ${summary.dateMax}`}
              </span>
            )}
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label className="mb-1 block text-[11px] text-[var(--text-muted)]">
                {tr("时间范围", "Time Range")}
              </label>
              <div className="inline-flex w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-0.5">
                <button
                  type="button"
                  onClick={() => {
                    setScopeMode("all");
                    setResult(null);
                    setErrorMsg(null);
                  }}
                  className={`flex-1 rounded-lg py-1.5 text-xs font-medium transition-colors ${
                    scopeMode === "all"
                      ? "bg-[var(--accent)] text-white shadow-2xs"
                      : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  {tr("全部时间", "All Time")}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setScopeMode("custom");
                    setResult(null);
                    setErrorMsg(null);
                  }}
                  className={`flex-1 rounded-lg py-1.5 text-xs font-medium transition-colors ${
                    scopeMode === "custom"
                      ? "bg-[var(--accent)] text-white shadow-2xs"
                      : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  {tr("自定义日期", "Custom Range")}
                </button>
              </div>
            </div>

            <div>
              <label className="mb-1 block text-[11px] text-[var(--text-muted)]">
                {tr("研究线筛选", "Research Line")}
              </label>
              <select
                value={researchLine}
                onChange={(e) => {
                  setResearchLine(e.target.value);
                  setResult(null);
                }}
                className="h-8.5 w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
              >
                <option value="">{tr("全部研究线", "All Research Lines")}</option>
                {researchLines.map((line) => (
                  <option key={line} value={line}>
                    {line}
                  </option>
                ))}
                <option value={UNASSIGNED_TOKEN}>{tr("未归类记录", "Unassigned Only")}</option>
              </select>
            </div>
          </div>

          {scopeMode === "custom" && (
            <div className="mt-3 space-y-2 border-t border-[var(--border-subtle)] pt-3">
              <div className="flex flex-wrap items-center gap-2">
                <div className="flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1">
                  <Calendar className="h-3.5 w-3.5 text-[var(--accent)]" />
                  <input
                    type="date"
                    value={dateFrom}
                    onChange={(e) => setDateFrom(e.target.value)}
                    className="bg-transparent font-mono text-xs text-[var(--text-primary)] outline-none"
                  />
                </div>
                <span className="text-xs text-[var(--text-muted)]">→</span>
                <div className="flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1">
                  <Calendar className="h-3.5 w-3.5 text-[var(--accent)]" />
                  <input
                    type="date"
                    value={dateTo}
                    onChange={(e) => setDateTo(e.target.value)}
                    className="bg-transparent font-mono text-xs text-[var(--text-primary)] outline-none"
                  />
                </div>

                <div className="flex flex-wrap items-center gap-1">
                  {initialDate && initialDate !== todayIsoDate() && (
                    <button
                      type="button"
                      onClick={() => applyQuickRange("day")}
                      className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-[10px] text-[var(--text-secondary)] hover:border-[var(--accent)] hover:text-[var(--accent)]"
                    >
                      {tr("仅 {d}", "{d} only", { d: initialDate })}
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => applyQuickRange("today")}
                    className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-[10px] text-[var(--text-secondary)] hover:border-[var(--accent)] hover:text-[var(--accent)]"
                  >
                    {tr("今天", "Today")}
                  </button>
                  <button
                    type="button"
                    onClick={() => applyQuickRange("7d")}
                    className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-[10px] text-[var(--text-secondary)] hover:border-[var(--accent)] hover:text-[var(--accent)]"
                  >
                    {tr("近 7 天", "Last 7d")}
                  </button>
                  <button
                    type="button"
                    onClick={() => applyQuickRange("30d")}
                    className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-[10px] text-[var(--text-secondary)] hover:border-[var(--accent)] hover:text-[var(--accent)]"
                  >
                    {tr("近 30 天", "Last 30d")}
                  </button>
                </div>
              </div>
              {invalidDateRange && (
                <p className="text-[11px] text-[var(--danger,#ef4444)]">
                  {tr("开始日期不能晚于结束日期", "Start date cannot be later than end date")}
                </p>
              )}
            </div>
          )}
        </section>

        {/* 2. Content Selection with live counts */}
        <section className="space-y-2">
          <div className="text-xs font-semibold text-[var(--text-primary)]">
            {tr("2. 导出内容", "2. Content to Include")}
          </div>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
            {[
              {
                key: "notes",
                checked: includeNotes,
                onToggle: () => setIncludeNotes((v) => !v),
                icon: StickyNote,
                title: tr("实验随手记", "Quick Notes"),
                countText: summary
                  ? tr("{n} 条 · {imgs} 张图", "{n} notes · {imgs} imgs", {
                      n: summary.notesCount,
                      imgs: summary.imagesCount,
                    })
                  : "—",
              },
              {
                key: "logs",
                checked: includeLogs,
                onToggle: () => setIncludeLogs((v) => !v),
                icon: FlaskConical,
                title: tr("实验执行日志", "Experiment Logs"),
                countText: summary
                  ? tr("{n} 条记录", "{n} logs", { n: summary.logsCount })
                  : "—",
              },
              {
                key: "sops",
                checked: includeSops,
                onToggle: () => setIncludeSops((v) => !v),
                icon: BookOpen,
                title: tr("SOP 知识库", "SOP Library"),
                countText: summary
                  ? tr("{n} 份协议", "{n} SOPs", { n: summary.sopsCount })
                  : "—",
              },
            ].map((item) => {
              const Icon = item.icon;
              return (
                <button
                  key={item.key}
                  type="button"
                  onClick={item.onToggle}
                  className={`flex items-start gap-2.5 rounded-xl border p-3 text-left transition-colors ${
                    item.checked
                      ? "border-[var(--accent)]/60 bg-[var(--accent-soft)]/50"
                      : "border-[var(--border-subtle)] bg-[var(--bg-canvas)]/50 hover:border-[var(--border-strong)]"
                  }`}
                >
                  <div
                    className={`mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded border transition-colors ${
                      item.checked
                        ? "border-[var(--accent)] bg-[var(--accent)] text-white"
                        : "border-[var(--border-strong)] bg-[var(--bg-surface)]"
                    }`}
                  >
                    {item.checked && <Check className="h-3 w-3" />}
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--text-primary)]">
                      <Icon className="h-3.5 w-3.5 text-[var(--accent)]" />
                      <span className="truncate">{item.title}</span>
                    </div>
                    <div className="mt-0.5 text-[11px] tabular-nums text-[var(--text-muted)]">
                      {loadingSummary ? "..." : item.countText}
                    </div>
                  </div>
                </button>
              );
            })}
          </div>
          {!anySectionSelected && (
            <p className="text-[11px] text-amber-500">
              {tr("请至少勾选一项导出内容", "Please select at least one content type")}
            </p>
          )}
        </section>

        {/* 3. Format Selection */}
        <section className="space-y-2">
          <div className="text-xs font-semibold text-[var(--text-primary)]">
            {tr("3. 导出格式", "3. Export Format")}
          </div>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
            {formatOptions.map((opt) => {
              const Icon = opt.icon;
              const active = format === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => {
                    setFormat(opt.id);
                    setResult(null);
                    setErrorMsg(null);
                  }}
                  className={`flex flex-col rounded-xl border p-3 text-left transition-all ${
                    active
                      ? "border-[var(--accent)] bg-[var(--accent-soft)]/55 ring-1 ring-[var(--accent)]/35"
                      : "border-[var(--border-subtle)] bg-[var(--bg-canvas)]/50 hover:border-[var(--border-strong)]"
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--text-primary)]">
                      <Icon className="h-3.5 w-3.5 text-[var(--accent)]" />
                      <span>{opt.title}</span>
                    </div>
                    <span className="rounded bg-[var(--bg-surface)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
                      {opt.ext}
                    </span>
                  </div>
                  <p className="mt-1.5 text-[11px] leading-relaxed text-[var(--text-secondary)]">
                    {opt.desc}
                  </p>
                </button>
              );
            })}
          </div>

          <div className="grid grid-cols-1 gap-2.5 pt-1 sm:grid-cols-2">
            <div>
              <label className="mb-1 block text-[11px] text-[var(--text-muted)]">
                {tr("报告标题（可选）", "Report Title (Optional)")}
              </label>
              <input
                type="text"
                value={customTitle}
                onChange={(e) => setCustomTitle(e.target.value)}
                placeholder={
                  isEn
                    ? "Laboratory Notebook & Experiment Report"
                    : "Orion Studio 实验中心综合记录报告"
                }
                className="h-8 w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none focus:border-[var(--accent)]"
              />
            </div>

            {format === "json" && (
              <div className="flex items-end pb-1">
                <label className="inline-flex cursor-pointer items-center gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 py-1.5 text-xs text-[var(--text-primary)]">
                  <input
                    type="checkbox"
                    checked={embedImages}
                    onChange={(e) => setEmbedImages(e.target.checked)}
                    className="h-3.5 w-3.5 accent-[var(--accent)]"
                  />
                  <ImageIcon className="h-3.5 w-3.5 text-[var(--accent)]" />
                  <span>{tr("将图片转为 Base64 内嵌到 JSON", "Embed images as Base64 in JSON")}</span>
                </label>
              </div>
            )}
          </div>
        </section>

        {/* Result / Error Banners */}
        {errorMsg && (
          <div className="rounded-xl border border-amber-500/40 bg-amber-500/10 p-3 text-xs text-amber-500">
            <div className="flex items-start gap-2">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
              <div className="min-w-0 flex-1 space-y-2">
                <p className="leading-relaxed">{errorMsg}</p>
                {result?.fallbackRecommended && (
                  <button
                    type="button"
                    disabled={printingFallback}
                    onClick={() => void handleFallbackPrintPdf()}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-amber-500/50 bg-amber-500/15 px-3 py-1.5 text-xs font-semibold text-amber-400 transition-colors hover:bg-amber-500/25 disabled:opacity-50"
                  >
                    {printingFallback ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Printer className="h-3.5 w-3.5" />
                    )}
                    {tr("打印预览 / 另存为 PDF", "Print Preview / Save as PDF")}
                  </button>
                )}
              </div>
            </div>
          </div>
        )}

        {result?.ok && (
          <div className="rounded-xl border border-emerald-500/35 bg-emerald-500/10 p-3.5">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="flex min-w-0 flex-1 items-start gap-2">
                <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-400" />
                <div className="min-w-0 flex-1">
                  <div className="text-xs font-semibold text-emerald-400">
                    {result.message}
                  </div>
                  <div className="mt-1 truncate font-mono text-[11px] text-[var(--text-secondary)]">
                    {result.outputPath}
                  </div>
                  <div className="mt-1 flex flex-wrap items-center gap-2 text-[10px] text-[var(--text-muted)]">
                    <span>{formatFileSize(result.fileSizeBytes)}</span>
                    {result.engine && <span>· {result.engine}</span>}
                  </div>
                </div>
              </div>

              <div className="flex shrink-0 items-center gap-1.5">
                <button
                  type="button"
                  onClick={() =>
                    void labExportOpenPath(result.outputPath, false).catch((e) =>
                      setErrorMsg(e instanceof Error ? e.message : String(e)),
                    )
                  }
                  className="inline-flex items-center gap-1 rounded-lg border border-emerald-500/40 bg-emerald-500/15 px-2.5 py-1.5 text-[11px] font-medium text-emerald-400 hover:bg-emerald-500/25"
                >
                  <ExternalLink className="h-3 w-3" />
                  {tr("打开文件", "Open File")}
                </button>
                <button
                  type="button"
                  onClick={() =>
                    void labExportOpenPath(result.outputPath, true).catch((e) =>
                      setErrorMsg(e instanceof Error ? e.message : String(e)),
                    )
                  }
                  className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-[11px] font-medium text-[var(--text-primary)] hover:border-[var(--accent)] hover:text-[var(--accent)]"
                >
                  <FolderOpen className="h-3 w-3" />
                  {tr("在文件夹中显示", "Show in Folder")}
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </Modal>
  );
}
