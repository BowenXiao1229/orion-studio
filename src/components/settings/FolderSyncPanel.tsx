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
  Cloud,
  Database,
  ExternalLink,
  Eye,
  EyeOff,
  FolderOpen,
  FolderSync,
  HardDrive,
  Image as ImageIcon,
  Loader2,
  Lock,
  RefreshCw,
  Save,
  Server,
  ShieldCheck,
  Unlink2,
} from "lucide-react";
import {
  type AutoSyncRuntimeState,
  type FolderSyncMode,
  type FolderSyncResult,
  type FolderSyncStatus,
  type SyncBackupInfo,
  type SyncProgressEvent,
  type SyncProvider,
  type WebDavMediaMode,
  type WebDavRemotePackageInfo,
  type WebDavScheme,
  type WebDavSyncResult,
  type WebDavSyncStatus,
  formatSyncBytes,
  listenAutoSyncCompleted,
  listenAutoSyncState,
  listenSyncProgress,
  syncGetActiveProvider,
  syncGetAutoSyncState,
  syncGetStatus,
  syncListBackups,
  syncNow,
  syncOpenFolder,
  syncSetActiveProvider,
  syncSetAutoSync,
  syncSetAutoSyncSchedule,
  syncSetFolder,
  syncWebdavClearConfig,
  syncWebdavGetStatus,
  syncWebdavInspectRemote,
  syncWebdavSaveConfig,
  syncWebdavSetAutoSync,
  syncWebdavSyncNow,
  syncWebdavVerify,
} from "../../lib/sync";
import { isTauriRuntime, openPath, pickDirectory } from "../../lib/tauri";
import { Badge, ConfirmDialog, cn, getErrorMessage } from "../SharedUi";
import { AnimatedNumber, AnimatedProgressBar, MotionCollapse, PulseDot } from "../Motion";
import { useI18n } from "../I18nContext";
import { useToast } from "../ToastContext";
import {
  SETTINGS_INPUT_CLASS,
  SETTINGS_INPUT_MONO_CLASS,
  SETTINGS_SELECT_CLASS,
  SettingsButton,
  SettingsCard,
  SettingsNotice,
  SettingsStatTile,
  SettingsToggle,
} from "./SettingsPrimitives";

export interface FolderSyncPanelProps {
  /** Optional callback triggered after a sync completes (e.g. to refresh Settings page state). */
  onSynced?: (result: FolderSyncResult | WebDavSyncResult) => void;
  className?: string;
}

const WEBDAV_SUBDIR_SUFFIX = "/orion-studio/";

const DEBOUNCE_PRESET_OPTIONS = [
  { value: 30, zh: "30s", en: "30s" },
  { value: 60, zh: "60s (1 分钟)", en: "60s (1 min)" },
  { value: 120, zh: "120s (2 分钟 · 默认)", en: "120s (2 min · default)" },
  { value: 180, zh: "180s (3 分钟)", en: "180s (3 min)" },
  { value: 300, zh: "300s (5 分钟)", en: "300s (5 min)" },
];

const POLL_PRESET_OPTIONS = [
  { value: 180, zh: "180s (3 分钟)", en: "180s (3 min)" },
  { value: 300, zh: "300s (5 分钟 · 默认)", en: "300s (5 min · default)" },
  { value: 600, zh: "600s (10 分钟)", en: "600s (10 min)" },
  { value: 900, zh: "900s (15 分钟)", en: "900s (15 min)" },
  { value: 1800, zh: "1800s (30 分钟)", en: "1800s (30 min)" },
];

function formatAutoSyncClock(iso: string | null | undefined, isEn: boolean): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  try {
    return new Intl.DateTimeFormat(isEn ? "en-US" : "zh-CN", {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    }).format(d);
  } catch {
    return d.toISOString().slice(11, 19);
  }
}

