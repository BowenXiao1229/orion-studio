import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  HardDrive,
  PieChart,
  RefreshCw,
  Search,
  ShieldAlert,
  ShieldCheck,
  Trash2,
} from "lucide-react";
import type {
  CacheCategoryItem,
  LocalStorageUsageReport,
  StorageUsageCategory,
  UnusedCacheCleanResult,
  UnusedCacheScanReport,
} from "../../types/orion";
import {
  isTauriRuntime,
  storageCleanUnusedCache,
  storageGetUsage,
  storageResetAllLocalData,
  storageScanUnusedCache,
} from "../../lib/tauri";
import { Badge, Modal, cn, getErrorMessage } from "../SharedUi";
import { AnimatedNumber, MotionCollapse } from "../Motion";
import { useI18n } from "../I18nContext";
import { useToast } from "../ToastContext";
import {
  SettingsButton,
  SettingsCard,
  SettingsNotice,
  type SettingsNoticeTone,
  SettingsStatTile,
} from "./SettingsPrimitives";

export interface DataMaintenancePanelProps {
  className?: string;
}

const RESET_COUNTDOWN_SECONDS = 5;

const USAGE_CATEGORY_COLORS: Record<string, string> = {
  database: "#3b82f6",
  lab_media: "#10b981",
  expense_media: "#f59e0b",
  clip_media: "#8b5cf6",
  avatars: "#ec4899",
  oa_pdfs: "#06b6d4",
  zotero_snapshot: "#6366f1",
  backups: "#14b8a6",
  updates_temp: "#f97316",
  other: "#64748b",
};

const KNOWN_ORION_LOCAL_STORAGE_KEYS = [
  "orion-studio-theme",
  "orion-studio-contrast",
  "orion.locale.v1",
  "orion.nav.order.v1",
  "orion.accounting.viewMode.v1",
];

