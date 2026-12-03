import { useCallback, useEffect, useState } from "react";
import {
  AlertCircle,
  AlertTriangle,
  Archive,
  ArrowDownToLine,
  ArrowUpFromLine,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Database,
  ExternalLink,
  FolderOpen,
  FolderSync,
  HardDrive,
  Image as ImageIcon,
  Loader2,
  Lock,
  RefreshCw,
  ShieldCheck,
  Unlink2,
  X,
} from "lucide-react";
import {
  type FolderSyncMode,
  type FolderSyncResult,
  type FolderSyncStatus,
  type SyncBackupInfo,
  type SyncProgressEvent,
  formatSyncBytes,
  listenSyncProgress,
  syncGetStatus,
  syncListBackups,
  syncNow,
  syncOpenFolder,
  syncSetAutoSync,
  syncSetFolder,
} from "../../lib/sync";
import { isTauriRuntime, openPath, pickDirectory } from "../../lib/tauri";
import { Badge, ConfirmDialog, cn, getErrorMessage } from "../SharedUi";
import { AnimatedNumber, AnimatedProgressBar, MotionCollapse, PulseDot } from "../Motion";
import { useI18n } from "../I18nContext";
import { useToast } from "../ToastContext";

export interface FolderSyncPanelProps {
  /** Optional callback triggered after a sync completes (e.g. to refresh Settings page state). */
  onSynced?: (result: FolderSyncResult) => void;
  className?: string;
}