function normalizeWebDavUrlDraft(
  rawScheme: WebDavScheme,
  rawInput: string,
): { scheme: WebDavScheme; serverUrl: string } {
  const trimmed = rawInput.trim();
  if (!trimmed) return { scheme: rawScheme, serverUrl: "" };
  let nextScheme: WebDavScheme = rawScheme;
  let rest = trimmed;
  if (/^https:\/\//i.test(rest)) {
    nextScheme = "https";
    rest = rest.replace(/^https:\/\//i, "");
  } else if (/^http:\/\//i.test(rest)) {
    nextScheme = "http";
    rest = rest.replace(/^http:\/\//i, "");
  }
  rest = rest.split(/[?#]/)[0].replace(/^\/+/, "").replace(/\/+$/, "");
  while (/\/orion-studio$/i.test(rest)) {
    rest = rest.replace(/\/orion-studio$/i, "").replace(/\/+$/, "");
  }
  if (/^orion-studio$/i.test(rest)) {
    rest = "";
  }
  return { scheme: nextScheme, serverUrl: rest };
}

export function FolderSyncPanel({ onSynced, className }: FolderSyncPanelProps) {
  const { tr, fmtDateTime, isEn } = useI18n();
  const toast = useToast();

  // Active sync provider ("folder" | "webdav")
  const [provider, setProvider] = useState<SyncProvider>("folder");
  const [switchingProvider, setSwitchingProvider] = useState(false);

  // Local Sync Folder state
  const [status, setStatus] = useState<FolderSyncStatus | null>(null);
  const [savingFolder, setSavingFolder] = useState(false);

  // WebDAV state & form drafts
  const [webdavStatus, setWebdavStatus] = useState<WebDavSyncStatus | null>(null);
  const [webdavRemoteInfo, setWebdavRemoteInfo] = useState<WebDavRemotePackageInfo | null>(null);
  const [inspectingRemote, setInspectingRemote] = useState(false);

  const [davScheme, setDavScheme] = useState<WebDavScheme>("https");
  const [davServerUrl, setDavServerUrl] = useState("");
  const [davUsername, setDavUsername] = useState("");
  const [davPassword, setDavPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [davMediaMode, setDavMediaMode] = useState<WebDavMediaMode>("during_sync");

  const [verifyingDav, setVerifyingDav] = useState(false);
  const [savingDav, setSavingDav] = useState(false);
  const [verifyBanner, setVerifyBanner] = useState<string | null>(null);

  // Shared state
  const [backups, setBackups] = useState<SyncBackupInfo[]>([]);
  const [loading, setLoading] = useState(true);
  const [savingAutoSync, setSavingAutoSync] = useState(false);
  const [savingSchedule, setSavingSchedule] = useState(false);
  const [autoState, setAutoState] = useState<AutoSyncRuntimeState | null>(null);
  const [backupsOpen, setBackupsOpen] = useState(false);

  // Sync execution state
  const [syncingMode, setSyncingMode] = useState<FolderSyncMode | null>(null);
  const [progress, setProgress] = useState<SyncProgressEvent | null>(null);
  const [lastError, setLastError] = useState<string | null>(null);

  // Confirmation dialogs
  const [confirmMode, setConfirmMode] = useState<
    "push" | "pull" | "unlink" | "clear_webdav" | null
  >(null);

  const hydrateWebDavForm = useCallback((ws: WebDavSyncStatus) => {
    setDavScheme(ws.scheme === "http" ? "http" : "https");
    setDavServerUrl(ws.serverUrl || "");
    setDavUsername(ws.username || "");
    setDavMediaMode(ws.mediaMode === "database_only" ? "database_only" : "during_sync");
  }, []);

  const refreshWebdavRemote = useCallback(async () => {
    if (!isTauriRuntime()) return;
    setInspectingRemote(true);
    try {
      const info = await syncWebdavInspectRemote();
      setWebdavRemoteInfo(info);
    } catch (err) {
      setWebdavRemoteInfo({
        reachable: false,
        remoteDirExists: false,
        hasSyncPackage: false,
        manifestValid: false,
        integrityError: getErrorMessage(err),
      });
    } finally {
      setInspectingRemote(false);
    }
  }, []);

  const refreshAutoSyncState = useCallback(async () => {
    if (!isTauriRuntime()) return;
    try {
      const st = await syncGetAutoSyncState();
      setAutoState(st);
    } catch {
      // Non-fatal if background auto-sync state is temporarily unavailable
    }
  }, []);

  const refreshAfterBackgroundSync = useCallback(async () => {
    if (!isTauriRuntime()) return;
    try {
      const [activeProv, folderSt, davSt, bk, autoSt] = await Promise.all([
        syncGetActiveProvider().catch(() => "folder" as SyncProvider),
        syncGetStatus(),
        syncWebdavGetStatus(),
        syncListBackups().catch(() => [] as SyncBackupInfo[]),
        syncGetAutoSyncState().catch(() => null),
      ]);
      setProvider(activeProv === "webdav" ? "webdav" : "folder");
      setStatus(folderSt);
      setWebdavStatus(davSt);
      setBackups(bk);
      if (autoSt) setAutoState(autoSt);
      if (activeProv === "webdav" && davSt.configured) {
        const info = await syncWebdavInspectRemote().catch(() => null);
        if (info) setWebdavRemoteInfo(info);
      }
    } catch {
      // Non-fatal silent refresh after background sync
    }
  }, []);

  const loadAll = useCallback(async () => {
    if (!isTauriRuntime()) {
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      const [activeProv, folderSt, davSt, bk, autoSt] = await Promise.all([
        syncGetActiveProvider().catch(() => "folder" as SyncProvider),
        syncGetStatus(),
        syncWebdavGetStatus(),
        syncListBackups().catch(() => [] as SyncBackupInfo[]),
        syncGetAutoSyncState().catch(() => null),
      ]);
      setProvider(activeProv === "webdav" ? "webdav" : "folder");
      setStatus(folderSt);
      setWebdavStatus(davSt);
      hydrateWebDavForm(davSt);
      setBackups(bk);
      setAutoState(autoSt);
      if (activeProv === "webdav" && davSt.configured) {
        void refreshWebdavRemote();
      }
    } catch (err) {
      setLastError(getErrorMessage(err));
    } finally {
      setLoading(false);
    }
  }, [hydrateWebDavForm, refreshWebdavRemote]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  // Subscribe to real-time sync progress & background auto-sync events
  useEffect(() => {
    let disposed = false;
    const unlisteners: Array<() => void> = [];

    void (async () => {
      const [uProgress, uAutoState, uAutoCompleted] = await Promise.all([
        listenSyncProgress((ev) => {
          setProgress(ev);
        }),
        listenAutoSyncState((st) => {
          setAutoState(st);
        }),
        listenAutoSyncCompleted(() => {
          void refreshAfterBackgroundSync();
        }),
      ]);
      if (disposed) {
        uProgress();
        uAutoState();
        uAutoCompleted();
        return;
      }
      unlisteners.push(uProgress, uAutoState, uAutoCompleted);
    })();

    return () => {
      disposed = true;
      for (const u of unlisteners) u();
    };
  }, [refreshAfterBackgroundSync]);

  const handleSwitchProvider = async (next: SyncProvider) => {
    if (next === provider || switchingProvider || syncingMode) return;
    setSwitchingProvider(true);
    setLastError(null);
    setVerifyBanner(null);
    try {
      const saved = await syncSetActiveProvider(next);
      setProvider(saved);
      void refreshAutoSyncState();
      if (saved === "webdav" && webdavStatus?.configured && !webdavRemoteInfo) {
        void refreshWebdavRemote();
      }
    } catch (err) {
      toast.error(getErrorMessage(err), tr("切换同步方式失败", "Failed to switch sync mode"));
    } finally {
      setSwitchingProvider(false);
    }
  };

  // ============================================================
  // Local Sync Folder Handlers
  // ============================================================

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
      void refreshAutoSyncState();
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
      void refreshAutoSyncState();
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

  // ============================================================
  // WebDAV Handlers
  // ============================================================

  const handleDavUrlChange = (raw: string) => {
    if (/^https?:\/\//i.test(raw.trim())) {
      const normalized = normalizeWebDavUrlDraft(davScheme, raw);
      setDavScheme(normalized.scheme);
      setDavServerUrl(normalized.serverUrl);
    } else {
      setDavServerUrl(raw);
    }
  };

  const handleDavUrlBlur = () => {
    if (!davServerUrl.trim()) return;
    const normalized = normalizeWebDavUrlDraft(davScheme, davServerUrl);
    setDavScheme(normalized.scheme);
    setDavServerUrl(normalized.serverUrl);
  };

  const buildDavConfigInput = (overrideMediaMode?: WebDavMediaMode) => {
    const normalized = normalizeWebDavUrlDraft(davScheme, davServerUrl);
    return {
      scheme: normalized.scheme,
      serverUrl: normalized.serverUrl,
      username: davUsername.trim(),
      password: davPassword.trim() ? davPassword.trim() : undefined,
      mediaMode: overrideMediaMode ?? davMediaMode,
    };
  };

  const handleVerifyWebDav = async () => {
    if (!isTauriRuntime()) return;
    setVerifyingDav(true);
    setLastError(null);
    setVerifyBanner(null);
    try {
      const cfg = buildDavConfigInput();
      const res = await syncWebdavVerify(cfg, true);
      if (res.status) {
        setWebdavStatus(res.status);
        hydrateWebDavForm(res.status);
      }
      setDavPassword("");
      setWebdavRemoteInfo(res.packageInfo);
      setVerifyBanner(res.message);
      void refreshAutoSyncState();
      toast.success(res.message);
    } catch (err) {
      const msg = getErrorMessage(err);
      setLastError(msg);
      toast.error(msg, tr("WebDAV 服务器验证失败", "WebDAV verification failed"));
    } finally {
      setVerifyingDav(false);
    }
  };

  const handleSaveWebDavConfig = async (overrideMediaMode?: WebDavMediaMode) => {
    if (!isTauriRuntime()) return;
    setSavingDav(true);
    setLastError(null);
    try {
      const updated = await syncWebdavSaveConfig(buildDavConfigInput(overrideMediaMode));
      setWebdavStatus(updated);
      hydrateWebDavForm(updated);
      setDavPassword("");
      void refreshAutoSyncState();
      toast.success(tr("已保存 WebDAV 配置", "WebDAV configuration saved"));
      if (updated.configured) {
        void refreshWebdavRemote();
      }
    } catch (err) {
      const msg = getErrorMessage(err);
      setLastError(msg);
      toast.error(msg, tr("保存 WebDAV 配置失败", "Failed to save WebDAV config"));
    } finally {
      setSavingDav(false);
    }
  };

  const handleMediaModeChange = async (nextMode: WebDavMediaMode) => {
    setDavMediaMode(nextMode);
    if (!isTauriRuntime() || !webdavStatus?.configured) return;
    await handleSaveWebDavConfig(nextMode);
  };

  const handleConfirmClearWebdav = async () => {
    if (!isTauriRuntime()) return;
    setSavingDav(true);
    setLastError(null);
    setVerifyBanner(null);
    try {
      const updated = await syncWebdavClearConfig();
      setWebdavStatus(updated);
      setWebdavRemoteInfo(null);
      setDavScheme("https");
      setDavServerUrl("");
      setDavUsername("");
      setDavPassword("");
      setConfirmMode(null);
      void refreshAutoSyncState();
      toast.success(tr("已清除 WebDAV 配置", "WebDAV configuration cleared"));
    } catch (err) {
      const msg = getErrorMessage(err);
      setLastError(msg);
      toast.error(msg, tr("清除 WebDAV 配置失败", "Failed to clear WebDAV config"));
    } finally {
      setSavingDav(false);
    }
  };

  // ============================================================
  // Shared Auto-Sync & Execution Handlers
  // ============================================================

  const handleToggleAutoSync = async (enabled: boolean) => {
    if (!isTauriRuntime()) return;
    setSavingAutoSync(true);
    try {
      if (provider === "webdav") {
        const updated = await syncWebdavSetAutoSync(enabled);
        setWebdavStatus(updated);
      } else {
        const updated = await syncSetAutoSync(enabled);
        setStatus(updated);
      }
      await refreshAutoSyncState();
      toast.success(
        enabled
          ? tr("已开启后台自动双向同步", "Background auto-sync enabled")
          : tr("已关闭后台自动同步", "Background auto-sync disabled"),
      );
    } catch (err) {
      toast.error(getErrorMessage(err), tr("更新设置失败", "Failed to update setting"));
    } finally {
      setSavingAutoSync(false);
    }
  };

  const handleScheduleChange = async (debounceSecs: number, pollIntervalSecs: number) => {
    if (!isTauriRuntime() || savingSchedule) return;
    setSavingSchedule(true);
    try {
      const updated = await syncSetAutoSyncSchedule(debounceSecs, pollIntervalSecs);
      setAutoState(updated);
    } catch (err) {
      toast.error(
        getErrorMessage(err),
        tr("更新自动同步计划失败", "Failed to update auto-sync schedule"),
      );
    } finally {
      setSavingSchedule(false);
    }
  };

  const executeSync = async (mode: FolderSyncMode) => {
    if (!isTauriRuntime()) return;
    setConfirmMode(null);
    setSyncingMode(mode);
    setLastError(null);
    setProgress({
      stage: "folder",
      message:
        provider === "webdav"
          ? tr("正在连接 WebDAV 服务器...", "Connecting to WebDAV server...")
          : tr("正在检查同步文件夹...", "Checking sync folder..."),
      current: 0,
      total: 5,
    });

    try {
      if (provider === "webdav") {
        const result = await syncWebdavSyncNow(mode);
        const [freshDav, freshBackups, freshAuto] = await Promise.all([
          syncWebdavGetStatus(),
          syncListBackups().catch(() => [] as SyncBackupInfo[]),
          syncGetAutoSyncState().catch(() => null),
        ]);
        setWebdavStatus(freshDav);
        setBackups(freshBackups);
        if (freshAuto) setAutoState(freshAuto);
        void refreshWebdavRemote();

        if (
          mode === "pull" ||
          result.pulledRecords > 0 ||
          result.deletedLocally > 0 ||
          result.mediaDownloaded > 0
        ) {
          window.dispatchEvent(new Event("orion:settings-updated"));
          window.dispatchEvent(new Event("orion:research-lines-updated"));
          window.dispatchEvent(new Event("orion:sync-completed"));
        }
        onSynced?.(result);

        toast.success(
          isEn
            ? `WebDAV sync complete (${result.totalRecords} records, ↑${result.mediaUploaded} ↓${result.mediaDownloaded} media)`
            : result.message,
        );
      } else {
        const result = await syncNow(mode);
        const [freshStatus, freshBackups, freshAuto] = await Promise.all([
          syncGetStatus(),
          syncListBackups().catch(() => [] as SyncBackupInfo[]),
          syncGetAutoSyncState().catch(() => null),
        ]);
        setStatus(freshStatus);
        setBackups(freshBackups);
        if (freshAuto) setAutoState(freshAuto);

        if (
          mode === "pull" ||
          result.pulledRecords > 0 ||
          result.deletedLocally > 0 ||
          result.mediaDownloaded > 0
        ) {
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
      }
    } catch (err) {
      const msg = getErrorMessage(err);
      setLastError(msg);
      toast.error(
        msg,
        provider === "webdav"
          ? tr("WebDAV 同步失败", "WebDAV sync failed")
          : tr("同步文件夹同步失败", "Folder sync failed"),
      );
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

  const isBusy =
    Boolean(syncingMode) || savingFolder || verifyingDav || savingDav || switchingProvider;

  // Folder derived flags
  const pkg = status?.packageInfo;
  const conflicts = status?.conflictFiles ?? [];
  const canSyncFolder = Boolean(status?.configured && pkg?.exists && pkg?.accessible);
  const canPullFolder = Boolean(canSyncFolder && pkg?.hasSyncPackage && pkg?.manifestValid);

  // WebDAV derived flags
  const isWebdav = provider === "webdav";
  const canSyncWebdav = Boolean(webdavStatus?.configured);
  const canPullWebdav = Boolean(
    canSyncWebdav &&
      (!webdavRemoteInfo ||
        (webdavRemoteInfo.hasSyncPackage && webdavRemoteInfo.manifestValid)),
  );
  const davHasDraftValues = Boolean(
    davServerUrl.trim() && davUsername.trim() && (davPassword.trim() || webdavStatus?.passwordSet),
  );

  // Active provider shared summary/stats
  const activeConfigured = isWebdav ? Boolean(webdavStatus?.configured) : Boolean(status?.configured);
  const activeAutoSync = isWebdav ? Boolean(webdavStatus?.autoSync) : Boolean(status?.autoSync);
  const activeLastSyncAt = isWebdav ? webdavStatus?.lastSyncAt : status?.lastSyncAt;
  const activeLastSummary = isWebdav
    ? webdavStatus?.lastSyncSummary ?? null
    : status?.lastSyncSummary ?? null;
  const activeStats = isWebdav ? webdavStatus?.syncableStats : status?.syncableStats;

  const currentDebounceSecs = autoState?.debounceSecs ?? 120;
  const currentPollSecs = autoState?.pollIntervalSecs ?? 300;
  const debounceOptions = DEBOUNCE_PRESET_OPTIONS.some((o) => o.value === currentDebounceSecs)
    ? DEBOUNCE_PRESET_OPTIONS
    : [
        ...DEBOUNCE_PRESET_OPTIONS,
        { value: currentDebounceSecs, zh: `${currentDebounceSecs}s`, en: `${currentDebounceSecs}s` },
      ].sort((a, b) => a.value - b.value);
  const pollOptions = POLL_PRESET_OPTIONS.some((o) => o.value === currentPollSecs)
    ? POLL_PRESET_OPTIONS
    : [
        ...POLL_PRESET_OPTIONS,
        { value: currentPollSecs, zh: `${currentPollSecs}s`, en: `${currentPollSecs}s` },
      ].sort((a, b) => a.value - b.value);

  const renderAutoSyncLiveStatus = () => {
    const stateStatus = autoState?.status ?? "idle";
    if (stateStatus === "error") {
      return (
        <div
          className="flex min-w-0 items-center gap-1.5 text-[11.5px]"
          style={{ color: "var(--amber)" }}
        >
          <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
          <Badge variant="amber" size="xs" dot>
            {tr("后台同步异常", "Auto-Sync Warning")}
          </Badge>
          <span
            className="truncate"
            title={autoState?.lastError ?? tr("后台自动同步遇到错误", "Background auto-sync error")}
          >
            {autoState?.lastError || tr("后台自动同步遇到错误", "Background auto-sync error")}
          </span>
        </div>
      );
    }

    if (stateStatus === "syncing") {
      return (
        <div
          className="flex items-center gap-2 text-[11.5px]"
          style={{ color: "var(--text-primary)" }}
        >
          <Loader2
            className="h-3.5 w-3.5 shrink-0 animate-spin"
            style={{ color: "var(--accent)" }}
          />
          <Badge variant="accent" size="xs">
            {tr("同步中", "Syncing")}
          </Badge>
          <span>{tr("后台自动同步中...", "Background syncing...")}</span>
        </div>
      );
    }

    if (stateStatus === "pending_push") {
      const queuedTime = formatAutoSyncClock(autoState?.nextPushAt, isEn);
      return (
        <div
          className="flex items-center gap-2 text-[11.5px]"
          style={{ color: "var(--text-primary)" }}
        >
          <PulseDot color="var(--accent)" size={6} />
          <Badge variant="accent" size="xs">
            {tr("待推送", "Queued")}
          </Badge>
          <span>
            {queuedTime
              ? tr("检测到本地变更，将于 {time} 自动同步", "Local changes queued for {time}", {
                  time: queuedTime,
                })
              : tr("检测到本地变更，即将自动同步", "Local changes queued for sync")}
          </span>
        </div>
      );
    }

    return (
      <div
        className="flex items-center gap-2 text-[11.5px]"
        style={{ color: "var(--text-secondary)" }}
      >
        <Badge variant="emerald" size="xs" dot>
          {tr("监听中", "Watching")}
        </Badge>
        <span>{tr("监听中 · 退出前自动同步", "Watching · Syncs on quit")}</span>
      </div>
    );
  };

  const renderStatusBadge = () => {
    if (loading) {
      return (
        <Badge variant="muted" size="xs">
          {tr("加载中...", "Loading...")}
        </Badge>
      );
    }
    if (isWebdav) {
      if (!webdavStatus?.configured) {
        return (
          <Badge variant="muted" size="xs">
            {tr("WebDAV 未配置", "WebDAV Not Configured")}
          </Badge>
        );
      }
      if (inspectingRemote) {
        return (
          <Badge variant="accent" size="xs">
            {tr("检测远端中...", "Checking Remote...")}
          </Badge>
        );
      }
      if (webdavRemoteInfo?.integrityError) {
        return (
          <Badge variant="amber" size="xs" dot>
            {tr("远端待检查", "Remote Warning")}
          </Badge>
        );
      }
      if (webdavRemoteInfo?.activeLock) {
        return (
          <Badge variant="amber" size="xs" dot>
            {tr("远端锁定中", "Remote Locked")}
          </Badge>
        );
      }
      if (webdavRemoteInfo?.hasSyncPackage && webdavRemoteInfo.manifestValid) {
        return (
          <Badge variant="emerald" size="xs" dot>
            {tr("WebDAV 同步包就绪", "WebDAV Package Ready")}
          </Badge>
        );
      }
      return (
        <Badge variant="accent" size="xs" dot>
          {tr("WebDAV 已配置", "WebDAV Configured")}
        </Badge>
      );
    }

    if (!status?.configured) {
      return (
        <Badge variant="muted" size="xs">
          {tr("未配置", "Not Configured")}
        </Badge>
      );
    }
    if (!pkg?.exists || !pkg?.accessible) {
      return (
        <Badge variant="danger" size="xs" dot>
          {tr("目录不可访问", "Folder Unavailable")}
        </Badge>
      );
    }
    if (pkg.integrityError) {
      return (
        <Badge variant="amber" size="xs" dot>
          {tr("同步包未就绪", "Package Incomplete")}
        </Badge>
      );
    }
    if (pkg.activeLock) {
      return (
        <Badge variant="amber" size="xs" dot>
          {tr("同步锁定中", "Locked")}
        </Badge>
      );
    }
    if (pkg.hasSyncPackage) {
      return (
        <Badge variant="emerald" size="xs" dot>
          {tr("已检测到同步包", "Sync Package Ready")}
        </Badge>
      );
    }
    return (
      <Badge variant="accent" size="xs" dot>
        {tr("空目录待初始化", "Empty Folder")}
      </Badge>
    );
  };

  return (
    <SettingsCard
      className={className}
      icon={isWebdav ? <Cloud className="h-4 w-4" /> : <FolderSync className="h-4 w-4" />}
      title={tr("跨设备同步", "Cross-Device Sync")}
      description={
        isWebdav
          ? tr(
              "直连坚果云、Nextcloud 或 NAS WebDAV，自动维护 /orion-studio/ 同步包。",
              "Connect directly to Nutstore, Nextcloud, or NAS WebDAV under /orion-studio/.",
            )
          : tr(
              "通过 OneDrive、iCloud 或坚果云本地目录，在 Win / Mac 间安全同步数据。",
              "Sync research data and media across devices via OneDrive, iCloud, or Dropbox.",
            )
      }
      badge={
        <>
          {renderStatusBadge()}
          {syncingMode && <PulseDot color="var(--accent)" size={6} />}
        </>
      }
      actions={
        <>
          {/* Provider Switcher */}
          <div
            className="inline-flex h-8 items-center rounded-lg border p-0.5"
            style={{
              backgroundColor: "var(--bg-canvas)",
              borderColor: "var(--border-subtle)",
            }}
            role="tablist"
            aria-label={tr("选择同步方式", "Select Sync Method")}
          >
            <button
              type="button"
              role="tab"
              aria-selected={!isWebdav}
              disabled={isBusy}
              onClick={() => void handleSwitchProvider("folder")}
              className={cn(
                "inline-flex h-full cursor-pointer items-center gap-1.5 rounded-md px-2.5 text-[12px] font-medium transition-colors",
                !isWebdav
                  ? "bg-[var(--accent)] text-white shadow-xs"
                  : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]",
              )}
            >
              <FolderSync className="h-3.5 w-3.5" />
              {tr("本地文件夹", "Sync Folder")}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={isWebdav}
              disabled={isBusy}
              onClick={() => void handleSwitchProvider("webdav")}
              className={cn(
                "inline-flex h-full cursor-pointer items-center gap-1.5 rounded-md px-2.5 text-[12px] font-medium transition-colors",
                isWebdav
                  ? "bg-[var(--accent)] text-white shadow-xs"
                  : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]",
              )}
            >
              <Cloud className="h-3.5 w-3.5" />
              WebDAV
            </button>
          </div>

          {!isWebdav && canSyncFolder && (
            <SettingsButton
              variant="secondary"
              size="sm"
              disabled={isBusy}
              onClick={() => void handleOpenFolder()}
              icon={<ExternalLink className="h-3.5 w-3.5" />}
            >
              {tr("打开目录", "Open Folder")}
            </SettingsButton>
          )}
          <SettingsButton
            variant="secondary"
            size="sm"
            disabled={loading || isBusy || inspectingRemote}
            onClick={() => {
              if (isWebdav && webdavStatus?.configured) {
                void refreshWebdavRemote();
              } else {
                void loadAll();
              }
            }}
            title={tr("重新检查同步状态", "Refresh sync status")}
            icon={
              <RefreshCw
                className={cn("h-3.5 w-3.5", (loading || inspectingRemote) && "animate-spin")}
              />
            }
          >
            {tr("刷新", "Refresh")}
          </SettingsButton>
        </>
      }
    >
      {/* ============================================================ */}
      {/* Mode A: Local Sync Folder Configuration                      */}
      {/* ============================================================ */}
      {!isWebdav && (
        <div
          className="space-y-3 rounded-xl border p-4"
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
              {tr("同步目录", "Sync Folder")}
            </div>
            <Badge variant="emerald" size="xs">
              <ShieldCheck className="h-3 w-3 shrink-0" />
              {tr("隔离密钥 · 原子写入", "Secrets isolated · Atomic writes")}
            </Badge>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div
              className="flex h-9 min-w-[220px] flex-1 items-center truncate rounded-lg border px-3 font-mono text-[12px]"
              style={{
                backgroundColor: "var(--bg-input)",
                borderColor: "var(--border-subtle)",
                color: status?.folderPath ? "var(--text-primary)" : "var(--text-muted)",
              }}
              title={status?.folderPath || ""}
            >
              <span className="truncate">
                {status?.folderPath ||
                  tr(
                    "尚未选择目录（建议新建网盘专用目录）",
                    "No folder selected (use a dedicated cloud folder)",
                  )}
              </span>
            </div>

            <SettingsButton
              variant="primary"
              size="md"
              loading={savingFolder}
              disabled={isBusy}
              onClick={() => void handleChooseFolder()}
              icon={<FolderOpen className="h-3.5 w-3.5" />}
            >
              {status?.configured
                ? tr("更换目录", "Change Folder")
                : tr("选择目录", "Select Folder")}
            </SettingsButton>

            {status?.configured && (
              <SettingsButton
                variant="ghost"
                size="md"
                disabled={isBusy}
                onClick={() => setConfirmMode("unlink")}
                className="hover:text-[var(--danger)]"
                icon={<Unlink2 className="h-3.5 w-3.5" />}
              >
                {tr("取消关联", "Unlink")}
              </SettingsButton>
            )}
          </div>

          {/* Detected Package / Mount / Lock Status Banner */}
          {status?.configured && pkg && (
            <>
              {!pkg.exists || !pkg.accessible ? (
                <SettingsNotice
                  tone="danger"
                  icon={<AlertCircle className="h-3.5 w-3.5" />}
                >
                  <div className="font-medium">
                    {tr(
                      "同步目录不可访问，已暂停同步，本机数据安全。",
                      "Folder unavailable. Sync paused; local data is safe.",
                    )}
                  </div>
                  {pkg.integrityError && <div className="mt-0.5 opacity-90">{pkg.integrityError}</div>}
                </SettingsNotice>
              ) : pkg.integrityError ? (
                <SettingsNotice
                  tone="warning"
                  icon={<AlertTriangle className="h-3.5 w-3.5" />}
                >
                  {pkg.integrityError}
                </SettingsNotice>
              ) : pkg.activeLock ? (
                <SettingsNotice
                  tone="warning"
                  icon={<Lock className="h-3.5 w-3.5" />}
                >
                  {tr(
                    "其他设备正在同步（{host} · {time}），请稍候再试。",
                    "Locked by {host} ({time}). Wait for the other device to finish.",
                    {
                      host: pkg.activeLock.hostName || pkg.activeLock.deviceId,
                      time: pkg.activeLock.acquiredAt
                        ? fmtDateTime(pkg.activeLock.acquiredAt)
                        : "-",
                    },
                  )}
                </SettingsNotice>
              ) : pkg.hasSyncPackage && pkg.manifestValid ? (
                <SettingsNotice
                  tone="success"
                  icon={
                    <CheckCircle2
                      className="h-3.5 w-3.5"
                      style={{ color: "var(--emerald)" }}
                    />
                  }
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span>
                      {tr(
                        "同步包就绪：{records} 条记录 · {media} 个附件",
                        "Package ready: {records} records · {media} media",
                        {
                          records: pkg.totalRecords ?? 0,
                          media: pkg.mediaCount ?? 0,
                        },
                      )}
                      {pkg.dataSizeBytes ? ` (${formatSyncBytes(pkg.dataSizeBytes)})` : ""}
                    </span>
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
                </SettingsNotice>
              ) : (
                <SettingsNotice
                  tone="neutral"
                  icon={<FolderSync className="h-3.5 w-3.5" style={{ color: "var(--accent)" }} />}
                >
                  {tr(
                    "目录尚未初始化，点击「立即同步」或「推送」即可创建同步包。",
                    "No sync package yet. Click Smart Sync or Push to initialize.",
                  )}
                </SettingsNotice>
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
                    "发现 {count} 个冲突副本或云占位文件",
                    "{count} conflict copies or cloud placeholders found",
                    { count: conflicts.length },
                  )}
                </div>
                {canSyncFolder && (
                  <SettingsButton
                    variant="secondary"
                    size="xs"
                    onClick={() => void handleOpenFolder()}
                    icon={<FolderOpen className="h-3 w-3" />}
                  >
                    {tr("检查目录", "Inspect")}
                  </SettingsButton>
                )}
              </div>
              <p className="text-[11px]" style={{ color: "var(--text-secondary)" }}>
                {tr(
                  "冲突副本不影响本地数据；.icloud 文件请在 Finder 选「保持下载」。",
                  "Conflict copies won't corrupt local data; click Keep Downloaded for .icloud files.",
                )}
              </p>
              <ul className="max-h-28 list-disc space-y-0.5 overflow-y-auto pl-4 font-mono text-[11px]">
                {conflicts.map((cf) => (
                  <li key={cf.relativePath} className="truncate" title={cf.fullPath}>
                    <span>{cf.relativePath}</span>
                    <span className="ml-1.5 opacity-75">
                      (
                      {cf.kind === "icloud_placeholder"
                        ? "iCloud placeholder"
                        : formatSyncBytes(cf.sizeBytes)}
                      )
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}

      {/* ============================================================ */}
      {/* Mode B: Zotero-Style WebDAV Configuration                    */}
      {/* ============================================================ */}
      {isWebdav && (
        <div
          className="space-y-3.5 rounded-xl border p-4"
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
              <Server className="h-3.5 w-3.5" style={{ color: "var(--accent)" }} />
              {tr("WebDAV 服务器", "WebDAV Server")}
            </div>
            <Badge variant="emerald" size="xs">
              <ShieldCheck className="h-3 w-3 shrink-0" />
              {tr("凭据仅存本机 · 格式互通", "Credentials local · Format compatible")}
            </Badge>
          </div>

          {/* Zotero-inspired form grid */}
          <div className="space-y-2.5">
            {/* URL Row: [https v] :// [dav.jianguoyun.com/dav] /orion-studio/ */}
            <div className="grid grid-cols-1 items-center gap-1.5 sm:grid-cols-[84px_1fr]">
              <label
                className="text-[12px] font-medium sm:pr-2 sm:text-right"
                style={{ color: "var(--text-secondary)" }}
              >
                {tr("地址", "URL")}
              </label>
              <div className="flex flex-wrap items-center gap-1.5">
                <select
                  value={davScheme}
                  disabled={isBusy}
                  onChange={(e) => setDavScheme(e.target.value === "http" ? "http" : "https")}
                  className="orion-input h-9 w-24 shrink-0 px-2.5 font-mono text-[12px]"
                  aria-label={tr("WebDAV 协议", "WebDAV Scheme")}
                >
                  <option value="https">https</option>
                  <option value="http">http</option>
                </select>
                <span
                  className="font-mono text-[12px] select-none"
                  style={{ color: "var(--text-muted)" }}
                >
                  ://
                </span>
                <input
                  type="text"
                  value={davServerUrl}
                  disabled={isBusy}
                  onChange={(e) => handleDavUrlChange(e.target.value)}
                  onBlur={handleDavUrlBlur}
                  placeholder="dav.jianguoyun.com/dav"
                  className={cn(SETTINGS_INPUT_MONO_CLASS, "min-w-[200px] flex-1")}
                />
                <span
                  className="inline-flex h-9 items-center rounded-lg border px-2.5 font-mono text-[11.5px] select-all"
                  style={{
                    backgroundColor: "var(--bg-canvas)",
                    borderColor: "var(--border-subtle)",
                    color: "var(--text-secondary)",
                  }}
                  title={tr(
                    "自动维护的远端同步目录",
                    "Dedicated subdirectory managed automatically",
                  )}
                >
                  {WEBDAV_SUBDIR_SUFFIX}
                </span>
              </div>
            </div>

            {/* Username Row */}
            <div className="grid grid-cols-1 items-center gap-1.5 sm:grid-cols-[84px_1fr]">
              <label
                className="text-[12px] font-medium sm:pr-2 sm:text-right"
                style={{ color: "var(--text-secondary)" }}
              >
                {tr("用户名", "Username")}
              </label>
              <input
                type="text"
                value={davUsername}
                disabled={isBusy}
                onChange={(e) => setDavUsername(e.target.value)}
                placeholder="name@example.com"
                autoComplete="username"
                className={cn(SETTINGS_INPUT_CLASS, "max-w-sm")}
              />
            </div>

            {/* Password Row */}
            <div className="grid grid-cols-1 items-center gap-1.5 sm:grid-cols-[84px_1fr]">
              <label
                className="text-[12px] font-medium sm:pr-2 sm:text-right"
                style={{ color: "var(--text-secondary)" }}
              >
                {tr("密码", "Password")}
              </label>
              <div className="flex flex-wrap items-center gap-2">
                <div className="relative w-full max-w-sm">
                  <input
                    type={showPassword ? "text" : "password"}
                    value={davPassword}
                    disabled={isBusy}
                    onChange={(e) => setDavPassword(e.target.value)}
                    placeholder={
                      webdavStatus?.passwordSet
                        ? tr("已保存，留空不变", "Saved (leave blank to keep)")
                        : tr("密码或应用专用密码", "Password or App Password")
                    }
                    autoComplete="current-password"
                    className={cn(SETTINGS_INPUT_CLASS, "pr-9")}
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword((v) => !v)}
                    className="absolute inset-y-0 right-1.5 flex cursor-pointer items-center px-1.5 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                    aria-label={
                      showPassword ? tr("隐藏密码", "Hide password") : tr("显示密码", "Show password")
                    }
                  >
                    {showPassword ? (
                      <EyeOff className="h-3.5 w-3.5" />
                    ) : (
                      <Eye className="h-3.5 w-3.5" />
                    )}
                  </button>
                </div>
                <span className="text-[11px]" style={{ color: "var(--text-muted)" }}>
                  {tr("坚果云请使用网页端应用密码", "Use an App Password for Nutstore")}
                </span>
              </div>
            </div>

            {/* Attachment Strategy Row */}
            <div className="grid grid-cols-1 items-center gap-1.5 sm:grid-cols-[84px_1fr]">
              <label
                className="text-[12px] font-medium sm:pr-2 sm:text-right"
                style={{ color: "var(--text-secondary)" }}
              >
                {tr("附件", "Media")}
              </label>
              <div className="flex flex-wrap items-center gap-2">
                <select
                  value={davMediaMode}
                  disabled={isBusy}
                  onChange={(e) =>
                    void handleMediaModeChange(
                      e.target.value === "database_only" ? "database_only" : "during_sync",
                    )
                  }
                  className={cn(SETTINGS_SELECT_CLASS, "h-9")}
                >
                  <option value="during_sync">
                    {tr("随同步增量上传", "Sync incrementally (SHA-256)")}
                  </option>
                  <option value="database_only">
                    {tr("仅同步数据库", "Database only")}
                  </option>
                </select>
                <span className="text-[11px]" style={{ color: "var(--text-muted)" }}>
                  {tr("含贴图、凭证、PDF 剪藏与头像", "Notes, receipts, PDF clips & avatars")}
                </span>
              </div>
            </div>

            {/* Action buttons */}
            <div className="grid grid-cols-1 items-center gap-1.5 pt-1 sm:grid-cols-[84px_1fr]">
              <div className="hidden sm:block" />
              <div className="flex flex-wrap items-center gap-2">
                <SettingsButton
                  variant="primary"
                  size="sm"
                  loading={verifyingDav}
                  disabled={isBusy || !davHasDraftValues}
                  onClick={() => void handleVerifyWebDav()}
                  icon={<ShieldCheck className="h-3.5 w-3.5" />}
                >
                  {tr("验证服务器", "Verify")}
                </SettingsButton>

                <SettingsButton
                  variant="secondary"
                  size="sm"
                  loading={savingDav}
                  disabled={isBusy || !davHasDraftValues}
                  onClick={() => void handleSaveWebDavConfig()}
                  icon={<Save className="h-3.5 w-3.5" />}
                >
                  {tr("保存配置", "Save")}
                </SettingsButton>

                {webdavStatus?.configured && (
                  <SettingsButton
                    variant="ghost"
                    size="sm"
                    disabled={isBusy}
                    onClick={() => setConfirmMode("clear_webdav")}
                    className="hover:text-[var(--danger)]"
                    icon={<Unlink2 className="h-3.5 w-3.5" />}
                  >
                    {tr("断开连接", "Disconnect")}
                  </SettingsButton>
                )}
              </div>
            </div>
          </div>

          {/* Verify / Remote Status Banner */}
          {verifyBanner && !lastError && (
            <SettingsNotice
              tone="success"
              icon={<CheckCircle2 className="h-3.5 w-3.5" style={{ color: "var(--emerald)" }} />}
            >
              {verifyBanner}
            </SettingsNotice>
          )}

          {webdavStatus?.configured && webdavRemoteInfo && (
            <>
              {webdavRemoteInfo.integrityError ? (
                <SettingsNotice tone="warning" icon={<AlertTriangle className="h-3.5 w-3.5" />}>
                  {webdavRemoteInfo.integrityError}
                </SettingsNotice>
              ) : webdavRemoteInfo.activeLock ? (
                <SettingsNotice tone="warning" icon={<Lock className="h-3.5 w-3.5" />}>
                  {tr(
                    "其他设备正在同步（{host} · {time}），请稍候再试。",
                    "Locked by {host} ({time}). Wait for the other device to finish.",
                    {
                      host:
                        webdavRemoteInfo.activeLock.hostName ||
                        webdavRemoteInfo.activeLock.deviceId,
                      time: webdavRemoteInfo.activeLock.acquiredAt
                        ? fmtDateTime(webdavRemoteInfo.activeLock.acquiredAt)
                        : "-",
                    },
                  )}
                </SettingsNotice>
              ) : webdavRemoteInfo.hasSyncPackage && webdavRemoteInfo.manifestValid ? (
                <SettingsNotice
                  tone="success"
                  icon={<CheckCircle2 className="h-3.5 w-3.5" style={{ color: "var(--emerald)" }} />}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span>
                      {tr(
                        "远端同步包就绪：{records} 条记录 · {media} 个附件",
                        "Remote ready: {records} records · {media} media",
                        {
                          records: webdavRemoteInfo.totalRecords ?? 0,
                          media: webdavRemoteInfo.mediaCount ?? 0,
                        },
                      )}
                    </span>
                    <span className="text-[11px]" style={{ color: "var(--text-secondary)" }}>
                      {webdavRemoteInfo.updatedAt
                        ? tr("更新于 {time}", "Updated {time}", {
                            time: fmtDateTime(webdavRemoteInfo.updatedAt),
                          })
                        : ""}
                      {webdavRemoteInfo.lastDeviceOs || webdavRemoteInfo.lastDeviceName
                        ? ` · ${[webdavRemoteInfo.lastDeviceOs, webdavRemoteInfo.lastDeviceName]
                            .filter(Boolean)
                            .join(" / ")}`
                        : ""}
                    </span>
                  </div>
                </SettingsNotice>
              ) : (
                <SettingsNotice
                  tone="neutral"
                  icon={<Cloud className="h-3.5 w-3.5" style={{ color: "var(--accent)" }} />}
                >
                  {tr(
                    "远端尚未初始化，点击「立即同步」或「推送覆盖」上传首次快照。",
                    "No remote package yet. Click Smart Sync or Push to initialize.",
                  )}
                </SettingsNotice>
              )}
            </>
          )}
        </div>
      )}

      {/* ============================================================ */}
      {/* Shared Sync Actions, Auto-Sync, Progress, Stats & Backups    */}
      {/* ============================================================ */}
      {activeConfigured && (
        <div className="space-y-3.5">
          <div className="flex flex-wrap items-center justify-between gap-2.5">
            <div className="flex flex-wrap items-center gap-2">
              <SettingsButton
                variant="primary"
                size="md"
                data-ripple="true"
                loading={syncingMode === "smart_merge"}
                disabled={isBusy || (isWebdav ? !canSyncWebdav : !canSyncFolder)}
                onClick={() => void executeSync("smart_merge")}
                icon={<RefreshCw className="h-3.5 w-3.5" />}
              >
                {tr("立即同步", "Smart Sync")}
              </SettingsButton>

              <SettingsButton
                variant="secondary"
                size="md"
                loading={syncingMode === "push"}
                disabled={isBusy || (isWebdav ? !canSyncWebdav : !canSyncFolder)}
                onClick={() => setConfirmMode("push")}
                icon={<ArrowUpFromLine className="h-3.5 w-3.5" />}
              >
                {tr("推送覆盖", "Push")}
              </SettingsButton>

              <SettingsButton
                variant="secondary"
                size="md"
                loading={syncingMode === "pull"}
                disabled={isBusy || (isWebdav ? !canPullWebdav : !canPullFolder)}
                onClick={() => setConfirmMode("pull")}
                icon={<ArrowDownToLine className="h-3.5 w-3.5" />}
              >
                {tr("拉取恢复", "Pull")}
              </SettingsButton>
            </div>

            {/* Background auto-sync toggle */}
            <div
              className="inline-flex items-center gap-3 rounded-xl border px-3 py-1.5"
              style={{
                backgroundColor: "var(--bg-elevated)",
                borderColor: "var(--border-subtle)",
              }}
              title={tr(
                "本地编辑防抖推送 + 远端轮询 + 退出前自动同步",
                "Debounced push + remote polling + sync on quit",
              )}
            >
              <div className="flex flex-col leading-tight">
                <span className="text-[12px] font-medium" style={{ color: "var(--text-primary)" }}>
                  {tr("后台自动同步", "Auto-Sync")}
                </span>
                <span className="text-[10.5px]" style={{ color: "var(--text-muted)" }}>
                  {tr("变更自动推送 · 退出前同步", "Auto push · Sync on quit")}
                </span>
              </div>
              <SettingsToggle
                checked={activeAutoSync}
                disabled={savingAutoSync || isBusy}
                onChange={(checked) => void handleToggleAutoSync(checked)}
                ariaLabel={tr("后台自动同步", "Background Auto-Sync")}
              />
            </div>
          </div>

          {/* Auto-Sync Schedule & Live Status Strip */}
          {activeAutoSync && (
            <div
              className="flex flex-wrap items-center justify-between gap-2.5 rounded-xl border px-3.5 py-2.5 text-[12px]"
              style={{
                backgroundColor: "var(--bg-elevated)",
                borderColor:
                  autoState?.status === "error"
                    ? "var(--amber-border)"
                    : autoState?.status === "pending_push" || autoState?.status === "syncing"
                      ? "var(--accent-border)"
                      : "var(--border-subtle)",
              }}
            >
              <div className="min-w-0 flex-1">{renderAutoSyncLiveStatus()}</div>

              <div className="flex flex-wrap items-center gap-3">
                <label className="inline-flex items-center gap-1.5 text-[11.5px]">
                  <span style={{ color: "var(--text-secondary)" }}>
                    {tr("防抖延迟", "Debounce")}
                  </span>
                  <select
                    value={currentDebounceSecs}
                    disabled={savingSchedule || isBusy}
                    onChange={(e) =>
                      void handleScheduleChange(Number(e.target.value), currentPollSecs)
                    }
                    aria-label={tr("修改防抖延迟", "Edit debounce")}
                    className={cn(SETTINGS_SELECT_CLASS, "tabular-nums")}
                  >
                    {debounceOptions.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {tr(opt.zh, opt.en)}
                      </option>
                    ))}
                  </select>
                </label>

                <label className="inline-flex items-center gap-1.5 text-[11.5px]">
                  <span style={{ color: "var(--text-secondary)" }}>
                    {tr("轮询间隔", "Poll")}
                  </span>
                  <select
                    value={currentPollSecs}
                    disabled={savingSchedule || isBusy}
                    onChange={(e) =>
                      void handleScheduleChange(currentDebounceSecs, Number(e.target.value))
                    }
                    aria-label={tr("远端轮询间隔", "Remote poll")}
                    className={cn(SETTINGS_SELECT_CLASS, "tabular-nums")}
                  >
                    {pollOptions.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {tr(opt.zh, opt.en)}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
            </div>
          )}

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
            <SettingsStatTile
              icon={<Database className="h-3.5 w-3.5" />}
              label={tr("可同步记录", "Syncable Records")}
              value={<AnimatedNumber value={activeStats?.totalRecords ?? 0} />}
              sublabel={tr("13 张数据表（不含密钥）", "13 tables (no secrets)")}
            />

            <SettingsStatTile
              icon={<ImageIcon className="h-3.5 w-3.5" />}
              label={tr("媒体附件", "Media Files")}
              value={
                <span className="inline-flex items-baseline gap-1.5">
                  <AnimatedNumber value={activeStats?.mediaFilesCount ?? 0} />
                  <span className="text-[11px] font-normal" style={{ color: "var(--text-muted)" }}>
                    ({formatSyncBytes(activeStats?.mediaTotalBytes ?? 0)})
                  </span>
                </span>
              }
              sublabel={tr("SHA-256 增量去重", "Incremental SHA-256")}
            />

            <SettingsStatTile
              icon={<HardDrive className="h-3.5 w-3.5" />}
              label={tr("最近同步", "Last Sync")}
              value={activeLastSyncAt ? fmtDateTime(activeLastSyncAt) : tr("尚未同步", "Never synced")}
              sublabel={
                activeLastSummary
                  ? tr(
                      "↑{up} ↓{down} 条 · 附件 ↑{mup} ↓{mdown}",
                      "↑{up} ↓{down} records · ↑{mup} ↓{mdown} media",
                      {
                        up: activeLastSummary.pushedRecords,
                        down: activeLastSummary.pulledRecords,
                        mup: activeLastSummary.mediaUploaded,
                        mdown: activeLastSummary.mediaDownloaded,
                      },
                    )
                  : tr("点击「立即同步」开始", "Click Smart Sync to start")
              }
            />
          </div>
        </div>
      )}

      {/* Local Pre-Sync Backups Accordion */}
      {backups.length > 0 && (
        <div
          className="overflow-hidden rounded-xl border"
          style={{
            backgroundColor: "var(--bg-elevated)",
            borderColor: "var(--border-subtle)",
          }}
        >
          <button
            type="button"
            onClick={() => setBackupsOpen((v) => !v)}
            className="flex w-full cursor-pointer items-center justify-between gap-2 px-3.5 py-2.5 text-left text-[12px] transition-colors hover:bg-[var(--bg-hover)]"
          >
            <span
              className="inline-flex items-center gap-2 font-medium"
              style={{ color: "var(--text-secondary)" }}
            >
              <Archive className="h-3.5 w-3.5" style={{ color: "var(--accent)" }} />
              {tr("本地安全备份（{count} 份）", "Local Backups ({count})", {
                count: backups.length,
              })}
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
                  <SettingsButton
                    variant="ghost"
                    size="xs"
                    onClick={() => void openPath(b.path, true)}
                    icon={<FolderOpen className="h-3 w-3" />}
                  >
                    {tr("打开位置", "Reveal")}
                  </SettingsButton>
                </div>
              ))}
            </div>
          </MotionCollapse>
        </div>
      )}

      {/* Error Banner */}
      {lastError && (
        <SettingsNotice
          tone="danger"
          icon={<AlertCircle className="h-4 w-4" />}
          onDismiss={() => setLastError(null)}
          dismissLabel={tr("关闭提示", "Dismiss")}
        >
          {lastError}
        </SettingsNotice>
      )}

      {/* Confirmation Dialogs */}
      <ConfirmDialog
        open={confirmMode === "push"}
        onClose={() => setConfirmMode(null)}
        onConfirm={() => void executeSync("push")}
        danger
        loading={syncingMode === "push"}
        title={
          isWebdav
            ? tr("以本机数据覆盖 WebDAV？", "Overwrite WebDAV with Local Data?")
            : tr("以本机数据覆盖同步目录？", "Overwrite Sync Folder with Local Data?")
        }
        description={
          isWebdav
            ? tr(
                "将以本机数据和附件替换远端 /orion-studio/ 快照，其他设备未合并的修改会被覆盖。本机密钥与密码不会导出。",
                "Replaces the remote /orion-studio/ snapshot with local data and media. Unmerged changes from other devices will be overwritten. Secrets stay local.",
              )
            : tr(
                "将以本机数据和附件替换同步目录中的快照，其他设备未合并的修改会被覆盖。本机密钥与路径不会导出。",
                "Replaces the sync folder snapshot with local data and media. Unmerged changes from other devices will be overwritten. Secrets stay local.",
              )
        }
        confirmText={tr("确认推送覆盖", "Push & Overwrite")}
      />

      <ConfirmDialog
        open={confirmMode === "pull"}
        onClose={() => setConfirmMode(null)}
        onConfirm={() => void executeSync("pull")}
        danger
        loading={syncingMode === "pull"}
        title={
          isWebdav
            ? tr("从 WebDAV 恢复并覆盖本机？", "Restore from WebDAV?")
            : tr("从同步目录恢复并覆盖本机？", "Restore from Sync Folder?")
        }
        description={tr(
          "恢复前会自动备份本机数据（保留最近 5 份），随后以远端快照替换本机记录。本机路径与密钥均保留不变。",
          "Creates an automatic local backup (keeps latest 5) before replacing local records with the remote snapshot. Local paths and secrets are preserved.",
        )}
        confirmText={tr("备份并恢复", "Backup & Restore")}
      />

      <ConfirmDialog
        open={confirmMode === "unlink"}
        onClose={() => setConfirmMode(null)}
        onConfirm={() => void handleConfirmUnlink()}
        danger
        loading={savingFolder}
        title={tr("取消关联同步目录？", "Unlink Sync Folder?")}
        description={tr(
          "将清除目录关联并关闭自动同步，不会删除同步目录或本机数据。",
          "Clears the linked folder and turns off auto-sync without deleting any files or local data.",
        )}
        confirmText={tr("取消关联", "Unlink")}
      />

      <ConfirmDialog
        open={confirmMode === "clear_webdav"}
        onClose={() => setConfirmMode(null)}
        onConfirm={() => void handleConfirmClearWebdav()}
        danger
        loading={savingDav}
        title={tr("断开 WebDAV 连接？", "Disconnect WebDAV?")}
        description={tr(
          "将清除本机保存的 WebDAV 凭据并关闭自动同步，不会删除远端或本机数据。",
          "Clears saved WebDAV credentials and turns off auto-sync without deleting remote or local data.",
        )}
        confirmText={tr("断开连接", "Disconnect")}
      />
    </SettingsCard>
  );
}

export default FolderSyncPanel;