export function formatStorageBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const safe = Math.max(0, Math.round(bytes));
  if (safe === 0) return "0 B";
  if (safe < 1024) return `${safe} B`;
  if (safe < 1024 * 1024) return `${(safe / 1024).toFixed(1)} KB`;
  if (safe < 1024 * 1024 * 1024) return `${(safe / (1024 * 1024)).toFixed(2)} MB`;
  return `${(safe / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function formatUsagePercent(bytes: number, percentage: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0.0%";
  if (!Number.isFinite(percentage) || percentage < 0.1) return "<0.1%";
  return `${percentage.toFixed(1)}%`;
}

function getCategoryColor(key: string): string {
  return USAGE_CATEGORY_COLORS[key] ?? "#64748b";
}

function clearOrionFrontendStorage(): void {
  if (typeof window === "undefined") return;
  try {
    for (const key of KNOWN_ORION_LOCAL_STORAGE_KEYS) {
      window.localStorage.removeItem(key);
    }
    for (let i = window.localStorage.length - 1; i >= 0; i -= 1) {
      const key = window.localStorage.key(i);
      if (key && /^orion([.\-_]|$)/i.test(key)) {
        window.localStorage.removeItem(key);
      }
    }
  } catch {
    // Ignore storage access errors in restricted webviews
  }
  try {
    window.sessionStorage.clear();
  } catch {
    // Ignore sessionStorage errors
  }
}

interface CleanNoticeState {
  tone: SettingsNoticeTone;
  summary: string;
  errors: string[];
}

export function DataMaintenancePanel({
  className,
}: DataMaintenancePanelProps) {
  const { tr, fmtDateTime, isEn } = useI18n();
  const toast = useToast();

  // Lifecycle & re-entrancy guards
  const mountedRef = useRef(true);
  const loadingUsageRef = useRef(false);
  const scanningRef = useRef(false);
  const cleaningRef = useRef(false);
  const resettingRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Software storage usage overview state
  const [usageLoading, setUsageLoading] = useState(false);
  const [usageReport, setUsageReport] = useState<LocalStorageUsageReport | null>(null);
  const [usageError, setUsageError] = useState<string | null>(null);
  const [hoveredUsageKey, setHoveredUsageKey] = useState<string | null>(null);
  const [showEmptyUsageCats, setShowEmptyUsageCats] = useState(false);

  // Cache scan & clean state
  const [scanning, setScanning] = useState(false);
  const [cleaning, setCleaning] = useState(false);
  const [scanReport, setScanReport] = useState<UnusedCacheScanReport | null>(null);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [expandedSampleIds, setExpandedSampleIds] = useState<Record<string, boolean>>({});
  const [scanError, setScanError] = useState<string | null>(null);
  const [cleanNotice, setCleanNotice] = useState<CleanNoticeState | null>(null);

  // Full local data reset state (mandatory 5-second countdown)
  const [resetModalOpen, setResetModalOpen] = useState(false);
  const [resetCountdown, setResetCountdown] = useState(RESET_COUNTDOWN_SECONDS);
  const resetCountdownRef = useRef(RESET_COUNTDOWN_SECONDS);
  const [resetting, setResetting] = useState(false);
  const [reloading, setReloading] = useState(false);
  const [resetError, setResetError] = useState<string | null>(null);

  const busy = scanning || cleaning || resetting || reloading;

  const loadStorageUsage = useCallback(
    async (silent = false) => {
      if (loadingUsageRef.current) return;
      if (!isTauriRuntime()) {
        if (!silent) {
          toast.warning(
            tr("请在桌面端运行以查看本地存储占用", "Desktop app required to inspect local storage"),
          );
        }
        return;
      }

      loadingUsageRef.current = true;
      setUsageLoading(true);
      setUsageError(null);

      try {
        const report = await storageGetUsage();
        if (!mountedRef.current) return;
        setUsageReport(report);
      } catch (err) {
        if (!mountedRef.current) return;
        const msg = getErrorMessage(err);
        setUsageError(msg);
        if (!silent) {
          toast.error(msg, tr("获取存储占用失败", "Failed to read storage usage"));
        }
      } finally {
        loadingUsageRef.current = false;
        if (mountedRef.current) {
          setUsageLoading(false);
        }
      }
    },
    [toast, tr],
  );

  // Auto-load storage usage breakdown on mount
  useEffect(() => {
    if (isTauriRuntime()) {
      void loadStorageUsage(true);
    }
  }, [loadStorageUsage]);

  // Mandatory 5-second countdown whenever reset modal opens; cleared on close/unmount
  useEffect(() => {
    if (!resetModalOpen) {
      resetCountdownRef.current = RESET_COUNTDOWN_SECONDS;
      setResetCountdown(RESET_COUNTDOWN_SECONDS);
      return;
    }

    resetCountdownRef.current = RESET_COUNTDOWN_SECONDS;
    setResetCountdown(RESET_COUNTDOWN_SECONDS);

    const timerId = window.setInterval(() => {
      setResetCountdown((prev) => {
        const next = prev <= 1 ? 0 : prev - 1;
        resetCountdownRef.current = next;
        if (next === 0) {
          window.clearInterval(timerId);
        }
        return next;
      });
    }, 1000);

    return () => {
      window.clearInterval(timerId);
    };
  }, [resetModalOpen]);

  // Prevent Enter-key bypass during countdown while confirmation modal is open
  useEffect(() => {
    if (!resetModalOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Enter" && resetCountdownRef.current > 0) {
        e.preventDefault();
        e.stopPropagation();
      }
    };
    window.addEventListener("keydown", handleKeyDown, true);
    return () => {
      window.removeEventListener("keydown", handleKeyDown, true);
    };
  }, [resetModalOpen]);

  const { activeUsageCategories, emptyUsageCategories, barSegments } = useMemo(() => {
    if (!usageReport) {
      return {
        activeUsageCategories: [] as StorageUsageCategory[],
        emptyUsageCategories: [] as StorageUsageCategory[],
        barSegments: [] as StorageUsageCategory[],
      };
    }
    const active: StorageUsageCategory[] = [];
    const empty: StorageUsageCategory[] = [];
    const segments: StorageUsageCategory[] = [];
    for (const cat of usageReport.categories) {
      if (cat.bytes > 0) {
        segments.push(cat);
      }
      if (cat.bytes > 0 || cat.fileCount > 0) {
        active.push(cat);
      } else {
        empty.push(cat);
      }
    }
    return {
      activeUsageCategories: active,
      emptyUsageCategories: empty,
      barSegments: segments,
    };
  }, [usageReport]);

  const applyScanReport = useCallback((report: UnusedCacheScanReport) => {
    setScanReport(report);
    setSelectedIds(
      report.categories.filter((cat) => cat.defaultSelected).map((cat) => cat.id),
    );
    setExpandedSampleIds({});
  }, []);

  const handleScanCache = useCallback(async () => {
    if (scanningRef.current || cleaningRef.current || resettingRef.current) return;
    if (!isTauriRuntime()) {
      toast.warning(
        tr("请在桌面端运行以扫描本地缓存", "Desktop app required to scan local cache"),
      );
      return;
    }

    scanningRef.current = true;
    setScanning(true);
    setScanError(null);
    setCleanNotice(null);

    try {
      const report = await storageScanUnusedCache();
      if (!mountedRef.current) return;
      applyScanReport(report);
    } catch (err) {
      if (!mountedRef.current) return;
      const msg = getErrorMessage(err);
      setScanError(msg);
      toast.error(msg, tr("扫描缓存失败", "Cache scan failed"));
    } finally {
      scanningRef.current = false;
      if (mountedRef.current) {
        setScanning(false);
      }
    }
  }, [applyScanReport, toast, tr]);

  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds]);

  const { selectedBytes, selectedFiles, allSelected } = useMemo(() => {
    if (!scanReport || scanReport.categories.length === 0) {
      return { selectedBytes: 0, selectedFiles: 0, allSelected: false };
    }
    let bytes = 0;
    let files = 0;
    let count = 0;
    for (const cat of scanReport.categories) {
      if (selectedSet.has(cat.id)) {
        bytes += cat.bytes;
        files += cat.fileCount;
        count += 1;
      }
    }
    return {
      selectedBytes: bytes,
      selectedFiles: files,
      allSelected: count === scanReport.categories.length,
    };
  }, [scanReport, selectedSet]);

  const toggleCategory = (id: string) => {
    if (busy) return;
    setSelectedIds((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id],
    );
  };

  const toggleSelectAll = () => {
    if (busy || !scanReport) return;
    if (allSelected) {
      setSelectedIds([]);
    } else {
      setSelectedIds(scanReport.categories.map((cat) => cat.id));
    }
  };

  const toggleSamplePreview = (id: string) => {
    setExpandedSampleIds((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  const formatCleanOutcome = useCallback(
    (res: UnusedCacheCleanResult): CleanNoticeState => {
      const freedText = formatStorageBytes(res.freedBytes);
      if (res.skippedFiles === 0 && res.errors.length === 0) {
        return {
          tone: "success",
          summary: tr(
            "已清理 {files} 个文件，释放 {size} 空间。",
            "Cleaned {files} files and freed {size}.",
            { files: res.deletedFiles, size: freedText },
          ),
          errors: [],
        };
      }
      return {
        tone: "warning",
        summary: tr(
          "已清理 {files} 个文件（释放 {size}），跳过 {skipped} 个文件。",
          "Cleaned {files} files ({size} freed), skipped {skipped} files.",
          {
            files: res.deletedFiles,
            size: freedText,
            skipped: res.skippedFiles,
          },
        ),
        errors: res.errors,
      };
    },
    [tr],
  );

  const handleCleanCache = async () => {
    if (scanningRef.current || cleaningRef.current || resettingRef.current) return;
    if (!scanReport || selectedIds.length === 0 || selectedFiles === 0) return;
    if (!isTauriRuntime()) {
      toast.warning(
        tr("请在桌面端运行以清理本地缓存", "Desktop app required to clean local cache"),
      );
      return;
    }

    cleaningRef.current = true;
    setCleaning(true);
    setScanError(null);

    try {
      const cleanResult = await storageCleanUnusedCache(selectedIds);
      if (!mountedRef.current) return;

      const outcome = formatCleanOutcome(cleanResult);
      setCleanNotice(outcome);

      if (outcome.tone === "success") {
        toast.success(outcome.summary);
      } else {
        const firstReason = cleanResult.errors[0] ? ` ${cleanResult.errors[0]}` : "";
        toast.warning(`${outcome.summary}${firstReason}`);
      }

      // Automatically refresh both unused cache scan and overall storage usage
      const [nextScan, nextUsage] = await Promise.allSettled([
        storageScanUnusedCache(),
        storageGetUsage(),
      ]);
      if (mountedRef.current) {
        if (nextScan.status === "fulfilled") {
          applyScanReport(nextScan.value);
        } else {
          setScanError(getErrorMessage(nextScan.reason));
        }
        if (nextUsage.status === "fulfilled") {
          setUsageReport(nextUsage.value);
          setUsageError(null);
        }
      }
    } catch (err) {
      if (!mountedRef.current) return;
      const msg = getErrorMessage(err);
      setScanError(msg);
      toast.error(msg, tr("清理缓存失败", "Cache cleanup failed"));
    } finally {
      cleaningRef.current = false;
      if (mountedRef.current) {
        setCleaning(false);
      }
    }
  };

  const openResetModal = () => {
    if (busy || scanningRef.current || cleaningRef.current || resettingRef.current) return;
    resetCountdownRef.current = RESET_COUNTDOWN_SECONDS;
    setResetCountdown(RESET_COUNTDOWN_SECONDS);
    setResetError(null);
    setResetModalOpen(true);
  };

  const closeResetModal = () => {
    if (resetting || reloading || resettingRef.current) return;
    setResetModalOpen(false);
    resetCountdownRef.current = RESET_COUNTDOWN_SECONDS;
    setResetCountdown(RESET_COUNTDOWN_SECONDS);
    setResetError(null);
  };

  const handleConfirmReset = async () => {
    if (
      resetCountdown > 0 ||
      resetCountdownRef.current > 0 ||
      resetting ||
      reloading ||
      resettingRef.current ||
      scanningRef.current ||
      cleaningRef.current
    ) {
      return;
    }
    if (!isTauriRuntime()) {
      toast.warning(
        tr("请在桌面端运行以清理本地数据", "Desktop app required to clear local data"),
      );
      return;
    }

    resettingRef.current = true;
    setResetting(true);
    setResetError(null);

    try {
      const res = await storageResetAllLocalData();
      clearOrionFrontendStorage();

      // Refresh storage usage immediately so UI reflects cleared state even before reload
      try {
        const freshUsage = await storageGetUsage();
        if (mountedRef.current) {
          setUsageReport(freshUsage);
          setScanReport(null);
        }
      } catch {
        // Non-fatal: app is about to reload
      }

      const freedText = formatStorageBytes(res.freedBytes);
      const warningSummary = res.warnings.filter(Boolean).join(isEn ? "; " : "；");
      const hasWarnings = warningSummary.length > 0;
      let reloadDelayMs = 650;

      if (!res.reinitialized) {
        reloadDelayMs = 2200;
        const detail =
          warningSummary || tr("数据库初始化未完成", "Database reinitialization incomplete");
        toast.showToast({
          type: "error",
          duration: 4500,
          message: tr(
            "已清理 {files} 个文件（释放 {size}），但重置异常，即将重载：{detail}",
            "Removed {files} files ({size} freed), but reset reported an issue. Reloading: {detail}",
            { files: res.deletedFiles, size: freedText, detail },
          ),
        });
      } else if (hasWarnings) {
        reloadDelayMs = 2000;
        toast.showToast({
          type: "warning",
          duration: 4000,
          message: tr(
            "已清理 {files} 个文件（释放 {size}），即将重载。注意：{warnings}",
            "Removed {files} files ({size} freed). Reloading... Note: {warnings}",
            { files: res.deletedFiles, size: freedText, warnings: warningSummary },
          ),
        });
      } else {
        toast.success(
          tr(
            "已清理所有本地数据（{files} 个文件，释放 {size}），正在重载...",
            "All local data cleared ({files} files, {size} freed). Reloading...",
            { files: res.deletedFiles, size: freedText },
          ),
        );
      }

      if (mountedRef.current) {
        setReloading(true);
        setResetModalOpen(false);
      }

      window.setTimeout(() => {
        window.location.reload();
      }, reloadDelayMs);
    } catch (err) {
      resettingRef.current = false;
      if (!mountedRef.current) return;
      const msg = getErrorMessage(err);
      setResetError(msg);
      toast.error(msg, tr("清理本地数据失败", "Failed to clear local data"));
      setResetting(false);
    }
  };

  const hasCleanableItems = Boolean(
    scanReport && scanReport.categories.length > 0 && scanReport.totalFiles > 0,
  );

  const canClean =
    hasCleanableItems &&
    selectedIds.length > 0 &&
    selectedFiles > 0 &&
    !busy;

  const confirmDisabled = resetCountdown > 0 || resetting || reloading;

  return (
    <div className={cn("space-y-4", className)}>
      {/* 1. Software Storage Usage Overview Card */}
      <SettingsCard
        icon={<PieChart className="h-4 w-4" />}
        iconTone="accent"
        title={tr("软件存储占用", "Storage Usage")}
        description={tr(
          "统计 Orion Studio 本地数据、媒体附件与缓存的磁盘占用及各部分占比",
          "Disk footprint and proportional breakdown of Orion Studio local data and caches",
        )}
        badge={
          usageReport ? (
            <Badge variant="accent" size="xs" className="tabular-nums">
              {formatStorageBytes(usageReport.totalBytes)}
            </Badge>
          ) : undefined
        }
        actions={
          <SettingsButton
            variant="secondary"
            size="sm"
            loading={usageLoading}
            disabled={busy || usageLoading}
            onClick={() => void loadStorageUsage(false)}
            icon={<RefreshCw className="h-3.5 w-3.5" />}
          >
            {tr("刷新", "Refresh")}
          </SettingsButton>
        }
      >
        {usageError && (
          <SettingsNotice
            tone="danger"
            icon={<AlertCircle className="h-3.5 w-3.5" />}
            onDismiss={() => setUsageError(null)}
            dismissLabel={tr("关闭", "Dismiss")}
          >
            {usageError}
          </SettingsNotice>
        )}

        {!usageReport ? (
          <div
            className="rounded-xl border border-dashed px-4 py-5 text-center"
            style={{
              backgroundColor: "var(--bg-elevated)",
              borderColor: "var(--border-strong)",
            }}
          >
            <div className="text-[12.5px] font-medium" style={{ color: "var(--text-primary)" }}>
              {usageLoading
                ? tr("正在统计软件存储占用...", "Calculating storage usage...")
                : isTauriRuntime()
                  ? tr("点击右上角「刷新」查看本地存储占比", "Click Refresh to inspect local storage breakdown")
                  : tr("请在桌面端查看软件本地存储占用", "Open the desktop app to inspect local storage usage")}
            </div>
          </div>
        ) : (
          <div className="space-y-3.5">
            {/* Total Footprint Header */}
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <div className="flex flex-wrap items-baseline gap-2.5">
                <span
                  className="text-[22px] font-semibold tracking-tight tabular-nums"
                  style={{ color: "var(--text-primary)" }}
                >
                  {formatStorageBytes(usageReport.totalBytes)}
                </span>
                <span className="text-[12px] tabular-nums" style={{ color: "var(--text-muted)" }}>
                  {tr("共 {files} 个文件", "{files} files total", {
                    files: usageReport.totalFiles,
                  })}
                </span>
              </div>

              <div className="flex flex-wrap items-center gap-2 text-[11.5px]">
                {usageReport.reclaimableBytes > 0 && (
                  <Badge variant="amber" size="xs" className="tabular-nums">
                    {tr("可清理约 {size}", "~{size} reclaimable", {
                      size: formatStorageBytes(usageReport.reclaimableBytes),
                    })}
                  </Badge>
                )}
                <span className="tabular-nums" style={{ color: "var(--text-muted)" }}>
                  {fmtDateTime(usageReport.scannedAt)}
                </span>
              </div>
            </div>

            {/* Stacked Multi-Segment Proportion Bar */}
            <div
              className="flex h-3 w-full overflow-hidden rounded-full border p-[1px]"
              style={{
                backgroundColor: "var(--bg-elevated)",
                borderColor: "var(--border-subtle)",
              }}
              role="img"
              aria-label={tr(
                "软件总存储占用 {size}，共 {count} 个非空分类",
                "Total storage usage {size} across {count} non-empty categories",
                {
                  size: formatStorageBytes(usageReport.totalBytes),
                  count: barSegments.length,
                },
              )}
            >
              {usageReport.totalBytes > 0 && barSegments.length > 0 ? (
                <div className="flex h-full w-full gap-[1.5px] overflow-hidden rounded-full">
                  {barSegments.map((cat) => {
                    const ratio = (cat.bytes / usageReport.totalBytes) * 100;
                    const color = getCategoryColor(cat.key);
                    const label = isEn ? cat.labelEn : cat.labelZh;
                    const dimmed = hoveredUsageKey !== null && hoveredUsageKey !== cat.key;
                    return (
                      <div
                        key={cat.key}
                        onMouseEnter={() => setHoveredUsageKey(cat.key)}
                        onMouseLeave={() => setHoveredUsageKey(null)}
                        title={`${label}: ${formatStorageBytes(cat.bytes)} (${formatUsagePercent(cat.bytes, cat.percentage)})`}
                        className="h-full cursor-default transition-all duration-200 first:rounded-l-full last:rounded-r-full"
                        style={{
                          width: `${ratio}%`,
                          minWidth: "4px",
                          backgroundColor: color,
                          opacity: dimmed ? 0.35 : 1,
                        }}
                      />
                    );
                  })}
                </div>
              ) : (
                <div
                  className="h-full w-full rounded-full"
                  style={{ backgroundColor: "var(--bg-hover)" }}
                />
              )}
            </div>

            {/* Category Breakdown List */}
            {activeUsageCategories.length === 0 ? (
              <div
                className="rounded-xl border px-3.5 py-4 text-center text-[12px]"
                style={{
                  backgroundColor: "var(--bg-elevated)",
                  borderColor: "var(--border-subtle)",
                  color: "var(--text-muted)",
                }}
              >
                {tr("当前没有检测到本地存储文件（0 B）", "No local files detected (0 B)")}
              </div>
            ) : (
              <div
                className="divide-y overflow-hidden rounded-xl border"
                style={{
                  backgroundColor: "var(--bg-elevated)",
                  borderColor: "var(--border-subtle)",
                }}
              >
                {activeUsageCategories.map((cat) => {
                  const color = getCategoryColor(cat.key);
                  const label = isEn ? cat.labelEn : cat.labelZh;
                  const pctText = formatUsagePercent(cat.bytes, cat.percentage);
                  const isHovered = hoveredUsageKey === cat.key;
                  return (
                    <div
                      key={cat.key}
                      onMouseEnter={() => setHoveredUsageKey(cat.key)}
                      onMouseLeave={() => setHoveredUsageKey(null)}
                      className="flex items-center justify-between gap-3 px-3.5 py-2.5 text-[12.5px] transition-colors"
                      style={{
                        borderColor: "var(--border-subtle)",
                        backgroundColor: isHovered ? "var(--bg-hover)" : "transparent",
                      }}
                    >
                      <div className="flex min-w-0 items-center gap-2.5">
                        <span
                          className="h-2.5 w-2.5 shrink-0 rounded-full"
                          style={{ backgroundColor: color }}
                        />
                        <span
                          className="truncate font-medium"
                          style={{ color: "var(--text-primary)" }}
                        >
                          {label}
                        </span>
                        {cat.reclaimableBytes > 0 && (
                          <span
                            className="hidden shrink-0 rounded px-1.5 py-0.5 text-[10.5px] tabular-nums sm:inline-block"
                            style={{
                              backgroundColor: "var(--amber-soft)",
                              color: "var(--amber)",
                            }}
                          >
                            {tr("可清理 {size}", "{size} cache", {
                              size: formatStorageBytes(cat.reclaimableBytes),
                            })}
                          </span>
                        )}
                      </div>

                      <div className="flex shrink-0 items-center gap-3 tabular-nums">
                        <span
                          className="hidden text-[11.5px] sm:inline"
                          style={{ color: "var(--text-muted)" }}
                        >
                          {tr("{count} 个文件", "{count} files", { count: cat.fileCount })}
                        </span>
                        <span
                          className="min-w-[64px] text-right font-semibold"
                          style={{ color: "var(--text-primary)" }}
                        >
                          {formatStorageBytes(cat.bytes)}
                        </span>
                        <span
                          className="min-w-[44px] text-right text-[11.5px] font-medium"
                          style={{ color: "var(--text-secondary)" }}
                        >
                          {pctText}
                        </span>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            {/* Empty (0 B) Categories Compact Disclosure */}
            {emptyUsageCategories.length > 0 && activeUsageCategories.length > 0 && (
              <div>
                <button
                  type="button"
                  onClick={() => setShowEmptyUsageCats((prev) => !prev)}
                  className="inline-flex cursor-pointer items-center gap-1 text-[11.5px] transition-opacity hover:opacity-80"
                  style={{ color: "var(--text-muted)" }}
                >
                  {showEmptyUsageCats ? (
                    <ChevronUp className="h-3.5 w-3.5" />
                  ) : (
                    <ChevronDown className="h-3.5 w-3.5" />
                  )}
                  <span>
                    {tr(
                      "其余 {count} 个部分暂无占用（0 B）",
                      "{count} empty categories (0 B)",
                      { count: emptyUsageCategories.length },
                    )}
                  </span>
                </button>
                <MotionCollapse open={showEmptyUsageCats}>
                  <div className="mt-2 flex flex-wrap gap-1.5">
                    {emptyUsageCategories.map((cat) => (
                      <span
                        key={cat.key}
                        className="inline-flex items-center gap-1.5 rounded-lg border px-2 py-1 text-[11px] tabular-nums"
                        style={{
                          backgroundColor: "var(--bg-canvas)",
                          borderColor: "var(--border-subtle)",
                          color: "var(--text-muted)",
                        }}
                      >
                        <span
                          className="h-2 w-2 rounded-full opacity-50"
                          style={{ backgroundColor: getCategoryColor(cat.key) }}
                        />
                        <span>{isEn ? cat.labelEn : cat.labelZh}</span>
                        <span>0 B · 0.0%</span>
                      </span>
                    ))}
                  </div>
                </MotionCollapse>
              </div>
            )}
          </div>
        )}
      </SettingsCard>

      {/* 2. Unused Cache Scan & Cleanup Card */}
      <SettingsCard
        icon={<HardDrive className="h-4 w-4" />}
        iconTone="amber"
        title={tr("无用缓存扫描与清理", "Unused Cache Scan & Cleanup")}
        description={tr(
          "扫描残留更新安装包、临时文件、过期缓存与未被引用的孤立附件",
          "Scan leftover installers, temp files, stale caches, and unreferenced attachments",
        )}
        badge={
          scanReport ? (
            <Badge
              variant={scanReport.totalFiles > 0 ? "amber" : "emerald"}
              size="xs"
              className="tabular-nums"
            >
              {scanReport.totalFiles > 0
                ? `${formatStorageBytes(scanReport.totalBytes)} · ${scanReport.totalFiles}`
                : tr("已整洁", "Clean")}
            </Badge>
          ) : undefined
        }
        actions={
          <SettingsButton
            variant="secondary"
            size="sm"
            loading={scanning}
            disabled={busy && !scanning}
            onClick={() => void handleScanCache()}
            icon={<Search className="h-3.5 w-3.5" />}
          >
            {tr("扫描无用缓存", "Scan Unused Cache")}
          </SettingsButton>
        }
        footer={
          hasCleanableItems ? (
            <div className="flex w-full flex-wrap items-center justify-between gap-2">
              <span className="text-[11.5px]" style={{ color: "var(--text-muted)" }}>
                {selectedIds.length > 0
                  ? tr(
                      "将清理 {files} 个文件，释放约 {size}",
                      "{files} files selected (~{size} to free)",
                      {
                        files: selectedFiles,
                        size: formatStorageBytes(selectedBytes),
                      },
                    )
                  : tr("请至少选择一个分类后再清理", "Select at least one category to clean")}
              </span>
              <SettingsButton
                variant="primary"
                size="md"
                loading={cleaning}
                disabled={!canClean}
                onClick={() => void handleCleanCache()}
                icon={<Trash2 className="h-3.5 w-3.5" />}
              >
                {tr("清理选中缓存", "Clean Selected Cache")}
              </SettingsButton>
            </div>
          ) : undefined
        }
      >
        {scanError && (
          <SettingsNotice
            tone="danger"
            icon={<AlertCircle className="h-3.5 w-3.5" />}
            onDismiss={() => setScanError(null)}
            dismissLabel={tr("关闭", "Dismiss")}
          >
            {scanError}
          </SettingsNotice>
        )}

        {cleanNotice && (
          <SettingsNotice
            tone={cleanNotice.tone}
            icon={
              cleanNotice.tone === "success" ? (
                <CheckCircle2 className="h-3.5 w-3.5" style={{ color: "var(--emerald)" }} />
              ) : (
                <AlertTriangle className="h-3.5 w-3.5" />
              )
            }
            onDismiss={() => setCleanNotice(null)}
            dismissLabel={tr("关闭", "Dismiss")}
          >
            <div className="space-y-1">
              <div>{cleanNotice.summary}</div>
              {cleanNotice.errors.length > 0 && (
                <ul className="list-disc space-y-0.5 pl-4 text-[11.5px] opacity-90">
                  {cleanNotice.errors.map((errMsg, idx) => (
                    <li key={`${idx}-${errMsg}`}>{errMsg}</li>
                  ))}
                </ul>
              )}
            </div>
          </SettingsNotice>
        )}

        {!scanReport ? (
          <div
            className="rounded-xl border border-dashed px-4 py-5 text-center"
            style={{
              backgroundColor: "var(--bg-elevated)",
              borderColor: "var(--border-strong)",
            }}
          >
            <div
              className="mx-auto mb-2 flex h-9 w-9 items-center justify-center rounded-xl border"
              style={{
                backgroundColor: "var(--bg-canvas)",
                borderColor: "var(--border-subtle)",
                color: "var(--text-muted)",
              }}
            >
              <HardDrive className="h-4 w-4" />
            </div>
            <div className="text-[13px] font-medium" style={{ color: "var(--text-primary)" }}>
              {tr("尚未扫描本地无用缓存", "Unused cache has not been scanned yet")}
            </div>
            <p className="mt-1 text-[11.5px]" style={{ color: "var(--text-muted)" }}>
              {tr(
                "仅扫描冗余缓存与孤立附件，不影响活跃数据库和已引用文件。",
                "Scans redundant caches and orphan attachments without touching active records.",
              )}
            </p>
          </div>
        ) : (
          <div className="space-y-3.5">
            {/* Summary Stat Tiles */}
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
              <SettingsStatTile
                label={tr("可释放空间", "Reclaimable Space")}
                value={formatStorageBytes(scanReport.totalBytes)}
                sublabel={
                  hasCleanableItems
                    ? tr("已选中 {size}", "Selected {size}", {
                        size: formatStorageBytes(selectedBytes),
                      })
                    : tr("无需释放", "Nothing to free")
                }
              />
              <SettingsStatTile
                label={tr("无用文件总数", "Unused Files")}
                value={<AnimatedNumber value={scanReport.totalFiles} />}
                sublabel={
                  hasCleanableItems
                    ? tr("已选 {files} 个文件", "{files} selected", { files: selectedFiles })
                    : tr("0 个可清理项", "0 cleanable items")
                }
              />
              <SettingsStatTile
                label={tr("上次扫描时间", "Last Scanned")}
                value={
                  <span className="text-[12.5px]">
                    {fmtDateTime(scanReport.scannedAt)}
                  </span>
                }
                sublabel={tr("{count} 个命中分类", "{count} categories found", {
                  count: scanReport.categories.length,
                })}
              />
            </div>

            {/* Empty State or Category List */}
            {!hasCleanableItems ? (
              <div
                className="flex flex-col items-center justify-center rounded-xl border px-4 py-6 text-center"
                style={{
                  backgroundColor: "var(--bg-elevated)",
                  borderColor: "var(--border-subtle)",
                }}
              >
                <div
                  className="mb-2.5 flex h-10 w-10 items-center justify-center rounded-xl border"
                  style={{
                    backgroundColor: "var(--emerald-soft)",
                    borderColor: "var(--emerald-border)",
                    color: "var(--emerald)",
                  }}
                >
                  <CheckCircle2 className="h-5 w-5" />
                </div>
                <div
                  className="text-[13.5px] font-semibold"
                  style={{ color: "var(--text-primary)" }}
                >
                  {tr("当前没有可清理的无用缓存", "No unused cache to clean")}
                </div>
                <p
                  className="mt-1 max-w-md text-[12px]"
                  style={{ color: "var(--text-muted)" }}
                >
                  {tr(
                    "未发现残留安装包、临时文件或孤立附件。",
                    "No leftover installers, temp files, or orphan attachments found.",
                  )}
                </p>
              </div>
            ) : (
              <div className="space-y-2.5">
                {/* Select All / Deselect All Bar */}
                <div
                  className="flex flex-wrap items-center justify-between gap-2 rounded-xl border px-3.5 py-2"
                  style={{
                    backgroundColor: "var(--bg-elevated)",
                    borderColor: "var(--border-subtle)",
                  }}
                >
                  <label className="inline-flex cursor-pointer items-center gap-2 text-[12.5px] font-medium">
                    <input
                      type="checkbox"
                      checked={allSelected}
                      disabled={busy}
                      onChange={toggleSelectAll}
                      className="h-4 w-4 cursor-pointer rounded accent-[var(--accent)]"
                    />
                    <span style={{ color: "var(--text-primary)" }}>
                      {allSelected
                        ? tr("取消全选", "Deselect All")
                        : tr("全选所有分类", "Select All Categories")}
                    </span>
                  </label>
                  <span
                    className="text-[11.5px] tabular-nums"
                    style={{ color: "var(--text-muted)" }}
                  >
                    {tr(
                      "已选 {count}/{total} 项 · {files} 个文件 · {size}",
                      "{count}/{total} selected · {files} files · {size}",
                      {
                        count: selectedIds.length,
                        total: scanReport.categories.length,
                        files: selectedFiles,
                        size: formatStorageBytes(selectedBytes),
                      },
                    )}
                  </span>
                </div>

                {/* Category Items */}
                <div className="space-y-2">
                  {scanReport.categories.map((cat: CacheCategoryItem) => {
                    const checked = selectedSet.has(cat.id);
                    const samplesExpanded = Boolean(expandedSampleIds[cat.id]);
                    const label = isEn ? cat.labelEn : cat.labelZh;
                    const description = isEn ? cat.descriptionEn : cat.descriptionZh;

                    return (
                      <div
                        key={cat.id}
                        className="rounded-xl border transition-colors"
                        style={{
                          backgroundColor: checked ? "var(--bg-elevated)" : "var(--bg-canvas)",
                          borderColor: checked ? "var(--accent-border)" : "var(--border-subtle)",
                        }}
                      >
                        <div className="flex items-start gap-3 px-3.5 py-3">
                          <input
                            id={`cache-cat-${cat.id}`}
                            type="checkbox"
                            checked={checked}
                            disabled={busy}
                            onChange={() => toggleCategory(cat.id)}
                            className="mt-0.5 h-4 w-4 shrink-0 cursor-pointer rounded accent-[var(--accent)]"
                          />
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <label
                                htmlFor={`cache-cat-${cat.id}`}
                                className="flex min-w-0 cursor-pointer flex-wrap items-center gap-2"
                              >
                                <span
                                  className="text-[13px] font-medium"
                                  style={{ color: "var(--text-primary)" }}
                                >
                                  {label}
                                </span>
                                {!cat.defaultSelected && (
                                  <Badge variant="muted" size="xs">
                                    {tr("默认保留", "Optional")}
                                  </Badge>
                                )}
                              </label>
                              <div className="flex shrink-0 items-center gap-2 text-[12px] tabular-nums">
                                <span style={{ color: "var(--text-muted)" }}>
                                  {tr("{count} 个文件", "{count} files", { count: cat.fileCount })}
                                </span>
                                <span
                                  className="font-semibold"
                                  style={{ color: "var(--text-primary)" }}
                                >
                                  {formatStorageBytes(cat.bytes)}
                                </span>
                              </div>
                            </div>
                            <p
                              className="mt-0.5 text-[11.5px] leading-snug"
                              style={{ color: "var(--text-muted)" }}
                            >
                              {description}
                            </p>

                            {cat.sampleFiles.length > 0 && (
                              <div className="mt-1.5">
                                <button
                                  type="button"
                                  onClick={() => toggleSamplePreview(cat.id)}
                                  className="inline-flex cursor-pointer items-center gap-1 text-[11px] font-medium transition-opacity hover:opacity-80"
                                  style={{ color: "var(--accent)" }}
                                >
                                  {samplesExpanded ? (
                                    <ChevronUp className="h-3 w-3" />
                                  ) : (
                                    <ChevronDown className="h-3 w-3" />
                                  )}
                                  <span>
                                    {samplesExpanded
                                      ? tr("收起示例路径", "Hide samples")
                                      : tr("查看示例路径 ({count})", "View sample files ({count})", {
                                          count: cat.sampleFiles.length,
                                        })}
                                  </span>
                                </button>
                                <MotionCollapse open={samplesExpanded}>
                                  <ul
                                    className="mt-1.5 space-y-0.5 rounded-lg border px-2.5 py-2 font-mono text-[11px]"
                                    style={{
                                      backgroundColor: "var(--bg-canvas)",
                                      borderColor: "var(--border-subtle)",
                                      color: "var(--text-secondary)",
                                    }}
                                  >
                                    {cat.sampleFiles.map((filePath) => (
                                      <li key={filePath} className="truncate" title={filePath}>
                                        {filePath}
                                      </li>
                                    ))}
                                  </ul>
                                </MotionCollapse>
                              </div>
                            )}
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {/* Local Storage Paths Hint */}
            {(scanReport.dataDir || scanReport.cacheDir) && (
              <div
                className="space-y-0.5 rounded-lg border px-3 py-2 text-[11px]"
                style={{
                  backgroundColor: "var(--bg-elevated)",
                  borderColor: "var(--border-subtle)",
                  color: "var(--text-muted)",
                }}
              >
                {scanReport.dataDir && (
                  <div className="truncate font-mono" title={scanReport.dataDir}>
                    {tr("数据目录：", "Data Dir: ")}
                    {scanReport.dataDir}
                  </div>
                )}
                {scanReport.cacheDir && (
                  <div className="truncate font-mono" title={scanReport.cacheDir}>
                    {tr("缓存目录：", "Cache Dir: ")}
                    {scanReport.cacheDir}
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </SettingsCard>

      {/* 3. Danger Zone: Clear All Local Data Card (Simplified) */}
      <SettingsCard
        icon={<ShieldAlert className="h-4 w-4" style={{ color: "var(--danger)" }} />}
        iconTone="neutral"
        title={tr("清理所有数据", "Clear All Local Data")}
        description={tr(
          "清空本地数据库、附件、缓存与设置，恢复至初始状态。",
          "Wipe local database, attachments, caches, and settings back to a fresh state.",
        )}
        badge={
          <Badge variant="danger" size="xs">
            {tr("不可撤销", "Irreversible")}
          </Badge>
        }
        className="border-[var(--danger-border)]!"
        footer={
          <SettingsButton
            variant="danger"
            size="md"
            disabled={busy}
            onClick={openResetModal}
            icon={<Trash2 className="h-3.5 w-3.5" />}
          >
            {tr("清理所有数据", "Clear All Data")}
          </SettingsButton>
        }
      >
        <div
          className="flex items-center gap-2 rounded-lg border px-3 py-2 text-[12px]"
          style={{
            backgroundColor: "var(--emerald-soft)",
            borderColor: "var(--emerald-border)",
            color: "var(--text-primary)",
          }}
        >
          <ShieldCheck className="h-4 w-4 shrink-0" style={{ color: "var(--emerald)" }} />
          <span>
            {tr(
              "不会删除外部 Zotero 文库、WebDAV 云端及外部同步文件夹。",
              "External Zotero libraries, WebDAV cloud, and external sync folders stay untouched.",
            )}
          </span>
        </div>
      </SettingsCard>

      {/* Secondary Confirmation Modal with Mandatory 5-Second Countdown */}
      <Modal
        open={resetModalOpen}
        onClose={closeResetModal}
        closeOnBackdrop={!resetting && !reloading}
        size="sm"
        title={
          <span className="inline-flex items-center gap-2">
            <AlertTriangle className="h-4 w-4" style={{ color: "var(--danger)" }} />
            {tr("确认清理所有数据", "Confirm Clear All Data")}
          </span>
        }
        footer={
          <>
            <SettingsButton
              variant="secondary"
              size="md"
              disabled={resetting || reloading}
              onClick={closeResetModal}
            >
              {tr("取消", "Cancel")}
            </SettingsButton>
            <SettingsButton
              variant="danger"
              size="md"
              loading={resetting || reloading}
              disabled={confirmDisabled}
              onClick={() => void handleConfirmReset()}
              icon={
                resetCountdown > 0 ? (
                  <Clock className="h-3.5 w-3.5" />
                ) : (
                  <Trash2 className="h-3.5 w-3.5" />
                )
              }
              className="tabular-nums"
            >
              {reloading
                ? tr("正在重载...", "Reloading...")
                : resetting
                  ? tr("正在清理...", "Clearing...")
                  : resetCountdown > 0
                    ? tr("确定删除 ({seconds}s)", "Confirm Delete ({seconds}s)", {
                        seconds: resetCountdown,
                      })
                    : tr("确定删除", "Confirm Delete")}
            </SettingsButton>
          </>
        }
      >
        <div className="space-y-3">
          <SettingsNotice tone="danger" icon={<ShieldAlert className="h-3.5 w-3.5" />}>
            {tr(
              "此操作将永久清空全部本地数据、附件与设置并重载应用，无法恢复。",
              "This permanently wipes all local data, attachments, and settings, then reloads the app. It cannot be undone.",
            )}
          </SettingsNotice>

          <div
            className="flex items-center gap-2 text-[12px]"
            style={{ color: "var(--text-secondary)" }}
          >
            <ShieldCheck className="h-3.5 w-3.5 shrink-0" style={{ color: "var(--emerald)" }} />
            <span>
              {tr(
                "外部 Zotero 与云端同步数据不会被删除。",
                "External Zotero and synced cloud data will not be deleted.",
              )}
            </span>
          </div>

          {resetCountdown > 0 && !resetting && !reloading && (
            <div className="space-y-1.5 pt-1">
              <div
                className="flex items-center justify-between text-[11.5px] tabular-nums"
                style={{ color: "var(--text-muted)" }}
              >
                <span>
                  {tr(
                    "为防止误操作，请等待倒计时结束",
                    "Please wait for the safety countdown",
                  )}
                </span>
                <span className="font-semibold" style={{ color: "var(--danger)" }}>
                  {resetCountdown}s
                </span>
              </div>
              <div
                className="h-1.5 w-full overflow-hidden rounded-full"
                style={{ backgroundColor: "var(--bg-elevated)" }}
              >
                <div
                  className="h-full rounded-full transition-all duration-300 ease-out"
                  style={{
                    width: `${(resetCountdown / RESET_COUNTDOWN_SECONDS) * 100}%`,
                    backgroundColor: "var(--danger)",
                  }}
                />
              </div>
            </div>
          )}

          {resetError && (
            <SettingsNotice tone="danger" icon={<AlertCircle className="h-3.5 w-3.5" />}>
              {resetError}
            </SettingsNotice>
          )}
        </div>
      </Modal>
    </div>
  );
}
