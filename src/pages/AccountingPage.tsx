import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { EChartsOption } from "echarts";
import {
  BarChart3,
  Calendar,
  Check,
  ChevronDown,
  ChevronUp,
  ClipboardList,
  Compass,
  Copy,
  CopyPlus,
  Download,
  Edit3,
  ExternalLink,
  FileClock,
  FileDown,
  FileText,
  FlaskConical,
  FolderOpen,
  Image as ImageIcon,
  LayoutGrid,
  Loader2,
  Package,
  Paperclip,
  Plus,
  Receipt,
  RotateCcw,
  Search,
  Table2,
  Trash2,
  Wallet,
  X,
  ZoomIn,
} from "lucide-react";
import type {
  ContrastPreference,
  Expense,
  ExpenseFilter,
  ExpenseSummary,
  LabLog,
  LabSop,
  ResearchTopic,
} from "../types/orion";
import {
  expenseDelete,
  expenseExportCsv,
  expenseGetSummary,
  expenseList,
  expenseUpsert,
  isTauriRuntime,
  labLogList,
  labSopList,
  openExternalUrl,
  openPath,
  saveFile,
  topicList,
} from "../lib/tauri";
import {
  Badge,
  ConfirmDialog,
  EChartBox,
  EmptyState,
  Modal,
  type PageProps,
  cn,
  getErrorMessage,
  todayIsoDate,
} from "../components/SharedUi";
import { useI18n } from "../components/I18nContext";
import { useToast } from "../components/ToastContext";
import {
  AnimatedNumber,
  MotionCollapse,
  StaggerGrid,
  StaggerItem,
} from "../components/Motion";
import {
  type AccountingPrintConfig,
  EXPENSE_CATEGORIES,
  EXPENSE_CURRENCIES,
  EXPENSE_STATUSES,
  UNASSIGNED_LINE_KEY,
  buildExpensesCsv,
  computeCurrencyTotals,
  filterExpensesLocally,
  formatCurrencyTotalsInline,
  formatMoney,
  formatQuantity,
  getCategoryMeta,
  getCurrencySymbol,
  getDeliveryNoteFileKind,
  getFilenameFromPath,
  getStatusMeta,
  getUrlHostname,
  normalizeHttpUrl,
  resolveDeliveryNoteImageSrc,
  resolveExpenseImageSrc,
  roundMoney,
  sanitizeFilenamePart,
  sortCurrencyTotals,
} from "../components/accounting/accountingMeta";
import { ExpenseFormModal } from "../components/accounting/ExpenseFormModal";
import { ExpensePdfExportModal } from "../components/accounting/ExpensePdfExportModal";
import {
  EXPENSE_DRAFT_STORAGE_KEY,
  type StashedExpenseDraft,
  clearExpenseDraft,
  getExpenseDraftSummary,
  loadExpenseDraft,
} from "../components/accounting/expenseDraft";
import "../components/accounting/accounting-print.css";

type ViewMode = "table" | "grid";

interface LightboxPreview {
  title: string;
  subtitle?: string;
  src: string;
  localPath?: string;
  externalUrl?: string | null;
}

const ACCOUNTING_VIEW_MODE_KEY = "orion.accounting.viewMode.v1";
const FALLBACK_LINE_COLOR = "#64748b";
const DEFAULT_ACCENT_COLOR = "#2f75c3";

function readCssVar(name: string, fallback: string): string {
  if (typeof window === "undefined" || typeof document === "undefined") return fallback;
  const value = window.getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return value || fallback;
}

function getAccountingChartPalette(
  theme: "dark" | "light",
  contrast: ContrastPreference = "default",
) {
  const isDark = theme === "dark";
  const isStrong = contrast === "strong";
  return {
    textPrimary: readCssVar("--text-primary", isDark ? "#ffffff" : isStrong ? "#0a0a0a" : "#1a202c"),
    textSecondary: readCssVar(
      "--text-secondary",
      isDark ? (isStrong ? "#d4d4d4" : "#a1a1a1") : isStrong ? "#2d3748" : "#5a6577",
    ),
    bgElevated: readCssVar(
      "--bg-elevated",
      isDark ? (isStrong ? "#1f1f1f" : "#161616") : isStrong ? "#f3f5f9" : "#ffffff",
    ),
    borderSubtle: readCssVar(
      "--border-subtle",
      isDark ? (isStrong ? "#3d3d3d" : "#262626") : isStrong ? "#a8b2c1" : "#d0d7e2",
    ),
    accent: readCssVar(
      "--accent",
      isDark ? (isStrong ? "#4c96eb" : "#2f75c3") : isStrong ? "#0b5ed7" : "#1f6feb",
    ),
    splitLine: isDark
      ? isStrong
        ? "rgba(255,255,255,0.16)"
        : "rgba(255,255,255,0.08)"
      : isStrong
        ? "rgba(15,23,42,0.16)"
        : "rgba(15,23,42,0.07)",
  };
}

function ExpenseThumbnail({
  expense,
  size = 44,
  onPreview,
}: {
  expense: Expense;
  size?: number;
  onPreview?: (exp: Expense) => void;
}) {
  const src = useMemo(
    () =>
      resolveExpenseImageSrc({
        imagePath: expense.imagePath,
        imageSourceUrl: expense.imageSourceUrl,
      }),
    [expense.imagePath, expense.imageSourceUrl],
  );
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setFailed(false);
  }, [src]);

  if (!src || failed) {
    return (
      <div
        className="flex shrink-0 items-center justify-center rounded-lg border"
        style={{
          width: `${size}px`,
          height: `${size}px`,
          backgroundColor: "var(--bg-elevated)",
          borderColor: "var(--border-subtle)",
          color: "var(--text-muted)",
        }}
      >
        <Package className="h-4 w-4 opacity-55" />
      </div>
    );
  }

  return (
    <button
      type="button"
      onClick={() => onPreview?.(expense)}
      className="group/thumb relative shrink-0 cursor-pointer overflow-hidden rounded-lg border transition-transform hover:scale-[1.03]"
      style={{
        width: `${size}px`,
        height: `${size}px`,
        backgroundColor: "var(--bg-elevated)",
        borderColor: "var(--border-subtle)",
      }}
      title={expense.itemName}
    >
      <img
        src={src}
        alt={expense.itemName}
        loading="lazy"
        onError={() => setFailed(true)}
        className="h-full w-full object-cover"
      />
      <span className="pointer-events-none absolute inset-0 flex items-center justify-center bg-black/35 opacity-0 transition-opacity group-hover/thumb:opacity-100">
        <ZoomIn className="h-3.5 w-3.5 text-white" />
      </span>
    </button>
  );
}

