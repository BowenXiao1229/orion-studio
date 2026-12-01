import { useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Copy,
  FileDown,
  FolderOpen,
  Loader2,
  Printer,
  Sparkles,
} from "lucide-react";
import type {
  Expense,
  ExpenseFilter,
  ExpensePdfExportResult,
  ResearchTopic,
} from "../../types/orion";
import { expenseExportPdf, isTauriRuntime, openPath, saveFile } from "../../lib/tauri";
import { Badge, Modal, cn, getErrorMessage, todayIsoDate } from "../SharedUi";
import { useI18n } from "../I18nContext";
import { useToast } from "../ToastContext";
import { AnimatedNumber } from "../Motion";
import {
  type AccountingPrintConfig,
  EXPENSE_STATUSES,
  UNASSIGNED_LINE_KEY,
  computeCurrencyTotals,
  filterExpensesLocally,
  formatBytes,
  formatCurrencyTotalsInline,
  sanitizeFilenamePart,
} from "./accountingMeta";

type ExportScopeMode = "by_lines" | "all" | "current_filter";

export interface ExpensePdfExportModalProps {
  open: boolean;
  topics: ResearchTopic[];
  allExpenses: Expense[];
  activeFilter: ExpenseFilter;
  activeResearchLine: string;
  onClose: () => void;
  onTriggerPrintFallback: (config: AccountingPrintConfig) => void;
}

interface LineOption {
  key: string;
  label: string;
  color: string;
  count: number;
  totalsText: string;
}

