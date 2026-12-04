import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  HardDrive,
  Search,
  ShieldAlert,
  ShieldCheck,
  Trash2,
} from "lucide-react";
import type {
  CacheCategoryItem,
  UnusedCacheCleanResult,
  UnusedCacheScanReport,
} from "../../types/orion";
import {
  isTauriRuntime,
  storageCleanUnusedCache,
  storageResetAllLocalData,
  storageScanUnusedCache,
} from "../../lib/tauri";
import { Badge, Modal, cn, getErrorMessage } from "../SharedUi";
import { AnimatedNumber, MotionCollapse } from "../Motion";
import { useI18n } from "../I18nContext";
import { useToast } from "../ToastContext";
import {
  SETTINGS_INPUT_MONO_CLASS,
  SettingsButton,
  SettingsCard,
  SettingsField,
  SettingsNotice,
  type SettingsNoticeTone,
  SettingsStatTile,
} from "./SettingsPrimitives";

export interface DataMaintenancePanelProps {
  className?: string;
}

const CONFIRM_DELETE_TOKEN = "DELETE";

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
  const scanningRef = useRef(false);
  const cleaningRef = useRef(false);
  const resettingRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Cache scan & clean state
  const [scanning, setScanning] = useState(false);
  const [cleaning, setCleaning] = useState(false);
  const [scanReport, setScanReport] = useState<UnusedCacheScanReport | null>(null);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [expandedSampleIds, setExpandedSampleIds] = useState<Record<string, boolean>>({});
  const [scanError, setScanError] = useState<string | null>(null);
  const [cleanNotice, setCleanNotice] = useState<CleanNoticeState | null>(null);

  // Full local data reset state
  const [resetModalOpen, setResetModalOpen] = useState(false);
  const [confirmInput, setConfirmInput] = useState("");
  const [resetting, setResetting] = useState(false);
  const [reloading, setReloading] = useState(false);
  const [resetError, setResetError] = useState<string | null>(null);

  const busy = scanning || cleaning || resetting || reloading;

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

      // Automatically refresh scan result after cleaning
      try {
        const nextReport = await storageScanUnusedCache();
        if (mountedRef.current) {
          applyScanReport(nextReport);
        }
      } catch (refreshErr) {
        if (mountedRef.current) {
          setScanError(getErrorMessage(refreshErr));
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
    setConfirmInput("");
    setResetError(null);
    setResetModalOpen(true);
  };

  const closeResetModal = () => {
    if (resetting || reloading || resettingRef.current) return;
    setResetModalOpen(false);
    setConfirmInput("");
    setResetError(null);
  };

  const handleConfirmReset = async () => {
    if (resettingRef.current || scanningRef.current || cleaningRef.current) return;
    if (confirmInput.trim() !== CONFIRM_DELETE_TOKEN) return;
    if (!isTauriRuntime()) {
      toast.warning(
        tr("请在桌面端运行以重置本地数据", "Desktop app required to reset local data"),
      );
      return;
    }

    resettingRef.current = true;
    setResetting(true);
    setResetError(null);

    try {
      const res = await storageResetAllLocalData();
      clearOrionFrontendStorage();

      const freedText = formatStorageBytes(res.freedBytes);
      const warningSummary = res.warnings.filter(Boolean).join(isEn ? "; " : "；");
      const hasWarnings = warningSummary.length > 0;
      let reloadDelayMs = 650;

      if (!res.reinitialized) {
        reloadDelayMs = 2200;
        const detail = warningSummary || tr("数据库重建初始化未完成", "Database reinitialization incomplete");
        toast.showToast({
          type: "error",
          duration: 4500,
          message: tr(
            "已清理本地文件（删除 {files} 个文件，释放 {size}），但重置初始化存在异常，即将重新加载：{detail}",
            "Local files cleared ({files} removed, {size} freed), but reinitialization reported an issue. Reloading: {detail}",
            { files: res.deletedFiles, size: freedText, detail },
          ),
        });
      } else if (hasWarnings) {
        reloadDelayMs = 2000;
        toast.showToast({
          type: "warning",
          duration: 4000,
          message: tr(
            "已清除本地数据（删除 {files} 个文件，释放 {size}），即将重新加载。注意：{warnings}",
            "Local data deleted ({files} files removed, {size} freed). Reloading... Note: {warnings}",
            { files: res.deletedFiles, size: freedText, warnings: warningSummary },
          ),
        });
      } else {
        toast.success(
          tr(
            "已清除所有本地数据（删除 {files} 个文件，释放 {size}），正在重新加载...",
            "All local data deleted ({files} files removed, {size} freed). Reloading...",
            { files: res.deletedFiles, size: freedText },
          ),
        );
      }

      if (mountedRef.current) {
        setReloading(true);
        setResetModalOpen(false);
        setConfirmInput("");
      }

      window.setTimeout(() => {
        window.location.reload();
      }, reloadDelayMs);
    } catch (err) {
      resettingRef.current = false;
      if (!mountedRef.current) return;
      const msg = getErrorMessage(err);
      setResetError(msg);
      toast.error(msg, tr("删除本地数据失败", "Failed to delete local data"));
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

  return (
    <div className={cn("space-y-4", className)}>
      {/* 1. Unused Cache Scan & Cleanup Card */}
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
                "点击右上角「扫描无用缓存」，只会检查冗余文件与孤立媒体，不会影响活跃数据库和正在引用的附件。",
                "Click \"Scan Unused Cache\" to inspect redundant files and orphan media without touching active database records.",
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
                    "本地缓存与媒体附件状态良好，未发现残留安装包、临时文件或孤立附件。",
                    "Local caches and media folders are clean. No leftover installers, temp files, or orphan attachments were found.",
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

      {/* 2. Danger Zone: Delete All Local Data Card */}
      <SettingsCard
        icon={<ShieldAlert className="h-4 w-4" style={{ color: "var(--danger)" }} />}
        iconTone="neutral"
        title={tr("危险区：删除所有本地数据", "Danger Zone: Delete All Local Data")}
        description={tr(
          "将本地数据库、附件、配置与缓存恢复为全新安装状态",
          "Wipe local database, attachments, settings, and caches back to a fresh state",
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
            {tr("删除所有本地数据", "Delete All Local Data")}
          </SettingsButton>
        }
      >
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div
            className="rounded-xl border p-3.5"
            style={{
              backgroundColor: "var(--danger-soft)",
              borderColor: "var(--danger-border)",
            }}
          >
            <div
              className="flex items-center gap-1.5 text-[12.5px] font-semibold"
              style={{ color: "var(--danger)" }}
            >
              <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
              <span>{tr("将会永久删除以下本地内容", "Will permanently delete locally")}</span>
            </div>
            <ul
              className="mt-2 list-disc space-y-1 pl-4 text-[11.5px] leading-snug"
              style={{ color: "var(--text-primary)" }}
            >
              <li>
                {tr(
                  "本地数据库中的学者、文献、灵感与时间轴记录",
                  "Local DB scholars, papers, ideas, and timeline records",
                )}
              </li>
              <li>
                {tr(
                  "实验中心 SOP、实验记录与每日实验笔记",
                  "Lab Center SOPs, experiment logs, and daily notes",
                )}
              </li>
              <li>
                {tr(
                  "经费账目、本地附件（图片/凭证/送货单/头像）",
                  "Expenses and local attachments (images, receipts, avatars)",
                )}
              </li>
              <li>
                {tr(
                  "应用设置、AI 密钥配置、本地缓存与前端存储偏好",
                  "App settings, API keys, local caches, and browser state",
                )}
              </li>
            </ul>
          </div>

          <div
            className="rounded-xl border p-3.5"
            style={{
              backgroundColor: "var(--emerald-soft)",
              borderColor: "var(--emerald-border)",
            }}
          >
            <div
              className="flex items-center gap-1.5 text-[12.5px] font-semibold"
              style={{ color: "var(--emerald)" }}
            >
              <ShieldCheck className="h-3.5 w-3.5 shrink-0" />
              <span>{tr("以下外部与云端数据不会被删除", "Will NOT be deleted")}</span>
            </div>
            <ul
              className="mt-2 list-disc space-y-1 pl-4 text-[11.5px] leading-snug"
              style={{ color: "var(--text-primary)" }}
            >
              <li>
                {tr(
                  "外部 Zotero 文库（zotero.sqlite 与 storage 目录）",
                  "External Zotero library (zotero.sqlite & storage folder)",
                )}
              </li>
              <li>
                {tr(
                  "远程 WebDAV 云端目录及其中已同步的数据包",
                  "Remote WebDAV cloud directory and synced packages",
                )}
              </li>
              <li>
                {tr(
                  "外部同步文件夹（如网盘/iCloud 目录）里的备份文件",
                  "Backup files inside external sync folders",
                )}
              </li>
            </ul>
          </div>
        </div>
      </SettingsCard>

      {/* Secondary Confirmation Modal for Full Local Reset */}
      <Modal
        open={resetModalOpen}
        onClose={closeResetModal}
        closeOnBackdrop={!resetting && !reloading}
        size="sm"
        title={
          <span className="inline-flex items-center gap-2">
            <AlertTriangle className="h-4 w-4" style={{ color: "var(--danger)" }} />
            {tr("确认删除所有本地数据", "Confirm Delete All Local Data")}
          </span>
        }
        subtitle={tr(
          "此操作无法撤销，完成后应用将自动重新加载。",
          "This action cannot be undone. The app will reload once finished.",
        )}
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
              disabled={
                confirmInput.trim() !== CONFIRM_DELETE_TOKEN || resetting || reloading
              }
              onClick={() => void handleConfirmReset()}
              icon={<Trash2 className="h-3.5 w-3.5" />}
            >
              {reloading
                ? tr("正在重载...", "Reloading...")
                : tr("确认永久删除", "Delete Everything")}
            </SettingsButton>
          </>
        }
      >
        <div className="space-y-4">
          <SettingsNotice tone="danger" icon={<ShieldAlert className="h-3.5 w-3.5" />}>
            {tr(
              "本地数据库、附件、配置与缓存将被全部清空。外部 Zotero 文库、WebDAV 云端及外部同步文件夹不会被删除。",
              "All local database records, attachments, settings, and caches will be wiped. External Zotero, WebDAV, and external sync folders remain untouched.",
            )}
          </SettingsNotice>

          <SettingsField
            label={tr(
              "请输入 {token} 以激活确认删除按钮",
              "Type {token} to enable deletion",
              { token: CONFIRM_DELETE_TOKEN },
            )}
            hint={tr(
              "区分大小写，请手动输入大写 DELETE",
              "Case-sensitive: type DELETE in uppercase",
            )}
          >
            <input
              type="text"
              value={confirmInput}
              onChange={(e) => setConfirmInput(e.target.value)}
              onKeyDown={(e) => {
                if (
                  e.key === "Enter" &&
                  !e.nativeEvent.isComposing &&
                  confirmInput.trim() === CONFIRM_DELETE_TOKEN &&
                  !resetting &&
                  !reloading &&
                  !resettingRef.current
                ) {
                  e.preventDefault();
                  void handleConfirmReset();
                }
              }}
              placeholder={CONFIRM_DELETE_TOKEN}
              autoComplete="off"
              spellCheck={false}
              autoFocus
              disabled={resetting || reloading}
              className={SETTINGS_INPUT_MONO_CLASS}
            />
          </SettingsField>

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