export default function AccountingPage({ onNavigate }: PageProps) {
  const { tr, isEn, fmtDateTime, fmtRelative } = useI18n();
  const toast = useToast();
  const trRef = useRef(tr);
  trRef.current = tr;

  // Core data
  const [allExpenses, setAllExpenses] = useState<Expense[]>([]);
  const [filteredExpenses, setFilteredExpenses] = useState<Expense[]>([]);
  const [globalSummary, setGlobalSummary] = useState<ExpenseSummary | null>(null);
  const [filteredSummary, setFilteredSummary] = useState<ExpenseSummary | null>(null);
  const [topics, setTopics] = useState<ResearchTopic[]>([]);
  const [sops, setSops] = useState<LabSop[]>([]);
  const [logs, setLogs] = useState<LabLog[]>([]);
  const [loading, setLoading] = useState(true);
  const [filtering, setFiltering] = useState(false);

  // Filters & view state
  const [selectedLine, setSelectedLine] = useState<string>("__all__");
  const [searchQuery, setSearchQuery] = useState("");
  const [categoryFilter, setCategoryFilter] = useState("");
  const [statusFilter, setStatusFilter] = useState("");
  const [currencyFilter, setCurrencyFilter] = useState("");
  const [dateFrom, setDateFrom] = useState("");
  const [dateTo, setDateTo] = useState("");
  const [viewMode, setViewMode] = useState<ViewMode>(() => {
    try {
      return window.localStorage.getItem(ACCOUNTING_VIEW_MODE_KEY) === "grid"
        ? "grid"
        : "table";
    } catch {
      return "table";
    }
  });
  const [chartsOpen, setChartsOpen] = useState(true);
  const [chartCurrency, setChartCurrency] = useState<string>("CNY");

  // Modals & interactive state
  const [formOpen, setFormOpen] = useState(false);
  const [editingExpense, setEditingExpense] = useState<Expense | null>(null);
  const [duplicateSource, setDuplicateSource] = useState<Expense | null>(null);
  const [stashedDraft, setStashedDraft] = useState<StashedExpenseDraft | null>(() =>
    loadExpenseDraft(),
  );
  const [pdfModalOpen, setPdfModalOpen] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<Expense | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [lightbox, setLightbox] = useState<LightboxPreview | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [updatingStatusId, setUpdatingStatusId] = useState<string | null>(null);

  // Print fallback configuration
  const [printOverride, setPrintOverride] = useState<AccountingPrintConfig | null>(null);
  const filterReqSeqRef = useRef(0);

  const activeFilter = useMemo<ExpenseFilter>(() => {
    const f: ExpenseFilter = {};
    if (selectedLine && selectedLine !== "__all__") {
      f.researchLine = selectedLine;
    }
    if (categoryFilter) f.category = categoryFilter;
    if (statusFilter) f.status = statusFilter;
    if (currencyFilter) f.currency = currencyFilter;
    if (dateFrom) f.dateFrom = dateFrom;
    if (dateTo) f.dateTo = dateTo;
    if (searchQuery.trim()) f.search = searchQuery.trim();
    return f;
  }, [selectedLine, categoryFilter, statusFilter, currencyFilter, dateFrom, dateTo, searchQuery]);

  const hasAnyFilter = useMemo(
    () =>
      selectedLine !== "__all__" ||
      Boolean(
        searchQuery.trim() ||
          categoryFilter ||
          statusFilter ||
          currencyFilter ||
          dateFrom ||
          dateTo,
      ),
    [selectedLine, searchQuery, categoryFilter, statusFilter, currencyFilter, dateFrom, dateTo],
  );

  const loadBaseData = useCallback(async (silent = false) => {
    if (!isTauriRuntime()) {
      setLoading(false);
      return;
    }
    if (!silent) setLoading(true);
    try {
      const [expRes, sumRes, topRes, sopRes, logRes] = await Promise.allSettled([
        expenseList(),
        expenseGetSummary(),
        topicList(),
        labSopList(),
        labLogList(),
      ]);

      if (expRes.status === "fulfilled") {
        setAllExpenses(expRes.value);
      } else {
        toast.error(
          getErrorMessage(expRes.reason),
          trRef.current("加载账目列表失败", "Failed to load expenses"),
        );
      }
      if (sumRes.status === "fulfilled") {
        setGlobalSummary(sumRes.value);
      }
      if (topRes.status === "fulfilled") {
        setTopics(topRes.value);
      }
      if (sopRes.status === "fulfilled") {
        setSops(sopRes.value);
      }
      if (logRes.status === "fulfilled") {
        setLogs(logRes.value);
      }
    } finally {
      setLoading(false);
    }
  }, [toast]);

  const loadFilteredData = useCallback(async (filter: ExpenseFilter, fallbackAll: Expense[]) => {
    if (!isTauriRuntime()) {
      setFilteredExpenses(filterExpensesLocally(fallbackAll, filter));
      return;
    }
    const seq = ++filterReqSeqRef.current;
    setFiltering(true);
    try {
      const [listRes, sumRes] = await Promise.allSettled([
        expenseList(filter),
        expenseGetSummary(filter),
      ]);
      if (seq !== filterReqSeqRef.current) return;
      if (listRes.status === "fulfilled") {
        setFilteredExpenses(listRes.value);
      } else {
        setFilteredExpenses(filterExpensesLocally(fallbackAll, filter));
      }
      if (sumRes.status === "fulfilled") {
        setFilteredSummary(sumRes.value);
      }
    } finally {
      if (seq === filterReqSeqRef.current) {
        setFiltering(false);
      }
    }
  }, []);

  useEffect(() => {
    void loadBaseData(false);
    const onLinesUpdated = () => void loadBaseData(true);
    window.addEventListener("orion:research-lines-updated", onLinesUpdated);
    return () => {
      window.removeEventListener("orion:research-lines-updated", onLinesUpdated);
    };
  }, [loadBaseData]);

  useEffect(() => {
    void loadFilteredData(activeFilter, allExpenses);
  }, [activeFilter, allExpenses, loadFilteredData]);

  // Topic color lookup map
  const topicColorMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const t of topics) {
      if (t.name.trim()) {
        map.set(t.name.trim(), t.color || DEFAULT_ACCENT_COLOR);
      }
    }
    return map;
  }, [topics]);

  // Research line filter pills with live counts from allExpenses
  const researchLinePills = useMemo(() => {
    const counts = new Map<string, number>();
    for (const exp of allExpenses) {
      const key = exp.researchLine.trim() || UNASSIGNED_LINE_KEY;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }

    const pills: Array<{ key: string; label: string; color: string; count: number }> = [];
    const seen = new Set<string>();

    for (const t of topics) {
      const name = t.name.trim();
      if (!name || seen.has(name)) continue;
      seen.add(name);
      pills.push({
        key: name,
        label: name,
        color: t.color || DEFAULT_ACCENT_COLOR,
        count: counts.get(name) ?? 0,
      });
    }

    // Include any orphan research lines present in saved expenses
    for (const [key, count] of counts.entries()) {
      if (key === UNASSIGNED_LINE_KEY || seen.has(key)) continue;
      seen.add(key);
      pills.push({
        key,
        label: key,
        color: FALLBACK_LINE_COLOR,
        count,
      });
    }

    const unassignedCount = counts.get(UNASSIGNED_LINE_KEY) ?? 0;
    return { pills, unassignedCount };
  }, [allExpenses, topics]);

  // Reset stale selectedLine after a Research Line rename or reload if it no longer exists
  useEffect(() => {
    if (loading) return;
    if (selectedLine === "__all__" || selectedLine === UNASSIGNED_LINE_KEY) return;
    const stillExists = researchLinePills.pills.some((p) => p.key === selectedLine);
    if (!stillExists) {
      setSelectedLine("__all__");
    }
  }, [loading, selectedLine, researchLinePills.pills]);

  // Available currencies for chart switcher
  const availableChartCurrencies = useMemo(() => {
    const totals = filteredSummary?.currencyTotals ?? computeCurrencyTotals(filteredExpenses);
    const sorted = sortCurrencyTotals(totals);
    return sorted.map((t) => t.currency.toUpperCase());
  }, [filteredSummary, filteredExpenses]);

  useEffect(() => {
    if (
      availableChartCurrencies.length > 0 &&
      !availableChartCurrencies.includes(chartCurrency.toUpperCase())
    ) {
      setChartCurrency(availableChartCurrencies[0]);
    }
  }, [availableChartCurrencies, chartCurrency]);

  // KPI metrics
  const kpiGlobalTotals = useMemo(
    () => sortCurrencyTotals(globalSummary?.currencyTotals ?? computeCurrencyTotals(allExpenses)),
    [globalSummary, allExpenses],
  );

  const kpiFilteredTotals = useMemo(
    () =>
      sortCurrencyTotals(
        filteredSummary?.currencyTotals ?? computeCurrencyTotals(filteredExpenses),
      ),
    [filteredSummary, filteredExpenses],
  );

  const currentMonthKey = todayIsoDate().slice(0, 7);
  const kpiMonthMetrics = useMemo(() => {
    const items = allExpenses.filter((e) => (e.purchaseDate || "").startsWith(currentMonthKey));
    return {
      count: items.length,
      totals: computeCurrencyTotals(items),
    };
  }, [allExpenses, currentMonthKey]);

  const kpiPendingMetrics = useMemo(() => {
    const plannedCount = allExpenses.filter((e) => e.status === "planned").length;
    const orderedCount = allExpenses.filter((e) => e.status === "ordered").length;
    const unreimbursedItems = allExpenses.filter((e) => e.status !== "reimbursed");
    return {
      plannedCount,
      orderedCount,
      unreimbursedCount: unreimbursedItems.length,
      totals: computeCurrencyTotals(unreimbursedItems),
    };
  }, [allExpenses]);

  // ECharts option 1: Spend by Research Line (Horizontal Bar)
  const lineChartOption = useMemo(() => {
    const targetCurrency = chartCurrency.toUpperCase();
    const map = new Map<string, number>();

    if (filteredSummary && filteredSummary.byResearchLine.length > 0) {
      for (const row of filteredSummary.byResearchLine) {
        if ((row.currency || "CNY").toUpperCase() !== targetCurrency) continue;
        const key = row.researchLine.trim() || UNASSIGNED_LINE_KEY;
        map.set(key, roundMoney((map.get(key) ?? 0) + row.totalAmount));
      }
    } else {
      for (const exp of filteredExpenses) {
        if ((exp.currency || "CNY").toUpperCase() !== targetCurrency) continue;
        const key = exp.researchLine.trim() || UNASSIGNED_LINE_KEY;
        map.set(key, roundMoney((map.get(key) ?? 0) + exp.totalAmount));
      }
    }

    const sorted = Array.from(map.entries())
      .filter(([, val]) => val > 0)
      .sort((a, b) => a[1] - b[1])
      .slice(-8);

    const unassignedLabel = tr("未归类", "Unassigned");
    const sym = getCurrencySymbol(targetCurrency);

    return (theme: "dark" | "light", contrast: ContrastPreference = "default"): EChartsOption => {
      const palette = getAccountingChartPalette(theme, contrast);

      return {
        backgroundColor: "transparent",
        tooltip: {
          trigger: "axis",
          axisPointer: { type: "shadow" },
          backgroundColor: palette.bgElevated,
          borderColor: palette.borderSubtle,
          textStyle: { color: palette.textPrimary, fontSize: 12 },
          formatter: (params: unknown) => {
            const arr = Array.isArray(params) ? params : [params];
            const first = arr[0] as { name?: string; value?: number } | undefined;
            if (!first) return "";
            return `<div style="font-weight:600;margin-bottom:2px;">${first.name ?? ""}</div><div>${formatMoney(Number(first.value ?? 0), targetCurrency)}</div>`;
          },
        },
        grid: {
          left: 8,
          right: 24,
          top: 8,
          bottom: 8,
          containLabel: true,
        },
        xAxis: {
          type: "value",
          splitLine: { lineStyle: { color: palette.splitLine } },
          axisLabel: {
            color: palette.textSecondary,
            fontSize: 11,
            formatter: (v: number) => `${sym}${v >= 1000 ? `${(v / 1000).toFixed(1)}k` : v}`,
          },
        },
        yAxis: {
          type: "category",
          data: sorted.map(([k]) => (k === UNASSIGNED_LINE_KEY ? unassignedLabel : k)),
          axisLine: { show: false },
          axisTick: { show: false },
          axisLabel: {
            color: palette.textPrimary,
            fontSize: 11.5,
            width: 116,
            overflow: "truncate",
          },
        },
        series: [
          {
            type: "bar",
            barMaxWidth: 20,
            data: sorted.map(([k, value]) => ({
              value,
              rawKey: k,
              itemStyle: {
                color:
                  k === UNASSIGNED_LINE_KEY
                    ? FALLBACK_LINE_COLOR
                    : topicColorMap.get(k) || palette.accent,
                borderRadius: [0, 6, 6, 0],
              },
            })),
          },
        ],
      };
    };
  }, [chartCurrency, filteredSummary, filteredExpenses, topicColorMap, tr]);

  // ECharts option 2: Spend by Category (Donut)
  const categoryChartOption = useMemo(() => {
    const targetCurrency = chartCurrency.toUpperCase();
    const map = new Map<string, number>();

    if (filteredSummary && filteredSummary.byCategory.length > 0) {
      for (const row of filteredSummary.byCategory) {
        if ((row.currency || "CNY").toUpperCase() !== targetCurrency) continue;
        const key = row.category.trim().toLowerCase() || "other";
        map.set(key, roundMoney((map.get(key) ?? 0) + row.totalAmount));
      }
    } else {
      for (const exp of filteredExpenses) {
        if ((exp.currency || "CNY").toUpperCase() !== targetCurrency) continue;
        const key = exp.category.trim().toLowerCase() || "other";
        map.set(key, roundMoney((map.get(key) ?? 0) + exp.totalAmount));
      }
    }

    const slices = Array.from(map.entries())
      .filter(([, val]) => val > 0)
      .sort((a, b) => b[1] - a[1])
      .map(([catKey, value]) => {
        const meta = getCategoryMeta(catKey);
        return {
          name: isEn ? meta.en : meta.zh,
          value,
          catKey: meta.value,
          itemStyle: { color: meta.color },
        };
      });

    return (theme: "dark" | "light", contrast: ContrastPreference = "default"): EChartsOption => {
      const palette = getAccountingChartPalette(theme, contrast);

      return {
        backgroundColor: "transparent",
        tooltip: {
          trigger: "item",
          backgroundColor: palette.bgElevated,
          borderColor: palette.borderSubtle,
          textStyle: { color: palette.textPrimary, fontSize: 12 },
          formatter: (params: unknown) => {
            const p = params as { name?: string; value?: number; percent?: number };
            return `<div style="font-weight:600;">${p.name ?? ""}</div><div>${formatMoney(Number(p.value ?? 0), targetCurrency)} (${p.percent ?? 0}%)</div>`;
          },
        },
        legend: {
          type: "scroll",
          orient: "vertical",
          right: 6,
          top: "middle",
          itemWidth: 10,
          itemHeight: 10,
          textStyle: { color: palette.textSecondary, fontSize: 11.5 },
        },
        series: [
          {
            type: "pie",
            radius: ["48%", "74%"],
            center: ["34%", "50%"],
            avoidLabelOverlap: true,
            itemStyle: {
              borderRadius: 6,
              borderColor: palette.bgElevated,
              borderWidth: 2,
            },
            label: { show: false },
            emphasis: {
              scale: true,
              scaleSize: 5,
            },
            data: slices,
          },
        ],
      };
    };
  }, [chartCurrency, filteredSummary, filteredExpenses, isEn]);

  const handleChangeViewMode = useCallback((mode: ViewMode) => {
    setViewMode(mode);
    try {
      window.localStorage.setItem(ACCOUNTING_VIEW_MODE_KEY, mode);
    } catch {
      // Ignore storage errors
    }
  }, []);

  const handleOpenLocalTarget = useCallback(
    async (targetPath: string, revealInFolder = false) => {
      const trimmed = targetPath.trim();
      if (!trimmed) return;
      const ok = await openPath(trimmed, revealInFolder);
      if (!ok) {
        toast.error(tr("无法打开文件，请检查路径是否存在", "Failed to open file"));
      }
    },
    [toast, tr],
  );

  const handlePreviewProductImage = useCallback((exp: Expense) => {
    const src = resolveExpenseImageSrc({
      imagePath: exp.imagePath,
      imageSourceUrl: exp.imageSourceUrl,
    });
    if (!src) return;
    setLightbox({
      title: exp.itemName,
      subtitle: [exp.vendor, exp.catalogNo, exp.spec].filter(Boolean).join(" · ") || undefined,
      src,
      localPath: exp.imagePath?.trim() || undefined,
      externalUrl: normalizeHttpUrl(exp.productUrl),
    });
  }, []);

  const handleOpenDeliveryNote = useCallback(
    async (exp: Expense) => {
      const notePath = exp.deliveryNotePath?.trim();
      if (!notePath) return;
      const kind = getDeliveryNoteFileKind(notePath);
      if (kind === "image") {
        const src = resolveDeliveryNoteImageSrc(notePath);
        if (src) {
          setLightbox({
            title: `${exp.itemName} · ${tr("送货单", "Delivery Note")}`,
            subtitle: getFilenameFromPath(notePath) || undefined,
            src,
            localPath: notePath,
            externalUrl: null,
          });
          return;
        }
      }
      await handleOpenLocalTarget(notePath, false);
    },
    [handleOpenLocalTarget, tr],
  );

  const handleResetFilters = () => {
    setSelectedLine("__all__");
    setSearchQuery("");
    setCategoryFilter("");
    setStatusFilter("");
    setCurrencyFilter("");
    setDateFrom("");
    setDateTo("");
  };

  const refreshStashedDraft = useCallback(() => {
    setStashedDraft(loadExpenseDraft());
  }, []);

  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key === null || e.key === EXPENSE_DRAFT_STORAGE_KEY) {
        refreshStashedDraft();
      }
    };
    window.addEventListener("storage", onStorage);
    return () => {
      window.removeEventListener("storage", onStorage);
    };
  }, [refreshStashedDraft]);

  const stashedDraftSummary = useMemo(
    () => (stashedDraft ? getExpenseDraftSummary(stashedDraft) : null),
    [stashedDraft],
  );

  const handleDiscardStashedDraft = useCallback(() => {
    clearExpenseDraft();
    setStashedDraft(null);
    toast.info(tr("已丢弃暂存草稿", "Stashed draft discarded"));
  }, [toast, tr]);

  const handleOpenCreate = () => {
    setEditingExpense(null);
    setDuplicateSource(null);
    setFormOpen(true);
  };

  const handleOpenEdit = (exp: Expense) => {
    setDuplicateSource(null);
    setEditingExpense(exp);
    setFormOpen(true);
  };

  const handleOpenDuplicate = (exp: Expense) => {
    setEditingExpense(null);
    setDuplicateSource(exp);
    setFormOpen(true);
  };

  const handleFormSaved = async () => {
    setFormOpen(false);
    setEditingExpense(null);
    setDuplicateSource(null);
    await loadBaseData(true);
  };

  const handleConfirmDelete = async () => {
    if (!deleteTarget) return;
    setDeleting(true);
    try {
      await expenseDelete(deleteTarget.id);
      setDeleteTarget(null);
      toast.success(tr("已删除账目记录", "Expense deleted"));
      await loadBaseData(true);
    } catch (err) {
      toast.error(getErrorMessage(err), tr("删除账目失败", "Failed to delete expense"));
    } finally {
      setDeleting(false);
    }
  };

  const handleCopyCatalogNo = async (exp: Expense) => {
    const text = exp.catalogNo.trim();
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(exp.id);
      toast.success(tr("已复制货号：{sku}", "Copied catalog no.: {sku}", { sku: text }));
      window.setTimeout(() => {
        setCopiedId((cur) => (cur === exp.id ? null : cur));
      }, 1500);
    } catch {
      toast.error(tr("复制货号失败", "Failed to copy catalog number"));
    }
  };

  const handleCycleStatus = async (exp: Expense) => {
    if (!isTauriRuntime() || updatingStatusId) return;
    const currentMeta = getStatusMeta(exp.status);
    const nextStatus = currentMeta.next;
    const nextMeta = getStatusMeta(nextStatus);

    setUpdatingStatusId(exp.id);
    try {
      await expenseUpsert({
        id: exp.id,
        itemName: exp.itemName,
        researchLine: exp.researchLine,
        category: exp.category,
        vendor: exp.vendor,
        catalogNo: exp.catalogNo,
        spec: exp.spec,
        experimentPurpose: exp.experimentPurpose,
        linkedSopId: exp.linkedSopId ?? null,
        linkedLogId: exp.linkedLogId ?? null,
        productUrl: exp.productUrl,
        imagePath: exp.imagePath,
        imageSourceUrl: exp.imageSourceUrl,
        deliveryNotePath: exp.deliveryNotePath,
        unitPrice: exp.unitPrice,
        quantity: exp.quantity,
        totalAmount: exp.totalAmount,
        currency: exp.currency,
        purchaseDate: exp.purchaseDate,
        status: nextStatus,
        invoiceNo: exp.invoiceNo,
        notes: exp.notes,
      });
      toast.success(
        tr("状态已更新为「{status}」", 'Status updated to "{status}"', {
          status: isEn ? nextMeta.en : nextMeta.zh,
        }),
      );
      await loadBaseData(true);
    } catch (err) {
      toast.error(getErrorMessage(err), tr("更新状态失败", "Failed to update status"));
    } finally {
      setUpdatingStatusId(null);
    }
  };

  const handleExportCsv = async () => {
    if (filteredExpenses.length === 0) {
      toast.warning(tr("当前列表暂无可导出的账目", "No expenses to export"));
      return;
    }
    const csv = buildExpensesCsv(filteredExpenses, isEn);
    const linePart =
      selectedLine === "__all__"
        ? isEn
          ? "All"
          : "全部研究线"
        : selectedLine === UNASSIGNED_LINE_KEY
          ? isEn
            ? "Unassigned"
            : "未归类"
          : selectedLine;
    const cleanScope = sanitizeFilenamePart(linePart) || "Expenses";
    const defaultFilename = `${isEn ? "Orion_Expenses" : "Orion_账目明细"}_${cleanScope}_${todayIsoDate()}.csv`;

    if (isTauriRuntime()) {
      try {
        const outputPath = await saveFile({
          title: tr("导出账目 CSV 表格", "Export Expense CSV"),
          defaultPath: defaultFilename,
          filters: [{ name: tr("CSV 表格", "CSV Spreadsheet"), extensions: ["csv"] }],
        });
        if (!outputPath) return;
        const finalPath = outputPath.toLowerCase().endsWith(".csv")
          ? outputPath
          : `${outputPath}.csv`;
        await expenseExportCsv(finalPath, csv);
        toast.success(
          tr("已导出 {count} 条账目为 CSV 表格", "Exported {count} expenses to CSV", {
            count: filteredExpenses.length,
          }),
        );
      } catch (err) {
        toast.error(getErrorMessage(err), tr("导出 CSV 失败", "CSV export failed"));
      }
      return;
    }

    // Browser preview fallback with delayed revoke so WebView/browser download completes cleanly
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = defaultFilename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    window.setTimeout(() => URL.revokeObjectURL(url), 5000);
    toast.success(
      tr("已导出 {count} 条账目为 CSV 表格", "Exported {count} expenses to CSV", {
        count: filteredExpenses.length,
      }),
    );
  };

  const handleTriggerPrintFallback = useCallback((config: AccountingPrintConfig) => {
    setPdfModalOpen(false);
    setPrintOverride(config);
    window.setTimeout(() => {
      window.print();
    }, 180);
  }, []);

  // Reset print override after print dialog closes
  useEffect(() => {
    const onAfterPrint = () => setPrintOverride(null);
    window.addEventListener("afterprint", onAfterPrint);
    return () => window.removeEventListener("afterprint", onAfterPrint);
  }, []);

  // Print sheet configuration (falls back to current filtered view if user hits Ctrl+P directly)
  const effectivePrintConfig = useMemo<AccountingPrintConfig>(() => {
    if (printOverride) return printOverride;
    const scopeLabel =
      selectedLine === "__all__"
        ? tr("全部研究线", "All Research Lines")
        : selectedLine === UNASSIGNED_LINE_KEY
          ? tr("未归类", "Unassigned")
          : selectedLine;
    return {
      title: `${tr("Orion Studio 实验账目明细", "Orion Studio Lab Expense Report")} — ${scopeLabel}`,
      orientation: "landscape",
      includeImages: true,
      includeNotes: true,
      expenses: filteredExpenses,
      filterSummary: scopeLabel,
    };
  }, [printOverride, selectedLine, filteredExpenses, tr]);

  const printTotals = useMemo(
    () => computeCurrencyTotals(effectivePrintConfig.expenses),
    [effectivePrintConfig.expenses],
  );

  const defaultFormLine =
    selectedLine !== "__all__" && selectedLine !== UNASSIGNED_LINE_KEY ? selectedLine : "";

  const primaryGlobalCurrency = kpiGlobalTotals[0];
  const secondaryGlobalCurrencies = kpiGlobalTotals.slice(1);
  const primaryFilteredCurrency = kpiFilteredTotals[0];
  const secondaryFilteredCurrencies = kpiFilteredTotals.slice(1);
  const primaryMonthCurrency = kpiMonthMetrics.totals[0];
  const secondaryMonthCurrencies = kpiMonthMetrics.totals.slice(1);

  return (
    <>
      <div className="accounting-screen-only mx-auto max-w-[1440px] space-y-5 px-6 py-6">
        {/* Header */}
        <div className="flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
          <div className="flex items-center gap-3">
            <div
              className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border"
              style={{
                backgroundColor: "var(--accent-soft)",
                borderColor: "var(--accent-border)",
                color: "var(--accent)",
              }}
            >
              <Receipt className="h-5 w-5" />
            </div>
            <h1
              className="text-[20px] font-bold tracking-tight"
              style={{ color: "var(--text-primary)" }}
            >
              {tr("实验记账", "Lab Accounting")}
            </h1>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={handleOpenCreate}
              title={
                stashedDraft
                  ? tr("点击继续编辑已暂存的新增账目草稿", "Resume your stashed new expense draft")
                  : undefined
              }
              className="orion-btn-primary px-3.5 py-2 text-[13px]"
            >
              <Plus className="h-4 w-4" />
              {tr("新增账目", "New Expense")}
              {stashedDraft && (
                <span
                  className="ml-0.5 inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 text-[10px] font-semibold leading-none"
                  style={{
                    backgroundColor: "rgba(255, 255, 255, 0.2)",
                    color: "#ffffff",
                  }}
                >
                  <span className="h-1.5 w-1.5 rounded-full bg-amber-300" />
                  {tr("草稿", "Draft")}
                </span>
              )}
            </button>

            <button
              type="button"
              onClick={() => setPdfModalOpen(true)}
              className="orion-btn-secondary px-3.5 py-2 text-[13px]"
              style={{
                borderColor: "var(--accent-border)",
                color: "var(--accent)",
              }}
            >
              <FileDown className="h-4 w-4" />
              {tr("导出 PDF 表格", "Export PDF Table")}
            </button>

            <button
              type="button"
              onClick={() => void handleExportCsv()}
              disabled={filteredExpenses.length === 0}
              className="orion-btn-secondary px-3 py-2 text-[12.5px]"
            >
              <Download className="h-3.5 w-3.5" />
              {tr("导出 CSV", "Export CSV")}
            </button>

            <button
              type="button"
              onClick={() => window.dispatchEvent(new Event("orion:open-research-lines"))}
              className="orion-btn-ghost px-3 py-2 text-[12.5px]"
            >
              <Compass className="h-3.5 w-3.5" style={{ color: "var(--accent)" }} />
              {tr("管理研究线", "Research Lines")}
            </button>
          </div>
        </div>

        {/* Stashed New Expense Draft Recovery Banner */}
        <MotionCollapse open={Boolean(stashedDraft && stashedDraftSummary)}>
          {stashedDraft && stashedDraftSummary && (
            <div
              className="flex flex-col gap-3 rounded-xl border px-4 py-3 sm:flex-row sm:items-center sm:justify-between"
              style={{
                backgroundColor: "var(--bg-surface)",
                borderColor: "var(--amber-border)",
                boxShadow: "var(--shadow-card)",
              }}
            >
              <div className="flex min-w-0 items-start gap-3">
                <div
                  className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border"
                  style={{
                    backgroundColor: "var(--amber-soft)",
                    borderColor: "var(--amber-border)",
                    color: "var(--amber)",
                  }}
                >
                  <FileClock className="h-4 w-4" />
                </div>
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge variant="amber" size="xs" dot>
                      {tr("暂存草稿", "Stashed Draft")}
                    </Badge>
                    <span
                      className="truncate text-[13px] font-semibold"
                      style={{ color: "var(--text-primary)" }}
                    >
                      {stashedDraftSummary.itemName || tr("未命名新增账目", "Untitled new expense")}
                    </span>
                    {stashedDraftSummary.totalAmount > 0 && (
                      <span
                        className="tabular-nums text-[12.5px] font-semibold"
                        style={{ color: "var(--accent)" }}
                      >
                        {formatMoney(
                          stashedDraftSummary.totalAmount,
                          stashedDraftSummary.currency,
                        )}
                      </span>
                    )}
                  </div>
                  <div
                    className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11.5px]"
                    style={{ color: "var(--text-secondary)" }}
                  >
                    <span title={fmtDateTime(stashedDraftSummary.savedAt)}>
                      {tr("暂存于 {time}", "Saved {time}", {
                        time: fmtRelative(stashedDraftSummary.savedAt),
                      })}
                    </span>
                    {stashedDraftSummary.vendor && (
                      <>
                        <span className="opacity-45">·</span>
                        <span className="truncate">{stashedDraftSummary.vendor}</span>
                      </>
                    )}
                    {stashedDraftSummary.researchLine && (
                      <>
                        <span className="opacity-45">·</span>
                        <span className="truncate">{stashedDraftSummary.researchLine}</span>
                      </>
                    )}
                    {stashedDraftSummary.hasAttachment && (
                      <>
                        <span className="opacity-45">·</span>
                        <span
                          className="inline-flex items-center gap-1"
                          style={{ color: "var(--accent)" }}
                        >
                          <Paperclip className="h-3 w-3" />
                          {tr("含附件", "Has attachment")}
                        </span>
                      </>
                    )}
                    {!stashedDraftSummary.itemName &&
                      stashedDraftSummary.totalAmount === 0 &&
                      stashedDraftSummary.filledFieldCount > 0 && (
                        <>
                          <span className="opacity-45">·</span>
                          <span>
                            {tr("已填 {count} 项内容", "{count} fields filled", {
                              count: stashedDraftSummary.filledFieldCount,
                            })}
                          </span>
                        </>
                      )}
                  </div>
                </div>
              </div>

              <div className="flex shrink-0 flex-wrap items-center gap-2 sm:pl-2">
                <button
                  type="button"
                  onClick={handleOpenCreate}
                  className="orion-btn-primary px-3 py-1.5 text-[12.5px]"
                >
                  <Edit3 className="h-3.5 w-3.5" />
                  {tr("继续编辑暂存", "Resume Draft")}
                </button>
                <button
                  type="button"
                  onClick={handleDiscardStashedDraft}
                  className="orion-btn-ghost px-2.5 py-1.5 text-[12px] hover:text-[var(--danger)]"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  {tr("丢弃暂存", "Discard Draft")}
                </button>
              </div>
            </div>
          )}
        </MotionCollapse>

        {/* Research Line Filter Pill Bar */}
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => setSelectedLine("__all__")}
            className={cn(
              "inline-flex cursor-pointer items-center gap-1.5 rounded-full border px-3 py-1 text-[12px] font-medium transition-colors",
              selectedLine === "__all__"
                ? "border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent)]"
                : "border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]",
            )}
          >
            <span>{tr("全部研究线", "All Lines")}</span>
            <span className="tabular-nums text-[11px] opacity-75">{allExpenses.length}</span>
          </button>

          {researchLinePills.pills.map((pill) => {
            const active = selectedLine === pill.key;
            return (
              <button
                key={pill.key}
                type="button"
                onClick={() => setSelectedLine(active ? "__all__" : pill.key)}
                className={cn(
                  "inline-flex cursor-pointer items-center gap-1.5 rounded-full border px-3 py-1 text-[12px] font-medium transition-colors",
                  active
                    ? "border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent)]"
                    : "border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]",
                )}
              >
                <span
                  className="h-2 w-2 shrink-0 rounded-full"
                  style={{ backgroundColor: pill.color }}
                />
                <span className="max-w-[180px] truncate">{pill.label}</span>
                <span className="tabular-nums text-[11px] opacity-75">{pill.count}</span>
              </button>
            );
          })}

          <button
            type="button"
            onClick={() =>
              setSelectedLine(selectedLine === UNASSIGNED_LINE_KEY ? "__all__" : UNASSIGNED_LINE_KEY)
            }
            className={cn(
              "inline-flex cursor-pointer items-center gap-1.5 rounded-full border px-3 py-1 text-[12px] font-medium transition-colors",
              selectedLine === UNASSIGNED_LINE_KEY
                ? "border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent)]"
                : "border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]",
            )}
          >
            <span
              className="h-2 w-2 shrink-0 rounded-full"
              style={{ backgroundColor: FALLBACK_LINE_COLOR }}
            />
            <span>{tr("未归类", "Unassigned")}</span>
            <span className="tabular-nums text-[11px] opacity-75">
              {researchLinePills.unassignedCount}
            </span>
          </button>
        </div>

        {/* 4 KPI Stat Cards */}
        <StaggerGrid className="grid grid-cols-1 gap-3.5 sm:grid-cols-2 xl:grid-cols-4">
          {/* Card 1: Total Spend */}
          <StaggerItem index={0}>
            <div className="orion-card orion-card-hover flex h-full flex-col justify-between p-4">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[12px] font-medium" style={{ color: "var(--text-secondary)" }}>
                  {tr("累计总支出", "Total Spend")}
                </span>
                <Wallet className="h-4 w-4" style={{ color: "var(--accent)" }} />
              </div>
              <div className="mt-2.5">
                <div
                  className="truncate text-[22px] font-bold tracking-tight"
                  style={{ color: "var(--text-primary)" }}
                >
                  {primaryGlobalCurrency ? (
                    <AnimatedNumber
                      value={primaryGlobalCurrency.totalAmount}
                      decimals={primaryGlobalCurrency.currency === "JPY" ? 0 : 2}
                      prefix={getCurrencySymbol(primaryGlobalCurrency.currency)}
                      localeString
                    />
                  ) : (
                    "¥0.00"
                  )}
                </div>
                {secondaryGlobalCurrencies.length > 0 && (
                  <div className="mt-1 flex flex-wrap gap-1.5">
                    {secondaryGlobalCurrencies.map((ct) => (
                      <Badge key={ct.currency} variant="default" size="xs" className="tabular-nums">
                        +{formatMoney(ct.totalAmount, ct.currency)}
                      </Badge>
                    ))}
                  </div>
                )}
              </div>
              <div className="mt-2 text-[11.5px] tabular-nums" style={{ color: "var(--text-muted)" }}>
                {tr("共 {count} 条账目记录", "{count} total entries", {
                  count: allExpenses.length,
                })}
              </div>
            </div>
          </StaggerItem>

          {/* Card 2: Filtered Subtotal */}
          <StaggerItem index={1}>
            <div className="orion-card orion-card-hover flex h-full flex-col justify-between p-4">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[12px] font-medium" style={{ color: "var(--text-secondary)" }}>
                  {tr("当前筛选小计", "Filtered Subtotal")}
                </span>
                <Badge variant={hasAnyFilter ? "accent" : "muted"} size="xs" className="tabular-nums">
                  <AnimatedNumber value={filteredExpenses.length} /> {tr("条", "rows")}
                </Badge>
              </div>
              <div className="mt-2.5">
                <div
                  className="truncate text-[22px] font-bold tracking-tight"
                  style={{ color: "var(--text-primary)" }}
                >
                  {primaryFilteredCurrency ? (
                    <AnimatedNumber
                      value={primaryFilteredCurrency.totalAmount}
                      decimals={primaryFilteredCurrency.currency === "JPY" ? 0 : 2}
                      prefix={getCurrencySymbol(primaryFilteredCurrency.currency)}
                      localeString
                    />
                  ) : (
                    "¥0.00"
                  )}
                </div>
                {secondaryFilteredCurrencies.length > 0 && (
                  <div className="mt-1 flex flex-wrap gap-1.5">
                    {secondaryFilteredCurrencies.map((ct) => (
                      <Badge key={ct.currency} variant="default" size="xs" className="tabular-nums">
                        +{formatMoney(ct.totalAmount, ct.currency)}
                      </Badge>
                    ))}
                  </div>
                )}
              </div>
              <div className="mt-2 text-[11.5px]" style={{ color: "var(--text-muted)" }}>
                {selectedLine === "__all__"
                  ? tr("所有研究线汇总", "Across all research lines")
                  : selectedLine === UNASSIGNED_LINE_KEY
                    ? tr("研究线：未归类", "Line: Unassigned")
                    : tr("研究线：{line}", "Line: {line}", { line: selectedLine })}
              </div>
            </div>
          </StaggerItem>

          {/* Card 3: This Month */}
          <StaggerItem index={2}>
            <div className="orion-card orion-card-hover flex h-full flex-col justify-between p-4">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[12px] font-medium" style={{ color: "var(--text-secondary)" }}>
                  {tr("本月支出", "This Month")}
                </span>
                <Calendar className="h-4 w-4" style={{ color: "var(--emerald)" }} />
              </div>
              <div className="mt-2.5">
                <div
                  className="truncate text-[22px] font-bold tracking-tight"
                  style={{ color: "var(--text-primary)" }}
                >
                  {primaryMonthCurrency ? (
                    <AnimatedNumber
                      value={primaryMonthCurrency.totalAmount}
                      decimals={primaryMonthCurrency.currency === "JPY" ? 0 : 2}
                      prefix={getCurrencySymbol(primaryMonthCurrency.currency)}
                      localeString
                    />
                  ) : (
                    "¥0.00"
                  )}
                </div>
                {secondaryMonthCurrencies.length > 0 && (
                  <div className="mt-1 flex flex-wrap gap-1.5">
                    {secondaryMonthCurrencies.map((ct) => (
                      <Badge key={ct.currency} variant="default" size="xs" className="tabular-nums">
                        +{formatMoney(ct.totalAmount, ct.currency)}
                      </Badge>
                    ))}
                  </div>
                )}
              </div>
              <div className="mt-2 text-[11.5px] tabular-nums" style={{ color: "var(--text-muted)" }}>
                {currentMonthKey} · {tr("{count} 笔", "{count} items", { count: kpiMonthMetrics.count })}
              </div>
            </div>
          </StaggerItem>

          {/* Card 4: Pending / Unreimbursed */}
          <StaggerItem index={3}>
            <div className="orion-card orion-card-hover flex h-full flex-col justify-between p-4">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[12px] font-medium" style={{ color: "var(--text-secondary)" }}>
                  {tr("待采购 / 待报销", "Pending / Unreimbursed")}
                </span>
                <Badge variant={kpiPendingMetrics.unreimbursedCount > 0 ? "amber" : "emerald"} size="xs">
                  {kpiPendingMetrics.unreimbursedCount > 0
                    ? tr("{count} 笔未完结", "{count} open", {
                        count: kpiPendingMetrics.unreimbursedCount,
                      })
                    : tr("全部已报销", "All settled")}
                </Badge>
              </div>
              <div className="mt-2.5">
                <div
                  className="truncate text-[20px] font-bold tracking-tight tabular-nums"
                  style={{ color: "var(--text-primary)" }}
                >
                  {formatCurrencyTotalsInline(kpiPendingMetrics.totals)}
                </div>
              </div>
              <div className="mt-2 flex flex-wrap items-center gap-2 text-[11px] tabular-nums">
                <button
                  type="button"
                  onClick={() => setStatusFilter(statusFilter === "planned" ? "" : "planned")}
                  className="cursor-pointer rounded px-1.5 py-0.5 transition-colors hover:bg-[var(--bg-hover)]"
                  style={{ color: "var(--amber)" }}
                >
                  {tr("待采购 {n}", "Planned {n}", { n: kpiPendingMetrics.plannedCount })}
                </button>
                <span style={{ color: "var(--text-muted)" }}>·</span>
                <button
                  type="button"
                  onClick={() => setStatusFilter(statusFilter === "ordered" ? "" : "ordered")}
                  className="cursor-pointer rounded px-1.5 py-0.5 transition-colors hover:bg-[var(--bg-hover)]"
                  style={{ color: "var(--accent)" }}
                >
                  {tr("已下单 {n}", "Ordered {n}", { n: kpiPendingMetrics.orderedCount })}
                </button>
              </div>
            </div>
          </StaggerItem>
        </StaggerGrid>

        {/* Collapsible ECharts Analytics Panel */}
        <div className="orion-card overflow-hidden">
          <div
            className="flex flex-wrap items-center justify-between gap-2 px-4 py-3"
            style={{
              borderBottom: chartsOpen ? "1px solid var(--border-subtle)" : undefined,
            }}
          >
            <button
              type="button"
              onClick={() => setChartsOpen((v) => !v)}
              className="inline-flex cursor-pointer items-center gap-2 text-[13px] font-semibold"
              style={{ color: "var(--text-primary)" }}
            >
              <BarChart3 className="h-4 w-4" style={{ color: "var(--accent)" }} />
              <span>{tr("支出分布图表", "Spend Breakdown Charts")}</span>
              {chartsOpen ? (
                <ChevronUp className="h-3.5 w-3.5 opacity-60" />
              ) : (
                <ChevronDown className="h-3.5 w-3.5 opacity-60" />
              )}
            </button>

            {chartsOpen && availableChartCurrencies.length > 1 && (
              <div className="flex items-center gap-1.5">
                <span className="text-[11px]" style={{ color: "var(--text-muted)" }}>
                  {tr("图表币种：", "Chart Currency:")}
                </span>
                <div className="orion-segment">
                  {availableChartCurrencies.map((code) => (
                    <button
                      key={code}
                      type="button"
                      data-active={chartCurrency.toUpperCase() === code}
                      onClick={() => setChartCurrency(code)}
                      className="orion-segment-item !px-2 !py-0.5 !text-[11px]"
                    >
                      {code}
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>

          <MotionCollapse open={chartsOpen}>
            {filteredExpenses.length === 0 ? (
              <div className="py-8 text-center text-[12.5px]" style={{ color: "var(--text-muted)" }}>
                {tr("暂无图表数据", "No chart data")}
              </div>
            ) : (
              <div className="grid grid-cols-1 gap-4 p-4 lg:grid-cols-2">
                <div
                  className="rounded-xl border p-3"
                  style={{
                    backgroundColor: "var(--bg-elevated)",
                    borderColor: "var(--border-subtle)",
                  }}
                >
                  <div className="mb-1 flex items-center justify-between">
                    <span
                      className="text-[12px] font-semibold"
                      style={{ color: "var(--text-primary)" }}
                    >
                      {tr("按研究线支出", "Spend by Research Line")} ({chartCurrency})
                    </span>
                    <span className="text-[11px]" style={{ color: "var(--text-muted)" }}>
                      {tr("点击柱条筛选", "Click bar to filter")}
                    </span>
                  </div>
                  <EChartBox
                    option={lineChartOption}
                    height={215}
                    onChartClick={(params) => {
                      const p = params as { data?: { rawKey?: string } };
                      const key = p?.data?.rawKey;
                      if (key) {
                        setSelectedLine((cur) => (cur === key ? "__all__" : key));
                      }
                    }}
                  />
                </div>

                <div
                  className="rounded-xl border p-3"
                  style={{
                    backgroundColor: "var(--bg-elevated)",
                    borderColor: "var(--border-subtle)",
                  }}
                >
                  <div className="mb-1 flex items-center justify-between">
                    <span
                      className="text-[12px] font-semibold"
                      style={{ color: "var(--text-primary)" }}
                    >
                      {tr("按分类占比", "Spend by Category")} ({chartCurrency})
                    </span>
                    <span className="text-[11px]" style={{ color: "var(--text-muted)" }}>
                      {tr("点击扇区筛选", "Click slice to filter")}
                    </span>
                  </div>
                  <EChartBox
                    option={categoryChartOption}
                    height={215}
                    onChartClick={(params) => {
                      const p = params as { data?: { catKey?: string } };
                      const key = p?.data?.catKey;
                      if (key) {
                        setCategoryFilter((cur) => (cur === key ? "" : key));
                      }
                    }}
                  />
                </div>
              </div>
            )}
          </MotionCollapse>
        </div>

        {/* Filter Toolbar */}
        <div className="orion-card flex flex-wrap items-center gap-2.5 p-3">
          {/* Search */}
          <div className="relative min-w-[210px] flex-1">
            <Search
              className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2"
              style={{ color: "var(--text-muted)" }}
            />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder={tr(
                "搜索品名、货号、品牌、实验用途、发票号...",
                "Search name, catalog no., brand, purpose, invoice...",
              )}
              className="orion-input w-full py-1.5 pr-7 pl-8 text-[12.5px]"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery("")}
                className="absolute top-1/2 right-2 -translate-y-1/2 cursor-pointer p-0.5 opacity-70 hover:opacity-100"
                style={{ color: "var(--text-muted)" }}
              >
                <X className="h-3.5 w-3.5" />
              </button>
            )}
          </div>

          {/* Category */}
          <select
            value={categoryFilter}
            onChange={(e) => setCategoryFilter(e.target.value)}
            className="orion-input px-2.5 py-1.5 text-[12.5px]"
          >
            <option value="">{tr("全部分类", "All Categories")}</option>
            {EXPENSE_CATEGORIES.map((c) => (
              <option key={c.value} value={c.value}>
                {isEn ? c.en : c.zh}
              </option>
            ))}
          </select>

          {/* Status */}
          <select
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
            className="orion-input px-2.5 py-1.5 text-[12.5px]"
          >
            <option value="">{tr("全部状态", "All Statuses")}</option>
            {EXPENSE_STATUSES.map((s) => (
              <option key={s.value} value={s.value}>
                {isEn ? s.en : s.zh}
              </option>
            ))}
          </select>

          {/* Currency */}
          <select
            value={currencyFilter}
            onChange={(e) => setCurrencyFilter(e.target.value)}
            className="orion-input px-2.5 py-1.5 text-[12.5px]"
          >
            <option value="">{tr("全部币种", "All Currencies")}</option>
            {EXPENSE_CURRENCIES.map((cur) => (
              <option key={cur.code} value={cur.code}>
                {cur.code} ({cur.symbol})
              </option>
            ))}
          </select>

          {/* Date Range */}
          <div className="flex items-center gap-1.5">
            <input
              type="date"
              value={dateFrom}
              onChange={(e) => setDateFrom(e.target.value)}
              title={tr("起始日期", "From Date")}
              className="orion-input px-2 py-1.5 tabular-nums text-[12px]"
            />
            <span className="text-[11px]" style={{ color: "var(--text-muted)" }}>
              ~
            </span>
            <input
              type="date"
              value={dateTo}
              onChange={(e) => setDateTo(e.target.value)}
              title={tr("截止日期", "To Date")}
              className="orion-input px-2 py-1.5 tabular-nums text-[12px]"
            />
          </div>

          {hasAnyFilter && (
            <button
              type="button"
              onClick={handleResetFilters}
              className="orion-btn-ghost px-2.5 py-1.5 text-[12px]"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              {tr("重置", "Reset")}
            </button>
          )}

          {/* Table / Grid View Toggle */}
          <div className="orion-segment ml-auto">
            <button
              type="button"
              data-active={viewMode === "table"}
              onClick={() => handleChangeViewMode("table")}
              className="orion-segment-item inline-flex items-center gap-1"
              title={tr("表格视图", "Table View")}
            >
              <Table2 className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">{tr("表格", "Table")}</span>
            </button>
            <button
              type="button"
              data-active={viewMode === "grid"}
              onClick={() => handleChangeViewMode("grid")}
              className="orion-segment-item inline-flex items-center gap-1"
              title={tr("卡片视图", "Card Grid")}
            >
              <LayoutGrid className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">{tr("卡片", "Cards")}</span>
            </button>
          </div>
        </div>

        {/* Main Content: Table or Card Grid */}
        {loading ? (
          <div className="orion-card flex items-center justify-center py-20">
            <Loader2 className="h-6 w-6 animate-spin" style={{ color: "var(--accent)" }} />
          </div>
        ) : filteredExpenses.length === 0 ? (
          <div className="orion-card">
            <EmptyState
              icon={<Receipt className="h-5 w-5" />}
              title={
                hasAnyFilter
                  ? tr("没有符合筛选条件的账目", "No matching expenses found")
                  : tr("暂无账目记录", "No expenses yet")
              }
              description={
                hasAnyFilter
                  ? tr("请调整筛选条件后重试", "Try adjusting your filters")
                  : undefined
              }
              action={
                hasAnyFilter ? (
                  <button
                    type="button"
                    onClick={handleResetFilters}
                    className="orion-btn-secondary px-3.5 py-1.5 text-[12.5px]"
                  >
                    <RotateCcw className="h-3.5 w-3.5" />
                    {tr("清空筛选", "Reset Filters")}
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={handleOpenCreate}
                    className="orion-btn-primary px-4 py-2 text-[13px]"
                  >
                    <Plus className="h-4 w-4" />
                    {tr("新增账目", "New Expense")}
                  </button>
                )
              }
            />
          </div>
        ) : viewMode === "table" ? (
          <div className="orion-card overflow-hidden">
            <div className="relative overflow-x-auto">
              {filtering && (
                <div className="pointer-events-none absolute top-2 right-3 z-10">
                  <Loader2 className="h-3.5 w-3.5 animate-spin" style={{ color: "var(--accent)" }} />
                </div>
              )}
              <table className="w-full min-w-[980px] border-collapse text-left">
                <thead>
                  <tr
                    className="text-[11.5px] font-semibold"
                    style={{
                      backgroundColor: "var(--bg-elevated)",
                      color: "var(--text-secondary)",
                      borderBottom: "1px solid var(--border-subtle)",
                    }}
                  >
                    <th className="px-4 py-3">{tr("商品 / 品牌 / 规格", "Item / Brand / Spec")}</th>
                    <th className="px-3 py-3">{tr("货号", "Catalog No.")}</th>
                    <th className="px-3 py-3">{tr("所属研究线", "Research Line")}</th>
                    <th className="px-3 py-3">{tr("实验用途", "Purpose")}</th>
                    <th className="px-3 py-3 text-right">{tr("单价 × 数量 / 总额", "Price × Qty / Total")}</th>
                    <th className="px-3 py-3">{tr("日期与状态", "Date & Status")}</th>
                    <th className="px-4 py-3 text-right">{tr("操作", "Actions")}</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredExpenses.map((exp) => {
                    const cat = getCategoryMeta(exp.category);
                    const statusMeta = getStatusMeta(exp.status);
                    const lineName = exp.researchLine.trim();
                    const lineColor = lineName
                      ? topicColorMap.get(lineName) || DEFAULT_ACCENT_COLOR
                      : FALLBACK_LINE_COLOR;
                    const normalizedUrl = normalizeHttpUrl(exp.productUrl);
                    const deliveryNoteKind = getDeliveryNoteFileKind(exp.deliveryNotePath);
                    const calcTotal = roundMoney(exp.unitPrice * exp.quantity);
                    const hasManualOverride = Math.abs(roundMoney(exp.totalAmount) - calcTotal) > 0.01;

                    return (
                      <tr
                        key={exp.id}
                        className="group transition-colors hover:bg-[var(--bg-hover)]/45"
                        style={{ borderBottom: "1px solid var(--border-subtle)" }}
                      >
                        {/* 1. Thumbnail + Item Name + Brand + Spec + Official URL */}
                        <td className="px-4 py-3 align-top">
                          <div className="flex items-start gap-3">
                            <ExpenseThumbnail
                              expense={exp}
                              size={44}
                              onPreview={handlePreviewProductImage}
                            />
                            <div className="min-w-0 flex-1">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span
                                  className="text-[13px] font-semibold leading-snug"
                                  style={{ color: "var(--text-primary)" }}
                                >
                                  {exp.itemName}
                                </span>
                                <span
                                  className="rounded px-1.5 py-0.5 text-[10px] font-medium"
                                  style={{
                                    backgroundColor: `${cat.color}1a`,
                                    color: cat.color,
                                  }}
                                >
                                  {isEn ? cat.en : cat.zh}
                                </span>
                              </div>

                              <div
                                className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11.5px]"
                                style={{ color: "var(--text-secondary)" }}
                              >
                                {exp.vendor && <span>{exp.vendor}</span>}
                                {exp.vendor && exp.spec && <span className="opacity-45">·</span>}
                                {exp.spec && <span>{exp.spec}</span>}
                                {normalizedUrl && (
                                  <button
                                    type="button"
                                    onClick={() => void openExternalUrl(normalizedUrl)}
                                    title={normalizedUrl}
                                    className="inline-flex cursor-pointer items-center gap-1 rounded border px-1.5 py-0.5 text-[10.5px] font-medium transition-colors hover:bg-[var(--accent-soft)]"
                                    style={{
                                      borderColor: "var(--accent-border)",
                                      color: "var(--accent)",
                                    }}
                                  >
                                    <ExternalLink className="h-2.5 w-2.5" />
                                    <span className="max-w-[120px] truncate">
                                      {getUrlHostname(normalizedUrl)}
                                    </span>
                                  </button>
                                )}
                              </div>
                            </div>
                          </div>
                        </td>

                        {/* 2. Catalog No. */}
                        <td className="px-3 py-3 align-top">
                          {exp.catalogNo.trim() ? (
                            <button
                              type="button"
                              onClick={() => void handleCopyCatalogNo(exp)}
                              title={tr("点击复制货号", "Click to copy catalog number")}
                              className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border px-2 py-1 font-mono text-[11.5px] transition-colors hover:border-[var(--border-strong)] hover:bg-[var(--bg-elevated)]"
                              style={{
                                borderColor: "var(--border-subtle)",
                                backgroundColor: "var(--bg-surface)",
                                color: "var(--text-primary)",
                              }}
                            >
                              <span className="max-w-[120px] truncate">{exp.catalogNo}</span>
                              {copiedId === exp.id ? (
                                <Check className="h-3 w-3 shrink-0" style={{ color: "var(--emerald)" }} />
                              ) : (
                                <Copy className="h-3 w-3 shrink-0 opacity-50" />
                              )}
                            </button>
                          ) : (
                            <span className="text-[12px]" style={{ color: "var(--text-muted)" }}>
                              —
                            </span>
                          )}
                        </td>

                        {/* 3. Research Line */}
                        <td className="px-3 py-3 align-top">
                          <button
                            type="button"
                            onClick={() =>
                              setSelectedLine(
                                lineName ? lineName : UNASSIGNED_LINE_KEY,
                              )
                            }
                            className="inline-flex max-w-[160px] cursor-pointer items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11.5px] font-medium transition-opacity hover:opacity-85"
                            style={{
                              borderColor: `${lineColor}44`,
                              backgroundColor: `${lineColor}14`,
                              color: lineName ? "var(--text-primary)" : "var(--text-muted)",
                            }}
                            title={tr("点击按此研究线筛选", "Click to filter by this research line")}
                          >
                            <span
                              className="h-2 w-2 shrink-0 rounded-full"
                              style={{ backgroundColor: lineColor }}
                            />
                            <span className="truncate">
                              {lineName || tr("未归类", "Unassigned")}
                            </span>
                          </button>
                        </td>

                        {/* 4. Experiment Purpose + SOP/Log links */}
                        <td className="max-w-[230px] px-3 py-3 align-top">
                          <div
                            className="line-clamp-2 text-[12px] leading-relaxed"
                            style={{
                              color: exp.experimentPurpose
                                ? "var(--text-primary)"
                                : "var(--text-muted)",
                            }}
                          >
                            {exp.experimentPurpose || "—"}
                          </div>
                          {(exp.sopTitle || exp.logTitle) && (
                            <div className="mt-1.5 flex flex-wrap gap-1">
                              {exp.sopTitle && exp.linkedSopId && (
                                <button
                                  type="button"
                                  onClick={() =>
                                    onNavigate("lab", {
                                      sopId: exp.linkedSopId ?? undefined,
                                      labTab: "library",
                                    })
                                  }
                                  className="orion-mention-chip orion-mention-chip--sop !text-[10.5px]"
                                  title={exp.sopTitle}
                                >
                                  <FlaskConical className="h-2.5 w-2.5 shrink-0" />
                                  <span className="max-w-[110px] truncate">{exp.sopTitle}</span>
                                </button>
                              )}
                              {exp.logTitle && exp.linkedLogId && (
                                <button
                                  type="button"
                                  onClick={() =>
                                    onNavigate("lab", {
                                      logId: exp.linkedLogId ?? undefined,
                                      labTab: "daily",
                                    })
                                  }
                                  className="orion-mention-chip !text-[10.5px]"
                                  title={exp.logTitle}
                                >
                                  <ClipboardList className="h-2.5 w-2.5 shrink-0" />
                                  <span className="max-w-[110px] truncate">{exp.logTitle}</span>
                                </button>
                              )}
                            </div>
                          )}
                        </td>

                        {/* 5. Pricing */}
                        <td className="px-3 py-3 text-right align-top tabular-nums">
                          <div
                            className="text-[13.5px] font-semibold"
                            style={{ color: "var(--text-primary)" }}
                          >
                            {formatMoney(exp.totalAmount, exp.currency)}
                          </div>
                          <div className="mt-0.5 text-[11px]" style={{ color: "var(--text-muted)" }}>
                            {formatMoney(exp.unitPrice, exp.currency)} × {formatQuantity(exp.quantity)}
                            {hasManualOverride && (
                              <span
                                className="ml-1"
                                title={tr("已手动调整总金额", "Manual total override")}
                              >
                                *
                              </span>
                            )}
                          </div>
                        </td>

                        {/* 6. Date & Clickable Status */}
                        <td className="px-3 py-3 align-top">
                          <div className="flex flex-col items-start gap-1">
                            <span
                              className="tabular-nums text-[12px]"
                              style={{ color: "var(--text-primary)" }}
                            >
                              {exp.purchaseDate || "—"}
                            </span>
                            <Badge
                              variant={statusMeta.variant}
                              size="xs"
                              dot
                              onClick={() => void handleCycleStatus(exp)}
                              title={tr(
                                "点击切换为「{next}」",
                                'Click to mark as "{next}"',
                                {
                                  next: isEn
                                    ? getStatusMeta(statusMeta.next).en
                                    : getStatusMeta(statusMeta.next).zh,
                                },
                              )}
                            >
                              {updatingStatusId === exp.id ? (
                                <Loader2 className="h-2.5 w-2.5 animate-spin" />
                              ) : null}
                              {isEn ? statusMeta.en : statusMeta.zh}
                            </Badge>
                            {exp.invoiceNo && (
                              <span
                                className="max-w-[125px] truncate font-mono text-[10.5px]"
                                style={{ color: "var(--text-muted)" }}
                                title={exp.invoiceNo}
                              >
                                #{exp.invoiceNo}
                              </span>
                            )}
                            {exp.deliveryNotePath?.trim() && (
                              <button
                                type="button"
                                onClick={() => void handleOpenDeliveryNote(exp)}
                                title={
                                  deliveryNoteKind === "pdf"
                                    ? tr("打开送货单 PDF", "Open delivery note PDF")
                                    : tr("预览送货单", "Preview delivery note")
                                }
                                className="inline-flex cursor-pointer items-center gap-1 rounded-md border px-1.5 py-0.5 text-[10.5px] font-medium transition-colors hover:bg-[var(--accent-soft)]"
                                style={{
                                  borderColor: "var(--accent-border)",
                                  backgroundColor: "var(--bg-surface)",
                                  color: "var(--accent)",
                                }}
                              >
                                {deliveryNoteKind === "pdf" ? (
                                  <FileText className="h-3 w-3 shrink-0" />
                                ) : (
                                  <ImageIcon className="h-3 w-3 shrink-0" />
                                )}
                                <span>{tr("送货单", "Delivery Note")}</span>
                              </button>
                            )}
                          </div>
                        </td>

                        {/* 7. Actions */}
                        <td className="px-4 py-3 text-right align-top">
                          <div className="inline-flex items-center gap-0.5">
                            <button
                              type="button"
                              onClick={() => handleOpenEdit(exp)}
                              title={tr("编辑", "Edit")}
                              className="orion-btn-ghost p-1.5"
                            >
                              <Edit3 className="h-3.5 w-3.5" />
                            </button>
                            <button
                              type="button"
                              onClick={() => handleOpenDuplicate(exp)}
                              title={tr("复制（快速复购）", "Duplicate for repeat order")}
                              className="orion-btn-ghost p-1.5"
                            >
                              <CopyPlus className="h-3.5 w-3.5" />
                            </button>
                            <button
                              type="button"
                              onClick={() => setDeleteTarget(exp)}
                              title={tr("删除", "Delete")}
                              className="orion-btn-ghost p-1.5 hover:text-[var(--danger)]"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            {/* Table Summary Footer */}
            <div
              className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 text-[12px]"
              style={{
                backgroundColor: "var(--bg-elevated)",
                color: "var(--text-secondary)",
              }}
            >
              <span className="tabular-nums">
                {tr("当前显示 {count} 条账目", "Showing {count} expenses", {
                  count: filteredExpenses.length,
                })}
              </span>
              <div className="flex items-center gap-2">
                <span>{tr("筛选合计：", "Filtered Total:")}</span>
                <span
                  className="tabular-nums text-[13.5px] font-bold"
                  style={{ color: "var(--text-primary)" }}
                >
                  {formatCurrencyTotalsInline(kpiFilteredTotals)}
                </span>
              </div>
            </div>
          </div>
        ) : (
          /* Card Grid View */
          <StaggerGrid className="grid grid-cols-1 gap-3.5 md:grid-cols-2 xl:grid-cols-3">
            {filteredExpenses.map((exp, idx) => {
              const cat = getCategoryMeta(exp.category);
              const statusMeta = getStatusMeta(exp.status);
              const lineName = exp.researchLine.trim();
              const lineColor = lineName
                ? topicColorMap.get(lineName) || DEFAULT_ACCENT_COLOR
                : FALLBACK_LINE_COLOR;
              const normalizedUrl = normalizeHttpUrl(exp.productUrl);
              const deliveryNoteKind = getDeliveryNoteFileKind(exp.deliveryNotePath);

              return (
                <StaggerItem key={exp.id} index={idx}>
                  <div className="orion-card orion-card-hover flex h-full flex-col justify-between p-4">
                    <div className="space-y-3">
                      {/* Top row: photo + title + price */}
                      <div className="flex items-start gap-3">
                        <ExpenseThumbnail
                          expense={exp}
                          size={56}
                          onPreview={handlePreviewProductImage}
                        />
                        <div className="min-w-0 flex-1">
                          <div className="flex items-start justify-between gap-2">
                            <h3
                              className="line-clamp-2 text-[13.5px] font-semibold leading-snug"
                              style={{ color: "var(--text-primary)" }}
                            >
                              {exp.itemName}
                            </h3>
                            <div
                              className="shrink-0 text-right tabular-nums text-[14px] font-bold"
                              style={{ color: "var(--text-primary)" }}
                            >
                              {formatMoney(exp.totalAmount, exp.currency)}
                            </div>
                          </div>

                          <div
                            className="mt-1 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[11.5px]"
                            style={{ color: "var(--text-secondary)" }}
                          >
                            {exp.vendor && <span>{exp.vendor}</span>}
                            {exp.vendor && exp.spec && <span className="opacity-40">·</span>}
                            {exp.spec && <span>{exp.spec}</span>}
                          </div>

                          <div
                            className="mt-1 text-[11px] tabular-nums"
                            style={{ color: "var(--text-muted)" }}
                          >
                            {formatMoney(exp.unitPrice, exp.currency)} × {formatQuantity(exp.quantity)}
                          </div>
                        </div>
                      </div>

                      {/* Badges Row */}
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span
                          className="inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px] font-medium"
                          style={{
                            borderColor: `${lineColor}44`,
                            backgroundColor: `${lineColor}14`,
                            color: lineName ? "var(--text-primary)" : "var(--text-muted)",
                          }}
                        >
                          <span
                            className="h-1.5 w-1.5 rounded-full"
                            style={{ backgroundColor: lineColor }}
                          />
                          {lineName || tr("未归类", "Unassigned")}
                        </span>

                        <span
                          className="rounded px-1.5 py-0.5 text-[10.5px] font-medium"
                          style={{
                            backgroundColor: `${cat.color}1a`,
                            color: cat.color,
                          }}
                        >
                          {isEn ? cat.en : cat.zh}
                        </span>

                        {exp.catalogNo.trim() && (
                          <button
                            type="button"
                            onClick={() => void handleCopyCatalogNo(exp)}
                            className="inline-flex cursor-pointer items-center gap-1 rounded border px-1.5 py-0.5 font-mono text-[10.5px] transition-colors hover:bg-[var(--bg-hover)]"
                            style={{
                              borderColor: "var(--border-subtle)",
                              color: "var(--text-secondary)",
                            }}
                          >
                            {exp.catalogNo}
                            {copiedId === exp.id ? (
                              <Check className="h-2.5 w-2.5" style={{ color: "var(--emerald)" }} />
                            ) : (
                              <Copy className="h-2.5 w-2.5 opacity-55" />
                            )}
                          </button>
                        )}

                        {exp.deliveryNotePath?.trim() && (
                          <button
                            type="button"
                            onClick={() => void handleOpenDeliveryNote(exp)}
                            title={
                              deliveryNoteKind === "pdf"
                                ? tr("打开送货单 PDF", "Open delivery note PDF")
                                : tr("预览送货单", "Preview delivery note")
                            }
                            className="inline-flex cursor-pointer items-center gap-1 rounded border px-1.5 py-0.5 text-[10.5px] font-medium transition-colors hover:bg-[var(--accent-soft)]"
                            style={{
                              borderColor: "var(--accent-border)",
                              backgroundColor: "var(--bg-surface)",
                              color: "var(--accent)",
                            }}
                          >
                            {deliveryNoteKind === "pdf" ? (
                              <FileText className="h-2.5 w-2.5 shrink-0" />
                            ) : (
                              <ImageIcon className="h-2.5 w-2.5 shrink-0" />
                            )}
                            <span>{tr("送货单", "Delivery Note")}</span>
                          </button>
                        )}
                      </div>

                      {/* Purpose */}
                      {exp.experimentPurpose && (
                        <p
                          className="line-clamp-2 rounded-lg px-2.5 py-1.5 text-[12px]"
                          style={{
                            backgroundColor: "var(--bg-elevated)",
                            color: "var(--text-secondary)",
                          }}
                        >
                          {exp.experimentPurpose}
                        </p>
                      )}
                    </div>

                    {/* Footer: Date, Status, Link, Actions */}
                    <div
                      className="mt-3.5 flex items-center justify-between gap-2 border-t pt-2.5"
                      style={{ borderColor: "var(--border-subtle)" }}
                    >
                      <div className="flex items-center gap-2">
                        <span className="tabular-nums text-[11.5px]" style={{ color: "var(--text-muted)" }}>
                          {exp.purchaseDate}
                        </span>
                        <Badge
                          variant={statusMeta.variant}
                          size="xs"
                          dot
                          onClick={() => void handleCycleStatus(exp)}
                          title={tr("点击切换下一状态", "Click to cycle status")}
                        >
                          {isEn ? statusMeta.en : statusMeta.zh}
                        </Badge>
                      </div>

                      <div className="flex items-center gap-0.5">
                        {normalizedUrl && (
                          <button
                            type="button"
                            onClick={() => void openExternalUrl(normalizedUrl)}
                            title={normalizedUrl}
                            className="orion-btn-ghost p-1.5"
                            style={{ color: "var(--accent)" }}
                          >
                            <ExternalLink className="h-3.5 w-3.5" />
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => handleOpenEdit(exp)}
                          title={tr("编辑", "Edit")}
                          className="orion-btn-ghost p-1.5"
                        >
                          <Edit3 className="h-3.5 w-3.5" />
                        </button>
                        <button
                          type="button"
                          onClick={() => handleOpenDuplicate(exp)}
                          title={tr("复制", "Duplicate")}
                          className="orion-btn-ghost p-1.5"
                        >
                          <CopyPlus className="h-3.5 w-3.5" />
                        </button>
                        <button
                          type="button"
                          onClick={() => setDeleteTarget(exp)}
                          title={tr("删除", "Delete")}
                          className="orion-btn-ghost p-1.5 hover:text-[var(--danger)]"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    </div>
                  </div>
                </StaggerItem>
              );
            })}
          </StaggerGrid>
        )}

        {/* Create / Edit / Duplicate Modal */}
        <ExpenseFormModal
          open={formOpen}
          editingExpense={editingExpense}
          duplicateFrom={duplicateSource}
          defaultResearchLine={defaultFormLine}
          topics={topics}
          sops={sops}
          logs={logs}
          onClose={() => {
            setFormOpen(false);
            setEditingExpense(null);
            setDuplicateSource(null);
          }}
          onSaved={() => void handleFormSaved()}
          onDraftChanged={refreshStashedDraft}
        />

        {/* PDF Export Modal */}
        <ExpensePdfExportModal
          open={pdfModalOpen}
          topics={topics}
          allExpenses={allExpenses}
          activeFilter={activeFilter}
          activeResearchLine={selectedLine}
          onClose={() => setPdfModalOpen(false)}
          onTriggerPrintFallback={handleTriggerPrintFallback}
        />

        {/* Delete Confirmation Dialog */}
        <ConfirmDialog
          open={Boolean(deleteTarget)}
          onClose={() => setDeleteTarget(null)}
          onConfirm={() => void handleConfirmDelete()}
          loading={deleting}
          title={tr("删除账目记录", "Delete Expense")}
          description={tr(
            "确定删除「{name}」（{amount}）？删除后不可恢复。",
            'Delete "{name}" ({amount})? This action cannot be undone.',
            {
              name: deleteTarget?.itemName ?? "",
              amount: deleteTarget
                ? formatMoney(deleteTarget.totalAmount, deleteTarget.currency)
                : "",
            },
          )}
          confirmText={tr("确认删除", "Delete")}
        />

        {/* Image Lightbox Modal (Product Photos & Delivery Notes) */}
        <Modal
          open={Boolean(lightbox)}
          onClose={() => setLightbox(null)}
          size="md"
          title={lightbox?.title}
          subtitle={lightbox?.subtitle}
          footer={
            lightbox && (
              <div className="flex w-full flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  {lightbox.localPath && (
                    <>
                      <button
                        type="button"
                        onClick={() => void handleOpenLocalTarget(lightbox.localPath!, false)}
                        className="orion-btn-secondary px-3 py-1.5 text-[12.5px]"
                      >
                        <ExternalLink className="h-3.5 w-3.5" />
                        {tr("打开原文件", "Open File")}
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleOpenLocalTarget(lightbox.localPath!, true)}
                        className="orion-btn-ghost px-2.5 py-1.5 text-[12.5px]"
                      >
                        <FolderOpen className="h-3.5 w-3.5" />
                        {tr("打开目录", "Open Folder")}
                      </button>
                    </>
                  )}
                  {lightbox.externalUrl && (
                    <button
                      type="button"
                      onClick={() => {
                        if (lightbox.externalUrl) void openExternalUrl(lightbox.externalUrl);
                      }}
                      className="orion-btn-secondary px-3 py-1.5 text-[12.5px]"
                    >
                      <ExternalLink className="h-3.5 w-3.5" />
                      {tr("打开商品官网", "Open Product Page")}
                    </button>
                  )}
                </div>
                <button
                  type="button"
                  onClick={() => setLightbox(null)}
                  className="orion-btn-primary px-3.5 py-1.5 text-[12.5px]"
                >
                  {tr("关闭", "Close")}
                </button>
              </div>
            )
          }
        >
          {lightbox && (
            <div className="flex items-center justify-center rounded-xl bg-black/5 p-3">
              <img
                src={lightbox.src}
                alt={lightbox.title}
                className="max-h-[60vh] max-w-full rounded-lg object-contain"
              />
            </div>
          )}
        </Modal>
      </div>

      {/* Print-Only Fallback Table Sheet (Hidden on Screen, Visible on window.print()) */}
      <section
        className="accounting-print-sheet"
        data-orientation={effectivePrintConfig.orientation}
        aria-hidden="true"
      >
        <div className="accounting-print-header">
          <div>
            <h1 className="accounting-print-title">{effectivePrintConfig.title}</h1>
            <div className="accounting-print-subtitle">
              {effectivePrintConfig.filterSummary}
            </div>
          </div>
          <div className="accounting-print-meta">
            <div>
              {tr("导出时间：", "Exported: ")}
              {fmtDateTime(new Date())}
            </div>
            <div>
              {tr("共 {count} 条账目", "{count} items", {
                count: effectivePrintConfig.expenses.length,
              })}
            </div>
          </div>
        </div>

        <table className="accounting-print-table">
          <thead>
            <tr>
              <th style={{ width: "26px" }}>#</th>
              {effectivePrintConfig.includeImages && (
                <th style={{ width: "44px" }}>{tr("图片", "Photo")}</th>
              )}
              <th>{tr("品名 / 品牌 / 规格", "Item / Brand / Spec")}</th>
              <th>{tr("货号", "Catalog No.")}</th>
              <th>{tr("研究线", "Research Line")}</th>
              <th>{tr("实验用途", "Purpose")}</th>
              <th className="accounting-print-num">{tr("单价 × 数量", "Price × Qty")}</th>
              <th className="accounting-print-num">{tr("总金额", "Total")}</th>
              <th>{tr("日期 / 状态", "Date / Status")}</th>
              {effectivePrintConfig.includeNotes && (
                <th>{tr("发票 / 备注", "Invoice / Notes")}</th>
              )}
            </tr>
          </thead>
          <tbody>
            {effectivePrintConfig.expenses.map((exp, idx) => {
              const imgSrc = resolveExpenseImageSrc({
                imagePath: exp.imagePath,
                imageSourceUrl: exp.imageSourceUrl,
              });
              const cat = getCategoryMeta(exp.category);
              const st = getStatusMeta(exp.status);
              return (
                <tr key={exp.id}>
                  <td className="accounting-print-num">{idx + 1}</td>
                  {effectivePrintConfig.includeImages && (
                    <td>
                      {imgSrc ? (
                        <img src={imgSrc} alt="" className="accounting-print-thumb" />
                      ) : (
                        <div className="accounting-print-thumb-empty">—</div>
                      )}
                    </td>
                  )}
                  <td>
                    <div style={{ fontWeight: 600 }}>{exp.itemName}</div>
                    <div style={{ fontSize: "9px", color: "#475569", marginTop: "2px" }}>
                      {[isEn ? cat.en : cat.zh, exp.vendor, exp.spec].filter(Boolean).join(" · ")}
                    </div>
                  </td>
                  <td className="accounting-print-mono">{exp.catalogNo || "—"}</td>
                  <td>{exp.researchLine || tr("未归类", "Unassigned")}</td>
                  <td>{exp.experimentPurpose || "—"}</td>
                  <td className="accounting-print-num">
                    {formatMoney(exp.unitPrice, exp.currency)} × {formatQuantity(exp.quantity)}
                  </td>
                  <td className="accounting-print-num" style={{ fontWeight: 700 }}>
                    {formatMoney(exp.totalAmount, exp.currency)}
                  </td>
                  <td>
                    <div style={{ fontVariantNumeric: "tabular-nums" }}>{exp.purchaseDate}</div>
                    <span
                      className="accounting-print-status"
                      style={{
                        backgroundColor: st.printBg,
                        color: st.printColor,
                        borderColor: st.printBorder,
                        marginTop: "2px",
                      }}
                    >
                      {isEn ? st.en : st.zh}
                    </span>
                  </td>
                  {effectivePrintConfig.includeNotes && (
                    <td>
                      {exp.invoiceNo && (
                        <div className="accounting-print-mono">#{exp.invoiceNo}</div>
                      )}
                      {exp.deliveryNotePath?.trim() && (
                        <div style={{ fontSize: "9px", color: "#1d4ed8", fontWeight: 600 }}>
                          {tr("已附送货单", "Delivery Note")}
                        </div>
                      )}
                      {exp.notes && <div>{exp.notes}</div>}
                      {!exp.invoiceNo && !exp.notes && !exp.deliveryNotePath?.trim() && "—"}
                    </td>
                  )}
                </tr>
              );
            })}
          </tbody>
        </table>

        <div className="accounting-print-summary">
          <div>
            <strong>{tr("账目汇总", "Summary")}:</strong>{" "}
            {tr("共 {count} 条记录", "{count} expenses", {
              count: effectivePrintConfig.expenses.length,
            })}
          </div>
          <div style={{ fontWeight: 700, fontSize: "12px", fontVariantNumeric: "tabular-nums" }}>
            {tr("总计：", "Grand Total: ")}
            {formatCurrencyTotalsInline(printTotals)}
          </div>
        </div>
      </section>
    </>
  );
}