export function ExpensePdfExportModal({
  open,
  topics,
  allExpenses,
  activeFilter,
  activeResearchLine,
  onClose,
  onTriggerPrintFallback,
}: ExpensePdfExportModalProps) {
  const { tr, locale, isEn } = useI18n();
  const toast = useToast();

  const [scopeMode, setScopeMode] = useState<ExportScopeMode>("by_lines");
  const [selectedLines, setSelectedLines] = useState<string[]>([]);
  const [dateFrom, setDateFrom] = useState("");
  const [dateTo, setDateTo] = useState("");
  const [statusFilter, setStatusFilter] = useState("");

  const [title, setTitle] = useState("");
  const [titleEditedManually, setTitleEditedManually] = useState(false);
  const [orientation, setOrientation] = useState<"landscape" | "portrait">("landscape");
  const [includeImages, setIncludeImages] = useState(true);
  const [includeNotes, setIncludeNotes] = useState(true);

  const [exporting, setExporting] = useState(false);
  const [exportResult, setExportResult] = useState<ExpensePdfExportResult | null>(null);
  const [copiedPath, setCopiedPath] = useState(false);

  // Build available research line options with live item counts & currency subtotals
  const lineOptions = useMemo<LineOption[]>(() => {
    const byLine = new Map<string, Expense[]>();
    for (const exp of allExpenses) {
      const key = exp.researchLine.trim() || UNASSIGNED_LINE_KEY;
      const list = byLine.get(key) ?? [];
      list.push(exp);
      byLine.set(key, list);
    }

    const topicColorMap = new Map<string, string>();
    const options: LineOption[] = [];
    const seen = new Set<string>();

    for (const topic of topics) {
      const name = topic.name.trim();
      if (!name || seen.has(name)) continue;
      seen.add(name);
      topicColorMap.set(name, topic.color || "#2f81f7");
      const items = byLine.get(name) ?? [];
      options.push({
        key: name,
        label: name,
        color: topic.color || "#2f81f7",
        count: items.length,
        totalsText: items.length > 0 ? formatCurrencyTotalsInline(computeCurrencyTotals(items)) : "—",
      });
    }

    // Add any orphan lines present in expenses
    for (const [key, items] of byLine.entries()) {
      if (key === UNASSIGNED_LINE_KEY || seen.has(key)) continue;
      seen.add(key);
      options.push({
        key,
        label: key,
        color: topicColorMap.get(key) ?? "#64748b",
        count: items.length,
        totalsText: formatCurrencyTotalsInline(computeCurrencyTotals(items)),
      });
    }

    const unassigned = byLine.get(UNASSIGNED_LINE_KEY) ?? [];
    if (unassigned.length > 0 || activeResearchLine === UNASSIGNED_LINE_KEY) {
      options.push({
        key: UNASSIGNED_LINE_KEY,
        label: tr("未归类", "Unassigned"),
        color: "#64748b",
        count: unassigned.length,
        totalsText:
          unassigned.length > 0 ? formatCurrencyTotalsInline(computeCurrencyTotals(unassigned)) : "—",
      });
    }

    return options;
  }, [allExpenses, topics, activeResearchLine, tr]);

  const hasNonLinePageFilters = useMemo(() => {
    return Boolean(
      activeFilter.search?.trim() ||
        activeFilter.category?.trim() ||
        activeFilter.status?.trim() ||
        activeFilter.currency?.trim() ||
        activeFilter.dateFrom?.trim() ||
        activeFilter.dateTo?.trim(),
    );
  }, [activeFilter]);

  // Initialize modal state whenever opened
  useEffect(() => {
    if (!open) return;
    setExportResult(null);
    setCopiedPath(false);
    setTitleEditedManually(false);
    setDateFrom(activeFilter.dateFrom || "");
    setDateTo(activeFilter.dateTo || "");
    setStatusFilter(activeFilter.status || "");

    const allKeys = lineOptions.map((o) => o.key);
    if (activeResearchLine && activeResearchLine !== "__all__") {
      setScopeMode(hasNonLinePageFilters ? "current_filter" : "by_lines");
      setSelectedLines([activeResearchLine]);
    } else if (hasNonLinePageFilters) {
      setScopeMode("current_filter");
      setSelectedLines(allKeys);
    } else {
      setScopeMode(allKeys.length > 0 ? "by_lines" : "all");
      setSelectedLines(allKeys);
    }
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps

  // Compute effective IPC filter
  const effectiveFilter = useMemo<ExpenseFilter>(() => {
    if (scopeMode === "current_filter") {
      return { ...activeFilter };
    }
    const f: ExpenseFilter = {};
    if (scopeMode === "by_lines") {
      if (selectedLines.length === 1) {
        f.researchLine = selectedLines[0];
      } else if (selectedLines.length > 1) {
        f.researchLines = [...selectedLines];
      }
    }
    if (dateFrom.trim()) f.dateFrom = dateFrom.trim();
    if (dateTo.trim()) f.dateTo = dateTo.trim();
    if (statusFilter.trim()) f.status = statusFilter.trim();
    return f;
  }, [scopeMode, activeFilter, selectedLines, dateFrom, dateTo, statusFilter]);

  // Matched expenses for live preview & print fallback
  const matchedExpenses = useMemo(() => {
    if (scopeMode === "by_lines" && selectedLines.length === 0) {
      return [];
    }
    return filterExpensesLocally(allExpenses, effectiveFilter);
  }, [allExpenses, effectiveFilter, scopeMode, selectedLines.length]);

  const matchedTotals = useMemo(
    () => computeCurrencyTotals(matchedExpenses),
    [matchedExpenses],
  );

  // Auto-generate clean report title when selection changes
  const autoTitle = useMemo(() => {
    const base = tr("Orion Studio 实验账目明细", "Orion Studio Lab Expense Report");
    if (scopeMode === "all") {
      return tr(`${base}（全部研究线）`, `${base} (All Research Lines)`);
    }
    if (scopeMode === "current_filter") {
      if (activeResearchLine && activeResearchLine !== "__all__") {
        const lineName =
          activeResearchLine === UNASSIGNED_LINE_KEY
            ? tr("未归类", "Unassigned")
            : activeResearchLine;
        return `${base} — ${lineName}`;
      }
      return tr(`${base}（当前筛选）`, `${base} (Filtered View)`);
    }
    if (selectedLines.length === 0) return base;
    if (selectedLines.length === 1) {
      const only = selectedLines[0];
      const name = only === UNASSIGNED_LINE_KEY ? tr("未归类", "Unassigned") : only;
      return `${base} — ${name}`;
    }
    if (selectedLines.length === lineOptions.length && lineOptions.length > 0) {
      return tr(`${base}（全部研究线）`, `${base} (All Research Lines)`);
    }
    return tr(
      `${base}（{count} 条研究线）`,
      `${base} ({count} Research Lines)`,
      { count: selectedLines.length },
    );
  }, [scopeMode, selectedLines, lineOptions.length, activeResearchLine, tr]);

  useEffect(() => {
    if (!titleEditedManually) {
      setTitle(autoTitle);
    }
  }, [autoTitle, titleEditedManually]);

  const filterSummaryText = useMemo(() => {
    const parts: string[] = [];
    if (scopeMode === "by_lines") {
      if (selectedLines.length === 1) {
        const name =
          selectedLines[0] === UNASSIGNED_LINE_KEY
            ? tr("未归类", "Unassigned")
            : selectedLines[0];
        parts.push(tr("研究线：{name}", "Research Line: {name}", { name }));
      } else if (selectedLines.length > 1) {
        parts.push(
          tr("研究线：{count} 条", "Research Lines: {count}", {
            count: selectedLines.length,
          }),
        );
      }
    } else if (scopeMode === "all") {
      parts.push(tr("全部研究线", "All Research Lines"));
    } else {
      parts.push(tr("当前页面筛选", "Current Page Filters"));
    }

    if (effectiveFilter.dateFrom || effectiveFilter.dateTo) {
      parts.push(
        `${effectiveFilter.dateFrom || "..."} ~ ${effectiveFilter.dateTo || "..."}`,
      );
    }
    if (effectiveFilter.status) {
      const st = EXPENSE_STATUSES.find((s) => s.value === effectiveFilter.status);
      if (st) parts.push(tr("状态：{s}", "Status: {s}", { s: isEn ? st.en : st.zh }));
    }
    return parts.join(" · ");
  }, [scopeMode, selectedLines, effectiveFilter, isEn, tr]);

  const toggleLineSelection = (key: string) => {
    setSelectedLines((prev) =>
      prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key],
    );
  };

  const buildDefaultPdfFilename = () => {
    let scopePart = isEn ? "All" : "全部研究线";
    if (scopeMode === "by_lines" && selectedLines.length === 1) {
      scopePart =
        selectedLines[0] === UNASSIGNED_LINE_KEY
          ? isEn
            ? "Unassigned"
            : "未归类"
          : selectedLines[0];
    } else if (scopeMode === "by_lines" && selectedLines.length > 1 && selectedLines.length < lineOptions.length) {
      scopePart = isEn ? `${selectedLines.length}_Lines` : `${selectedLines.length}条研究线`;
    } else if (scopeMode === "current_filter" && activeResearchLine !== "__all__") {
      scopePart =
        activeResearchLine === UNASSIGNED_LINE_KEY
          ? isEn
            ? "Unassigned"
            : "未归类"
          : activeResearchLine;
    }
    const cleanScope = sanitizeFilenamePart(scopePart) || "Expenses";
    const prefix = isEn ? "Orion_Expenses" : "Orion_账目明细";
    return `${prefix}_${cleanScope}_${todayIsoDate()}.pdf`;
  };

  const handlePrintFallbackClick = () => {
    if (matchedExpenses.length === 0) {
      toast.warning(tr("当前条件没有可导出的账目", "No expenses match the selected criteria"));
      return;
    }
    onTriggerPrintFallback({
      title: title.trim() || autoTitle,
      orientation,
      includeImages,
      includeNotes,
      expenses: matchedExpenses,
      filterSummary: filterSummaryText,
    });
  };

  const handleExportPdf = async () => {
    if (matchedExpenses.length === 0) {
      toast.warning(tr("当前条件没有可导出的账目", "No expenses match the selected criteria"));
      return;
    }
    if (!isTauriRuntime()) {
      handlePrintFallbackClick();
      return;
    }

    const defaultName = buildDefaultPdfFilename();
    const outputPath = await saveFile({
      title: tr("导出账目 PDF 表格", "Export Expense PDF Table"),
      defaultPath: defaultName,
      filters: [{ name: tr("PDF 文档", "PDF Document"), extensions: ["pdf"] }],
    });
    if (!outputPath) return;

    const finalPath = outputPath.toLowerCase().endsWith(".pdf")
      ? outputPath
      : `${outputPath}.pdf`;

    setExporting(true);
    setExportResult(null);
    setCopiedPath(false);

    try {
      const res = await expenseExportPdf({
        outputPath: finalPath,
        filter: effectiveFilter,
        title: title.trim() || autoTitle,
        locale,
        includeImages,
        includeNotes,
        orientation,
      });
      setExportResult(res);
      if (res.ok) {
        toast.success(
          tr("已导出 {count} 条账目至 PDF", "Exported {count} expenses to PDF", {
            count: res.rowCount,
          }),
        );
      } else if (res.fallbackRecommended) {
        toast.warning(
          res.message ||
            tr(
              "未检测到无头浏览器引擎，推荐使用系统打印另存 PDF",
              "Headless PDF engine unavailable; use System Print fallback",
            ),
        );
      } else {
        toast.error(res.message || tr("PDF 导出未完成", "PDF export failed"));
      }
    } catch (err) {
      toast.error(getErrorMessage(err), tr("PDF 导出失败", "PDF export failed"));
    } finally {
      setExporting(false);
    }
  };

  const handleOpenExportedTarget = async (target: string, revealInFolder = false) => {
    const ok = await openPath(target, revealInFolder);
    if (!ok) {
      try {
        await navigator.clipboard.writeText(target);
        toast.info(
          revealInFolder
            ? tr("系统限制直接打开目录，已复制文件路径", "Copied file path to clipboard")
            : tr("系统限制直接打开文件，已复制 PDF 路径", "Copied PDF path to clipboard"),
        );
      } catch {
        toast.info(target);
      }
    }
  };

  const handleCopyPath = async (target: string) => {
    try {
      await navigator.clipboard.writeText(target);
      setCopiedPath(true);
      toast.success(tr("已复制文件路径", "Path copied"));
      window.setTimeout(() => setCopiedPath(false), 1800);
    } catch {
      toast.error(tr("复制失败", "Failed to copy"));
    }
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      size="lg"
      title={
        <span className="inline-flex items-center gap-2">
          <FileDown className="h-4 w-4" style={{ color: "var(--accent)" }} />
          {tr("导出账目 PDF 表格", "Export Expense PDF Table")}
        </span>
      }
      subtitle={tr(
        "按研究线一键生成清晰排版的 A4 账目明细表，包含商品缩略图、货号、实验用途与分币种汇总",
        "Generate a clean A4 ledger table by research line with thumbnails, catalog numbers, purposes, and totals",
      )}
      footer={
        <div className="flex w-full flex-wrap items-center justify-between gap-2">
          <button
            type="button"
            disabled={exporting || matchedExpenses.length === 0}
            onClick={handlePrintFallbackClick}
            className="orion-btn-secondary px-3 py-1.5 text-[12.5px]"
          >
            <Printer className="h-3.5 w-3.5" />
            {tr("系统打印 / 另存 PDF", "System Print / Save PDF")}
          </button>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              disabled={exporting}
              className="orion-btn-ghost px-3 py-1.5 text-[12.5px]"
            >
              {tr("关闭", "Close")}
            </button>
            <button
              type="button"
              disabled={exporting || matchedExpenses.length === 0}
              onClick={() => void handleExportPdf()}
              className="orion-btn-primary px-4 py-1.5 text-[13px]"
            >
              {exporting ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <FileDown className="h-3.5 w-3.5" />
              )}
              {exporting
                ? tr("正在生成 PDF...", "Generating PDF...")
                : tr("导出 PDF 表格", "Export PDF Table")}
            </button>
          </div>
        </div>
      }
    >
      <div className="space-y-4">
        {/* 1. Scope Selector */}
        <div className="space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-[12px] font-semibold" style={{ color: "var(--text-primary)" }}>
              {tr("选择导出范围", "Export Scope")}
            </span>
            <div className="orion-segment">
              <button
                type="button"
                data-active={scopeMode === "by_lines"}
                onClick={() => setScopeMode("by_lines")}
                className="orion-segment-item"
              >
                {tr("按研究线选择", "By Research Line")}
              </button>
              <button
                type="button"
                data-active={scopeMode === "all"}
                onClick={() => setScopeMode("all")}
                className="orion-segment-item"
              >
                {tr("全部研究线", "All Lines")}
              </button>
              <button
                type="button"
                data-active={scopeMode === "current_filter"}
                onClick={() => setScopeMode("current_filter")}
                className="orion-segment-item"
              >
                {tr("当前页面筛选", "Current Filter")}
              </button>
            </div>
          </div>

          {/* Interactive Research Line Checkboxes */}
          {scopeMode === "by_lines" && (
            <div
              className="rounded-xl border p-3"
              style={{
                backgroundColor: "var(--bg-elevated)",
                borderColor: "var(--border-subtle)",
              }}
            >
              <div className="mb-2 flex items-center justify-between gap-2">
                <span className="text-[11.5px]" style={{ color: "var(--text-secondary)" }}>
                  {tr(
                    "勾选需要导出的研究线（支持单选或多选汇总）：",
                    "Select one or more research lines to include:",
                  )}
                </span>
                <div className="flex items-center gap-2 text-[11px]">
                  <button
                    type="button"
                    onClick={() => setSelectedLines(lineOptions.map((o) => o.key))}
                    className="cursor-pointer font-medium hover:underline"
                    style={{ color: "var(--accent)" }}
                  >
                    {tr("全选", "Select All")}
                  </button>
                  <span style={{ color: "var(--border-strong)" }}>|</span>
                  <button
                    type="button"
                    onClick={() => setSelectedLines([])}
                    className="cursor-pointer hover:underline"
                    style={{ color: "var(--text-muted)" }}
                  >
                    {tr("清空", "Clear")}
                  </button>
                </div>
              </div>

              {lineOptions.length === 0 ? (
                <div className="py-4 text-center text-[12px]" style={{ color: "var(--text-muted)" }}>
                  {tr("暂无研究线或账目数据", "No research lines or expenses available")}
                </div>
              ) : (
                <div className="grid max-h-[190px] grid-cols-1 gap-2 overflow-y-auto pr-0.5 sm:grid-cols-2">
                  {lineOptions.map((opt) => {
                    const checked = selectedLines.includes(opt.key);
                    return (
                      <button
                        key={opt.key}
                        type="button"
                        onClick={() => toggleLineSelection(opt.key)}
                        className={cn(
                          "flex cursor-pointer items-center justify-between gap-2 rounded-lg border px-3 py-2 text-left transition-colors",
                          checked
                            ? "border-[var(--accent-border)] bg-[var(--accent-soft)]"
                            : "border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:border-[var(--border-strong)]",
                        )}
                      >
                        <div className="flex min-w-0 items-center gap-2">
                          <span
                            className="flex h-4 w-4 shrink-0 items-center justify-center rounded border"
                            style={{
                              borderColor: checked ? "var(--accent)" : "var(--border-strong)",
                              backgroundColor: checked ? "var(--accent)" : "transparent",
                              color: "#ffffff",
                            }}
                          >
                            {checked && <Check className="h-3 w-3" />}
                          </span>
                          <span
                            className="h-2.5 w-2.5 shrink-0 rounded-full"
                            style={{ backgroundColor: opt.color }}
                          />
                          <span
                            className="truncate text-[12.5px] font-medium"
                            style={{ color: "var(--text-primary)" }}
                          >
                            {opt.label}
                          </span>
                        </div>
                        <div className="shrink-0 text-right tabular-nums">
                          <div className="text-[11px] font-semibold" style={{ color: "var(--text-primary)" }}>
                            {opt.totalsText}
                          </div>
                          <div className="text-[10px]" style={{ color: "var(--text-muted)" }}>
                            {tr("{count} 条", "{count} items", { count: opt.count })}
                          </div>
                        </div>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {scopeMode === "current_filter" && (
            <div
              className="rounded-xl border px-3.5 py-2.5 text-[12px]"
              style={{
                backgroundColor: "var(--bg-elevated)",
                borderColor: "var(--border-subtle)",
                color: "var(--text-secondary)",
              }}
            >
              {tr(
                "将直接沿用当前页面的搜索词、分类、状态、币种、日期区间与研究线筛选条件。",
                "Uses the exact active search, category, status, currency, date range, and research line filters from the page.",
              )}
            </div>
          )}
        </div>

        {/* 2. Optional Date Range & Status inside modal */}
        {scopeMode !== "current_filter" && (
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div>
              <label className="mb-1 block text-[11px]" style={{ color: "var(--text-secondary)" }}>
                {tr("起始日期（可选）", "From Date (optional)")}
              </label>
              <input
                type="date"
                value={dateFrom}
                onChange={(e) => setDateFrom(e.target.value)}
                className="orion-input w-full px-2.5 py-1.5 tabular-nums text-[12.5px]"
              />
            </div>
            <div>
              <label className="mb-1 block text-[11px]" style={{ color: "var(--text-secondary)" }}>
                {tr("截止日期（可选）", "To Date (optional)")}
              </label>
              <input
                type="date"
                value={dateTo}
                onChange={(e) => setDateTo(e.target.value)}
                className="orion-input w-full px-2.5 py-1.5 tabular-nums text-[12.5px]"
              />
            </div>
            <div>
              <label className="mb-1 block text-[11px]" style={{ color: "var(--text-secondary)" }}>
                {tr("状态筛选（可选）", "Status Filter (optional)")}
              </label>
              <select
                value={statusFilter}
                onChange={(e) => setStatusFilter(e.target.value)}
                className="orion-input w-full px-2.5 py-1.5 text-[12.5px]"
              >
                <option value="">{tr("全部状态", "All Statuses")}</option>
                {EXPENSE_STATUSES.map((st) => (
                  <option key={st.value} value={st.value}>
                    {isEn ? st.en : st.zh}
                  </option>
                ))}
              </select>
            </div>
          </div>
        )}

        {/* 3. Report Layout & Title Options */}
        <div
          className="space-y-3 rounded-xl border p-3.5"
          style={{
            backgroundColor: "var(--bg-surface)",
            borderColor: "var(--border-subtle)",
          }}
        >
          <div>
            <div className="mb-1 flex items-center justify-between">
              <label className="text-[11.5px] font-medium" style={{ color: "var(--text-secondary)" }}>
                {tr("报表标题", "Report Title")}
              </label>
              {titleEditedManually && (
                <button
                  type="button"
                  onClick={() => {
                    setTitleEditedManually(false);
                    setTitle(autoTitle);
                  }}
                  className="text-[11px] hover:underline"
                  style={{ color: "var(--accent)" }}
                >
                  {tr("恢复自动标题", "Reset auto title")}
                </button>
              )}
            </div>
            <input
              type="text"
              value={title}
              onChange={(e) => {
                setTitle(e.target.value);
                setTitleEditedManually(true);
              }}
              className="orion-input w-full px-3 py-1.5 text-[13px]"
            />
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <span className="text-[12px]" style={{ color: "var(--text-secondary)" }}>
                {tr("纸张方向", "Orientation")}:
              </span>
              <div className="orion-segment">
                <button
                  type="button"
                  data-active={orientation === "landscape"}
                  onClick={() => setOrientation("landscape")}
                  className="orion-segment-item"
                >
                  {tr("横向 A4（推荐）", "Landscape A4")}
                </button>
                <button
                  type="button"
                  data-active={orientation === "portrait"}
                  onClick={() => setOrientation("portrait")}
                  className="orion-segment-item"
                >
                  {tr("纵向 A4", "Portrait A4")}
                </button>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-4 text-[12.5px]">
              <label
                className="inline-flex cursor-pointer items-center gap-1.5"
                style={{ color: "var(--text-primary)" }}
              >
                <input
                  type="checkbox"
                  checked={includeImages}
                  onChange={(e) => setIncludeImages(e.target.checked)}
                />
                {tr("包含商品图片", "Include Images")}
              </label>
              <label
                className="inline-flex cursor-pointer items-center gap-1.5"
                style={{ color: "var(--text-primary)" }}
              >
                <input
                  type="checkbox"
                  checked={includeNotes}
                  onChange={(e) => setIncludeNotes(e.target.checked)}
                />
                {tr("包含备注 / 发票号", "Include Notes & Invoice")}
              </label>
            </div>
          </div>
        </div>

        {/* 4. Live Match Summary Preview */}
        <div
          className="rounded-xl border px-4 py-3"
          style={{
            backgroundColor: matchedExpenses.length === 0 ? "var(--amber-soft)" : "var(--bg-elevated)",
            borderColor: matchedExpenses.length === 0 ? "var(--amber-border)" : "var(--border-subtle)",
          }}
        >
          {matchedExpenses.length === 0 ? (
            <div className="flex items-center gap-2 text-[12.5px]" style={{ color: "var(--amber)" }}>
              <AlertTriangle className="h-4 w-4 shrink-0" />
              <span>
                {tr(
                  "当前筛选范围内暂无匹配账目，请调整研究线或日期条件后再导出。",
                  "No expenses match this selection. Adjust the research lines or filters to export.",
                )}
              </span>
            </div>
          ) : (
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="space-y-0.5">
                <div className="flex items-center gap-2">
                  <Sparkles className="h-3.5 w-3.5" style={{ color: "var(--accent)" }} />
                  <span className="text-[12.5px] font-semibold" style={{ color: "var(--text-primary)" }}>
                    {tr("待导出明细预览", "Export Summary")}
                  </span>
                  <Badge variant="accent" size="xs" className="tabular-nums">
                    <AnimatedNumber value={matchedExpenses.length} />{" "}
                    {tr("条记录", "rows")}
                  </Badge>
                </div>
                <div className="text-[11.5px]" style={{ color: "var(--text-muted)" }}>
                  {filterSummaryText}
                </div>
              </div>

              <div className="text-right">
                <div className="text-[11px]" style={{ color: "var(--text-muted)" }}>
                  {tr("汇总金额", "Total Amount")}
                </div>
                <div
                  className="tabular-nums text-[15px] font-bold"
                  style={{ color: "var(--text-primary)" }}
                >
                  {formatCurrencyTotalsInline(matchedTotals)}
                </div>
              </div>
            </div>
          )}
        </div>

        {/* 5. Export Result Banner */}
        {exportResult && (
          <div
            className="space-y-2.5 rounded-xl border p-3.5"
            style={{
              backgroundColor: exportResult.ok ? "var(--emerald-soft)" : "var(--amber-soft)",
              borderColor: exportResult.ok ? "var(--emerald-border)" : "var(--amber-border)",
            }}
          >
            <div className="flex items-start gap-2.5">
              {exportResult.ok ? (
                <CheckCircle2
                  className="mt-0.5 h-4 w-4 shrink-0"
                  style={{ color: "var(--emerald)" }}
                />
              ) : (
                <AlertTriangle
                  className="mt-0.5 h-4 w-4 shrink-0"
                  style={{ color: "var(--amber)" }}
                />
              )}
              <div className="min-w-0 flex-1 space-y-1 text-[12px]">
                <div
                  className="font-semibold"
                  style={{ color: exportResult.ok ? "var(--emerald)" : "var(--amber)" }}
                >
                  {exportResult.ok
                    ? tr("PDF 表格导出成功", "PDF Table Exported")
                    : tr("需要使用打印备选方案", "Print Fallback Recommended")}
                </div>
                {exportResult.ok ? (
                  <>
                    <div
                      className="truncate font-mono text-[11px]"
                      style={{ color: "var(--text-primary)" }}
                      title={exportResult.outputPath}
                    >
                      {exportResult.outputPath}
                    </div>
                    <div className="text-[11px]" style={{ color: "var(--text-secondary)" }}>
                      {tr("{rows} 条记录 · {size} · 引擎：{engine}", "{rows} rows · {size} · Engine: {engine}", {
                        rows: exportResult.rowCount,
                        size: formatBytes(exportResult.fileSizeBytes),
                        engine: exportResult.engine || "headless",
                      })}
                    </div>
                  </>
                ) : (
                  <div style={{ color: "var(--text-primary)" }}>{exportResult.message}</div>
                )}
              </div>
            </div>

            {exportResult.ok ? (
              <div className="flex flex-wrap items-center gap-2 pl-6">
                <button
                  type="button"
                  onClick={() => void handleOpenExportedTarget(exportResult.outputPath, false)}
                  className="orion-btn-primary px-2.5 py-1 text-[11.5px]"
                >
                  <FileDown className="h-3 w-3" />
                  {tr("打开 PDF 文件", "Open PDF")}
                </button>
                <button
                  type="button"
                  onClick={() => void handleOpenExportedTarget(exportResult.outputPath, true)}
                  className="orion-btn-secondary px-2.5 py-1 text-[11.5px]"
                >
                  <FolderOpen className="h-3 w-3" />
                  {tr("打开所在目录", "Open Folder")}
                </button>
                <button
                  type="button"
                  onClick={() => void handleCopyPath(exportResult.outputPath)}
                  className="orion-btn-ghost px-2 py-1 text-[11.5px]"
                >
                  {copiedPath ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
                  {copiedPath ? tr("已复制", "Copied") : tr("复制路径", "Copy Path")}
                </button>
              </div>
            ) : (
              exportResult.fallbackRecommended && (
                <div className="pl-6">
                  <button
                    type="button"
                    onClick={handlePrintFallbackClick}
                    className="orion-btn-primary px-3 py-1.5 text-[12px]"
                  >
                    <Printer className="h-3.5 w-3.5" />
                    {tr("立即通过系统打印另存 PDF", "Open System Print / Save as PDF")}
                  </button>
                </div>
              )
            )}
          </div>
        )}
      </div>
    </Modal>
  );
}