export function FolderSyncPanel({ onSynced, className }: FolderSyncPanelProps) {
  const { tr, fmtDateTime, isEn } = useI18n();
  const toast = useToast();

  const [status, setStatus] = useState<FolderSyncStatus | null>(null);
  const [backups, setBackups] = useState<SyncBackupInfo[]>([]);
  const [loading, setLoading] = useState(true);

  const [savingFolder, setSavingFolder] = useState(false);
  const [savingAutoSync, setSavingAutoSync] = useState(false);
  const [backupsOpen, setBackupsOpen] = useState(false);

  // Sync execution state
  const [syncingMode, setSyncingMode] = useState<FolderSyncMode | null>(null);
  const [progress, setProgress] = useState<SyncProgressEvent | null>(null);
  const [lastError, setLastError] = useState<string | null>(null);

  // Confirmation dialogs
  const [confirmMode, setConfirmMode] = useState<"push" | "pull" | "unlink" | null>(null);

  const loadAll = useCallback(async () => {
    if (!isTauriRuntime()) {
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      const [st, bk] = await Promise.all([
        syncGetStatus(),
        syncListBackups().catch(() => [] as SyncBackupInfo[]),
      ]);
      setStatus(st);
      setBackups(bk);
    } catch (err) {
      setLastError(getErrorMessage(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  // Subscribe to real-time sync progress events
  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | null = null;

    void (async () => {
      const u = await listenSyncProgress((ev) => {
        setProgress(ev);
      });
      if (disposed) {
        u();
        return;
      }
      unlisten = u;
    })();

    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  const handleChooseFolder = async () => {
    if (!isTauriRuntime()) {
      toast.warning(tr("请在桌面端运行以选择同步文件夹", "Desktop app required to pick a sync folder"));
      return;
    }
    try {
      const picked = await pickDirectory(status?.folderPath || undefined);
      if (!picked) return;
      setSavingFolder(true);
      setLastError(null);
      const updated = await syncSetFolder(picked);
      setStatus(updated);
      toast.success(
        updated.packageInfo.hasSyncPackage && updated.packageInfo.manifestValid
          ? tr(
              "已关联同步文件夹，并检测到已有同步包",
              "Sync folder linked — existing sync package detected",
            )
          : tr("已关联同步文件夹", "Sync folder configured"),
      );
    } catch (err) {
      const msg = getErrorMessage(err);
      setLastError(msg);
      toast.error(msg, tr("设置同步文件夹失败", "Failed to set sync folder"));
    } finally {
      setSavingFolder(false);
    }
  };

  const handleConfirmUnlink = async () => {
    if (!isTauriRuntime()) return;
    setSavingFolder(true);
    setLastError(null);
    try {
      const updated = await syncSetFolder("");
      setStatus(updated);
      setConfirmMode(null);
      toast.success(tr("已取消关联同步文件夹", "Sync folder unlinked"));
    } catch (err) {
      const msg = getErrorMessage(err);
      setLastError(msg);
      toast.error(msg, tr("取消关联失败", "Failed to unlink folder"));
    } finally {
      setSavingFolder(false);
    }
  };

  const handleOpenFolder = async () => {
    try {
      await syncOpenFolder();
    } catch (err) {
      toast.error(getErrorMessage(err), tr("打开同步文件夹失败", "Failed to open sync folder"));
    }
  };

  const handleToggleAutoSync = async (enabled: boolean) => {
    if (!isTauriRuntime() || !status) return;
    setSavingAutoSync(true);
    try {
      const updated = await syncSetAutoSync(enabled);
      setStatus(updated);
      toast.success(
        enabled
          ? tr("已开启启动时自动双向同步", "Auto-sync on startup enabled")
          : tr("已关闭启动时自动同步", "Auto-sync on startup disabled"),
      );
    } catch (err) {
      toast.error(getErrorMessage(err), tr("更新设置失败", "Failed to update setting"));
    } finally {
      setSavingAutoSync(false);
    }
  };

  const executeSync = async (mode: FolderSyncMode) => {
    if (!isTauriRuntime()) return;
    setConfirmMode(null);
    setSyncingMode(mode);
    setLastError(null);
    setProgress({
      stage: "folder",
      message: tr("正在检查同步文件夹...", "Checking sync folder..."),
      current: 0,
      total: 5,
    });

    try {
      const result = await syncNow(mode);
      const [freshStatus, freshBackups] = await Promise.all([
        syncGetStatus(),
        syncListBackups().catch(() => [] as SyncBackupInfo[]),
      ]);
      setStatus(freshStatus);
      setBackups(freshBackups);

      if (mode === "pull" || result.pulledRecords > 0 || result.deletedLocally > 0) {
        window.dispatchEvent(new Event("orion:settings-updated"));
        window.dispatchEvent(new Event("orion:research-lines-updated"));
        window.dispatchEvent(new Event("orion:sync-completed"));
      }
      onSynced?.(result);

      toast.success(
        isEn
          ? `Sync complete (${result.totalRecords} records, ↑${result.mediaUploaded} ↓${result.mediaDownloaded} media)`
          : result.message,
      );
    } catch (err) {
      const msg = getErrorMessage(err);
      setLastError(msg);
      toast.error(msg, tr("同步文件夹同步失败", "Folder sync failed"));
      // Refresh status so lock / integrity state is accurately shown
      void loadAll();
    } finally {
      setSyncingMode(null);
      window.setTimeout(() => {
        setProgress((prev) => (prev?.stage === "done" ? null : prev));
      }, 4500);
    }
  };

  const progressPct =
    progress && progress.total > 0
      ? Math.min(100, Math.max(8, Math.round((progress.current / progress.total) * 100)))
      : 0;

  const isBusy = Boolean(syncingMode) || savingFolder;
  const pkg = status?.packageInfo;
  const conflicts = status?.conflictFiles ?? [];
  const lastSummary = status?.lastSyncSummary ?? null;
  const canSyncFolder = Boolean(status?.configured && pkg?.exists && pkg?.accessible);
  const canPull = Boolean(canSyncFolder && pkg?.hasSyncPackage && pkg?.manifestValid);

  return (
    <section className={cn("orion-card p-5", className)}>
      {/* Header & Status Badge */}
      <div className="mb-4 flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <FolderSync className="h-4 w-4 shrink-0" style={{ color: "var(--accent)" }} />
            <h2
              className="text-[15px] font-semibold"
              style={{ color: "var(--text-primary)" }}
            >
              {tr("同步文件夹（跨设备同步）", "Sync Folder (Cross-Device Sync)")}
            </h2>
            {loading ? (
              <Badge variant="muted" size="xs">
                {tr("加载中...", "Loading...")}
              </Badge>
            ) : !status?.configured ? (
              <Badge variant="muted" size="xs">
                {tr("未配置", "Not Configured")}
              </Badge>
            ) : !pkg?.exists || !pkg?.accessible ? (
              <Badge variant="danger" size="xs" dot>
                {tr("目录不可访问", "Folder Unavailable")}
              </Badge>
            ) : pkg.integrityError ? (
              <Badge variant="amber" size="xs" dot>
                {tr("同步包未就绪", "Package Incomplete")}
              </Badge>
            ) : pkg.activeLock ? (
              <Badge variant="amber" size="xs" dot>
                {tr("同步锁定中", "Locked")}
              </Badge>
            ) : pkg.hasSyncPackage ? (
              <Badge variant="emerald" size="xs" dot>
                {tr("已检测到同步包", "Sync Package Ready")}
              </Badge>
            ) : (
              <Badge variant="accent" size="xs" dot>
                {tr("空目录待初始化", "Empty Folder")}
              </Badge>
            )}
            {syncingMode && <PulseDot color="var(--accent)" size={6} />}
          </div>
          <p className="text-[12px]" style={{ color: "var(--text-secondary)" }}>
            {tr(
              "无需账号或 API 密钥：选择一个由 OneDrive / iCloud Drive / Dropbox / 坚果云 / Syncthing 同步的本地文件夹，即可在 Windows 与 macOS 之间安全同步全部研究数据与图片附件。",
              "No accounts or API keys required: pick any local folder synced by OneDrive, iCloud Drive, Dropbox, Nutstore, or Syncthing to safely sync all research data and image attachments between Windows & macOS.",
            )}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {canSyncFolder && (
            <button
              type="button"
              disabled={isBusy}
              onClick={() => void handleOpenFolder()}
              className="orion-btn-secondary px-2.5 py-1.5 text-[12px]"
            >
              <ExternalLink className="h-3.5 w-3.5" />
              {tr("打开目录", "Open Folder")}
            </button>
          )}
          <button
            type="button"
            disabled={loading || isBusy}
            onClick={() => void loadAll()}
            title={tr("重新扫描同步文件夹状态", "Rescan sync folder status")}
            className="orion-btn-secondary px-2.5 py-1.5 text-[12px]"
          >
            <RefreshCw className={cn("h-3.5 w-3.5", loading && "animate-spin")} />
            {tr("刷新", "Refresh")}
          </button>
        </div>
      </div>

      {/* Sync Folder Picker & Package Status Box */}
      <div
        className="mb-4 space-y-3 rounded-xl border p-4"
        style={{
          backgroundColor: "var(--bg-elevated)",
          borderColor: "var(--border-subtle)",
        }}
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div
            className="flex items-center gap-1.5 text-[12.5px] font-semibold"
            style={{ color: "var(--text-primary)" }}
          >
            <FolderOpen className="h-3.5 w-3.5" style={{ color: "var(--accent)" }} />
            {tr("同步文件夹路径", "Sync Folder Location")}
          </div>
          <span
            className="inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px]"
            style={{
              backgroundColor: "var(--emerald-soft)",
              borderColor: "var(--emerald-border)",
              color: "var(--emerald)",
            }}
          >
            <ShieldCheck className="h-3 w-3 shrink-0" />
            {tr(
              "自动隔离 API Key 与本机路径 · 原子写入防损坏",
              "Isolates API keys & local paths · Atomic writes",
            )}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div
            className="min-w-[220px] flex-1 truncate rounded-lg border px-3 py-2 font-mono text-[12px]"
            style={{
              backgroundColor: "var(--bg-input)",
              borderColor: "var(--border-subtle)",
              color: status?.folderPath ? "var(--text-primary)" : "var(--text-muted)",
            }}
            title={status?.folderPath || ""}
          >
            {status?.folderPath ||
              tr(
                "尚未选择同步文件夹（推荐在网盘中新建专用目录，如 OneDrive/OrionStudioSync）",
                "No folder selected yet (create a dedicated folder such as iCloud Drive/OrionStudioSync)",
              )}
          </div>

          <button
            type="button"
            disabled={isBusy}
            onClick={() => void handleChooseFolder()}
            className="orion-btn-primary shrink-0 px-3.5 py-2 text-[12px]"
          >
            {savingFolder ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <FolderOpen className="h-3.5 w-3.5" />
            )}
            {status?.configured
              ? tr("更换文件夹", "Change Folder")
              : tr("选择同步文件夹", "Select Sync Folder")}
          </button>

          {status?.configured && (
            <button
              type="button"
              disabled={isBusy}
              onClick={() => setConfirmMode("unlink")}
              className="orion-btn-ghost shrink-0 px-2.5 py-2 text-[12px] hover:text-[var(--danger)]"
            >
              <Unlink2 className="h-3.5 w-3.5" />
              {tr("取消关联", "Unlink")}
            </button>
          )}
        </div>

        {/* Detected Package / Mount / Lock Status Banner */}
        {status?.configured && pkg && (
          <>
            {!pkg.exists || !pkg.accessible ? (
              <div
                className="flex items-start gap-2 rounded-lg border px-3 py-2 text-[11.5px]"
                style={{
                  backgroundColor: "var(--danger-soft)",
                  borderColor: "var(--danger-border)",
                  color: "var(--danger)",
                }}
              >
                <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                <div className="space-y-0.5">
                  <div className="font-medium">
                    {tr(
                      "同步文件夹当前未挂载或不可访问，已禁止写入与拉取，本机数据完全不受影响。",
                      "Sync folder is unmounted or inaccessible. Sync is blocked and your local data remains completely safe.",
                    )}
                  </div>
                  {pkg.integrityError && (
                    <div className="opacity-90">{pkg.integrityError}</div>
                  )}
                </div>
              </div>
            ) : pkg.integrityError ? (
              <div
                className="flex items-start gap-2 rounded-lg border px-3 py-2 text-[11.5px]"
                style={{
                  backgroundColor: "var(--amber-soft)",
                  borderColor: "var(--amber-border)",
                  color: "var(--amber)",
                }}
              >
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                <span>{pkg.integrityError}</span>
              </div>
            ) : pkg.activeLock ? (
              <div
                className="flex items-start gap-2 rounded-lg border px-3 py-2 text-[11.5px]"
                style={{
                  backgroundColor: "var(--amber-soft)",
                  borderColor: "var(--amber-border)",
                  color: "var(--amber)",
                }}
              >
                <Lock className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                <span>
                  {tr(
                    "检测到活跃同步锁（设备：{host}，时间：{time}）。请等待对方同步完成并等待网盘同步完 .orion-sync.lock 后再操作。",
                    "Active sync lock detected (host: {host}, acquired: {time}). Wait for the other device to finish syncing.",
                    {
                      host: pkg.activeLock.hostName || pkg.activeLock.deviceId,
                      time: pkg.activeLock.acquiredAt
                        ? fmtDateTime(pkg.activeLock.acquiredAt)
                        : "-",
                    },
                  )}
                </span>
              </div>
            ) : pkg.hasSyncPackage && pkg.manifestValid ? (
              <div
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2 text-[11.5px]"
                style={{
                  backgroundColor: "var(--emerald-soft)",
                  borderColor: "var(--emerald-border)",
                  color: "var(--text-primary)",
                }}
              >
                <div className="flex flex-wrap items-center gap-2">
                  <CheckCircle2
                    className="h-3.5 w-3.5 shrink-0"
                    style={{ color: "var(--emerald)" }}
                  />
                  <span>
                    {tr(
                      "已检测到有效同步包：{records} 条记录 · {media} 个附件",
                      "Valid sync package found: {records} records · {media} media files",
                      {
                        records: pkg.totalRecords ?? 0,
                        media: pkg.mediaCount ?? 0,
                      },
                    )}
                    {pkg.dataSizeBytes ? ` (${formatSyncBytes(pkg.dataSizeBytes)})` : ""}
                  </span>
                </div>
                <span className="text-[11px]" style={{ color: "var(--text-secondary)" }}>
                  {pkg.updatedAt
                    ? tr("更新于 {time}", "Updated {time}", {
                        time: fmtDateTime(pkg.updatedAt),
                      })
                    : ""}
                  {pkg.lastDeviceOs || pkg.lastDeviceName
                    ? ` · ${[pkg.lastDeviceOs, pkg.lastDeviceName].filter(Boolean).join(" / ")}`
                    : ""}
                </span>
              </div>
            ) : (
              <div
                className="flex items-center gap-2 rounded-lg border px-3 py-2 text-[11.5px]"
                style={{
                  backgroundColor: "var(--bg-canvas)",
                  borderColor: "var(--border-subtle)",
                  color: "var(--text-secondary)",
                }}
              >
                <FolderSync className="h-3.5 w-3.5 shrink-0" style={{ color: "var(--accent)" }} />
                <span>
                  {tr(
                    "该目录尚未包含 Orion Studio 同步包。点击下方「立即双向同步」或「推送覆盖目录」将在其中生成 manifest.json、orion-sync-data.json 与 media/。",
                    "No Orion Studio sync package in this folder yet. Click Smart Sync Now or Push to initialize manifest.json, orion-sync-data.json, and media/.",
                  )}
                </span>
              </div>
            )}
          </>
        )}

        {/* Cloud-Drive Conflict Copy / iCloud Placeholder Warning */}
        {conflicts.length > 0 && (
          <div
            className="space-y-1.5 rounded-lg border px-3 py-2.5 text-[11.5px]"
            style={{
              backgroundColor: "var(--amber-soft)",
              borderColor: "var(--amber-border)",
              color: "var(--text-primary)",
            }}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div
                className="flex items-center gap-1.5 font-semibold"
                style={{ color: "var(--amber)" }}
              >
                <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                {tr(
                  "检测到 {count} 个网盘冲突副本或未下载云占位文件",
                  "Detected {count} cloud-drive conflict copies or placeholders",
                  { count: conflicts.length },
                )}
              </div>
              {canSyncFolder && (
                <button
                  type="button"
                  onClick={() => void handleOpenFolder()}
                  className="orion-btn-secondary px-2 py-0.5 text-[11px]"
                >
                  <FolderOpen className="h-3 w-3" />
                  {tr("打开目录检查", "Inspect Folder")}
                </button>
              )}
            </div>
            <p className="text-[11px]" style={{ color: "var(--text-secondary)" }}>
              {tr(
                "Orion 仅读写标准主文件，冲突副本不会损坏本地数据库。若包含 .icloud 占位符，请先在 Finder 中选择「保持下载」；其余旧冲突副本确认无误后可手动清理。",
                "Orion only reads standard primary files, so conflict copies will not corrupt your database. For .icloud placeholders, click Keep Downloaded in Finder; old conflict copies can be safely removed after verification.",
              )}
            </p>
            <ul className="max-h-28 space-y-0.5 overflow-y-auto pl-4 font-mono text-[11px] list-disc">
              {conflicts.map((cf) => (
                <li key={cf.relativePath} className="truncate" title={cf.fullPath}>
                  <span>{cf.relativePath}</span>
                  <span className="ml-1.5 opacity-75">
                    ({cf.kind === "icloud_placeholder" ? "iCloud placeholder" : formatSyncBytes(cf.sizeBytes)})
                  </span>
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>

      {/* Sync Actions, Auto-Sync Toggle, Progress, Stats & Backups */}
      {status?.configured && (
        <div className="space-y-3.5">
          <div className="flex flex-wrap items-center justify-between gap-2.5">
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                data-ripple="true"
                disabled={isBusy || !canSyncFolder}
                onClick={() => void executeSync("smart_merge")}
                className="orion-btn-primary px-4 py-2 text-[12.5px] font-semibold"
              >
                {syncingMode === "smart_merge" ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <RefreshCw className="h-3.5 w-3.5" />
                )}
                {tr("立即双向同步 (Smart Sync)", "Smart Sync Now")}
              </button>

              <button
                type="button"
                disabled={isBusy || !canSyncFolder}
                onClick={() => setConfirmMode("push")}
                className="orion-btn-secondary px-3 py-2 text-[12px]"
              >
                {syncingMode === "push" ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <ArrowUpFromLine className="h-3.5 w-3.5" />
                )}
                {tr("推送覆盖目录 (Push)", "Push Local → Folder")}
              </button>

              <button
                type="button"
                disabled={isBusy || !canPull}
                onClick={() => setConfirmMode("pull")}
                className="orion-btn-secondary px-3 py-2 text-[12px]"
              >
                {syncingMode === "pull" ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <ArrowDownToLine className="h-3.5 w-3.5" />
                )}
                {tr("从目录恢复 (Pull)", "Pull Folder → Local")}
              </button>
            </div>

            {/* Auto-sync on startup toggle */}
            <label
              className={cn(
                "inline-flex items-center gap-2.5 rounded-lg border px-3 py-1.5 text-[12px]",
                savingAutoSync ? "cursor-not-allowed opacity-60" : "cursor-pointer",
              )}
              style={{
                backgroundColor: "var(--bg-elevated)",
                borderColor: "var(--border-subtle)",
                color: "var(--text-primary)",
              }}
            >
              <span>{tr("启动时自动同步", "Auto-sync on startup")}</span>
              <div className="relative inline-flex items-center">
                <input
                  type="checkbox"
                  disabled={savingAutoSync || isBusy}
                  checked={Boolean(status.autoSync)}
                  onChange={(e) => void handleToggleAutoSync(e.target.checked)}
                  className="sr-only"
                />
                <div
                  className="h-4.5 w-8.5 rounded-full transition-colors"
                  style={{
                    backgroundColor: status.autoSync ? "var(--accent)" : "var(--border-strong)",
                  }}
                >
                  <div
                    className={cn(
                      "mt-0.5 ml-0.5 h-3.5 w-3.5 rounded-full bg-white shadow-xs transition-transform",
                      status.autoSync && "translate-x-4",
                    )}
                  />
                </div>
              </div>
            </label>
          </div>

          {/* Live Progress Bar */}
          {progress && (
            <div
              className="space-y-1.5 rounded-xl border px-3.5 py-2.5"
              style={{
                backgroundColor: "var(--bg-elevated)",
                borderColor: "var(--accent-border)",
              }}
            >
              <div className="flex items-center justify-between gap-2 text-[11.5px]">
                <span
                  className="inline-flex items-center gap-1.5 font-medium"
                  style={{ color: "var(--text-primary)" }}
                >
                  {progress.stage === "done" ? (
                    <CheckCircle2
                      className="h-3.5 w-3.5 shrink-0"
                      style={{ color: "var(--emerald)" }}
                    />
                  ) : (
                    <Loader2
                      className="h-3.5 w-3.5 shrink-0 animate-spin"
                      style={{ color: "var(--accent)" }}
                    />
                  )}
                  <span>{progress.message}</span>
                </span>
                <span
                  className="font-mono text-[11px] tabular-nums"
                  style={{ color: "var(--text-muted)" }}
                >
                  {progressPct}%
                </span>
              </div>
              <AnimatedProgressBar
                value={progressPct}
                className="h-1.5 w-full rounded-full bg-[var(--bg-canvas)]"
                barClassName="h-full rounded-full bg-[var(--accent)]"
              />
            </div>
          )}

          {/* Local Syncable Stats & Last Sync Summary */}
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
            <div
              className="rounded-xl border px-3.5 py-2.5"
              style={{
                backgroundColor: "var(--bg-elevated)",
                borderColor: "var(--border-subtle)",
              }}
            >
              <div
                className="flex items-center gap-1.5 text-[11px]"
                style={{ color: "var(--text-muted)" }}
              >
                <Database className="h-3.5 w-3.5" />
                {tr("可同步数据记录", "Syncable Records")}
              </div>
              <div
                className="mt-1 text-[16px] font-bold tabular-nums"
                style={{ color: "var(--text-primary)" }}
              >
                <AnimatedNumber value={status.syncableStats.totalRecords} />
              </div>
              <div className="mt-0.5 text-[10.5px]" style={{ color: "var(--text-muted)" }}>
                {tr("覆盖 13 张核心业务表（不含本地密钥）", "13 core tables (excludes local secrets)")}
              </div>
            </div>

            <div
              className="rounded-xl border px-3.5 py-2.5"
              style={{
                backgroundColor: "var(--bg-elevated)",
                borderColor: "var(--border-subtle)",
              }}
            >
              <div
                className="flex items-center gap-1.5 text-[11px]"
                style={{ color: "var(--text-muted)" }}
              >
                <ImageIcon className="h-3.5 w-3.5" />
                {tr("附件与图片媒体", "Media Attachments")}
              </div>
              <div
                className="mt-1 flex items-baseline gap-1.5 text-[16px] font-bold tabular-nums"
                style={{ color: "var(--text-primary)" }}
              >
                <AnimatedNumber value={status.syncableStats.mediaFilesCount} />
                <span className="text-[11px] font-normal" style={{ color: "var(--text-muted)" }}>
                  ({formatSyncBytes(status.syncableStats.mediaTotalBytes)})
                </span>
              </div>
              <div className="mt-0.5 text-[10.5px]" style={{ color: "var(--text-muted)" }}>
                {tr("按 SHA-256 增量同步，自动适配 Win/Mac 路径", "Incremental SHA-256 · Win/Mac path-safe")}
              </div>
            </div>

            <div
              className="rounded-xl border px-3.5 py-2.5"
              style={{
                backgroundColor: "var(--bg-elevated)",
                borderColor: "var(--border-subtle)",
              }}
            >
              <div
                className="flex items-center gap-1.5 text-[11px]"
                style={{ color: "var(--text-muted)" }}
              >
                <HardDrive className="h-3.5 w-3.5" />
                {tr("最近一次同步", "Last Sync")}
              </div>
              <div
                className="mt-1 truncate text-[13px] font-semibold tabular-nums"
                style={{ color: "var(--text-primary)" }}
              >
                {status.lastSyncAt ? fmtDateTime(status.lastSyncAt) : tr("尚未同步", "Never synced")}
              </div>
              <div className="mt-0.5 truncate text-[10.5px]" style={{ color: "var(--text-muted)" }}>
                {lastSummary
                  ? tr(
                      "推送 {up} / 拉取 {down} · 附件 ↑{mup} ↓{mdown}",
                      "↑{up} ↓{down} records · ↑{mup} ↓{mdown} media",
                      {
                        up: lastSummary.pushedRecords,
                        down: lastSummary.pulledRecords,
                        mup: lastSummary.mediaUploaded,
                        mdown: lastSummary.mediaDownloaded,
                      },
                    )
                  : tr("点击「立即双向同步」开始首次同步", "Click Smart Sync Now to begin")}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Local Pre-Sync Backups Accordion (always visible when backups exist, even if folder unlinked) */}
      {backups.length > 0 && (
        <div
          className="mt-3.5 overflow-hidden rounded-xl border"
          style={{
            backgroundColor: "var(--bg-elevated)",
            borderColor: "var(--border-subtle)",
          }}
        >
          <button
            type="button"
            onClick={() => setBackupsOpen((v) => !v)}
            className="flex w-full cursor-pointer items-center justify-between gap-2 px-3.5 py-2 text-left text-[12px] transition-colors hover:bg-[var(--bg-hover)]"
          >
            <span
              className="inline-flex items-center gap-2 font-medium"
              style={{ color: "var(--text-secondary)" }}
            >
              <Archive className="h-3.5 w-3.5" style={{ color: "var(--accent)" }} />
              {tr(
                "同步前自动本地安全备份（保留最近 {count} 份）",
                "Automatic Pre-Sync Local Backups ({count} saved)",
                { count: backups.length },
              )}
            </span>
            {backupsOpen ? (
              <ChevronUp className="h-3.5 w-3.5" style={{ color: "var(--text-muted)" }} />
            ) : (
              <ChevronDown className="h-3.5 w-3.5" style={{ color: "var(--text-muted)" }} />
            )}
          </button>
          <MotionCollapse open={backupsOpen}>
            <div
              className="divide-y border-t px-3.5 py-1.5"
              style={{ borderColor: "var(--border-subtle)" }}
            >
              {backups.map((b) => (
                <div
                  key={b.filename}
                  className="flex flex-wrap items-center justify-between gap-2 py-1.5 text-[11.5px]"
                >
                  <div className="min-w-0 flex-1">
                    <div className="truncate font-mono" style={{ color: "var(--text-primary)" }}>
                      {b.filename}
                    </div>
                    <div
                      className="text-[10.5px] tabular-nums"
                      style={{ color: "var(--text-muted)" }}
                    >
                      {formatSyncBytes(b.sizeBytes)} · {b.createdAt ? fmtDateTime(b.createdAt) : ""}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => void openPath(b.path, true)}
                    className="orion-btn-ghost px-2 py-1 text-[11px]"
                  >
                    <FolderOpen className="h-3 w-3" />
                    {tr("在文件夹中显示", "Reveal")}
                  </button>
                </div>
              ))}
            </div>
          </MotionCollapse>
        </div>
      )}

      {/* Error Banner */}
      {lastError && (
        <div
          className="mt-3 flex items-start gap-2 rounded-xl border px-3.5 py-2.5 text-[12px]"
          style={{
            backgroundColor: "var(--danger-soft)",
            borderColor: "var(--danger-border)",
            color: "var(--danger)",
          }}
        >
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
          <span className="flex-1 break-words">{lastError}</span>
          <button
            type="button"
            onClick={() => setLastError(null)}
            className="rounded p-0.5 opacity-80 hover:opacity-100"
            aria-label={tr("关闭提示", "Dismiss")}
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {/* Confirmation Dialogs */}
      <ConfirmDialog
        open={confirmMode === "push"}
        onClose={() => setConfirmMode(null)}
        onConfirm={() => void executeSync("push")}
        danger
        loading={syncingMode === "push"}
        title={tr("确认以本机数据覆盖同步目录？", "Overwrite Sync Folder with Local Data?")}
        description={tr(
          "将把当前设备的 13 张业务表与附件全量原子写入同步目录，替换其中的旧快照。其他设备尚未合并到本机的修改将被覆盖。本机 API Key 与路径设置不会被导出。",
          "This replaces the sync folder snapshot with this device's data and media using atomic writes. Unmerged changes from other devices will be overwritten. Local API keys and machine paths are never exported.",
        )}
        confirmText={tr("确认推送覆盖", "Push & Overwrite Folder")}
      />

      <ConfirmDialog
        open={confirmMode === "pull"}
        onClose={() => setConfirmMode(null)}
        onConfirm={() => void executeSync("pull")}
        danger
        loading={syncingMode === "pull"}
        title={tr("确认从同步目录恢复并覆盖本机？", "Restore Sync Folder Snapshot to This Device?")}
        description={tr(
          "系统会先自动在本机 backups/ 目录创建完整的同步前安全备份（保留最近 5 份），随后以同步目录数据替换本机记录并拉取缺失附件。本机 Zotero/CLI 路径与 API Key 均会保留不受影响。",
          "An automatic local safety backup (VACUUM INTO backups/, keeping the latest 5) will be created first. Local records will then be replaced with the folder snapshot and missing media copied in. Machine-local paths and API keys are preserved.",
        )}
        confirmText={tr("备份并从目录恢复", "Backup & Restore from Folder")}
      />

      <ConfirmDialog
        open={confirmMode === "unlink"}
        onClose={() => setConfirmMode(null)}
        onConfirm={() => void handleConfirmUnlink()}
        danger
        loading={savingFolder}
        title={tr("确认取消关联同步文件夹？", "Unlink Sync Folder?")}
        description={tr(
          "将清除本机记录的同步目录路径并关闭启动自动同步，但不会删除同步文件夹中的任何文件，也不会影响本机数据库。",
          "Clears the saved sync folder path and disables startup auto-sync without deleting any files in the folder or modifying your local database.",
        )}
        confirmText={tr("确认取消关联", "Unlink Folder")}
      />
    </section>
  );
}

export default FolderSyncPanel;
