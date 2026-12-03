import { useCallback, useEffect, useState } from "react";
import {
  AlertCircle,
  Archive,
  ArrowDownToLine,
  ArrowUpFromLine,
  BookOpen,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Cloud,
  Copy,
  Database,
  ExternalLink,
  Eye,
  EyeOff,
  FolderOpen,
  HardDrive,
  Image as ImageIcon,
  KeyRound,
  Link2,
  Loader2,
  LogOut,
  RefreshCw,
  Save,
  ShieldCheck,
  Trash2,
  X,
} from "lucide-react";
import {
  type GDriveBackupInfo,
  type GDriveProgressEvent,
  type GDriveStatus,
  type GDriveSyncMode,
  type GDriveSyncResult,
  formatSyncBytes,
  gdriveCancelConnect,
  gdriveConnect,
  gdriveDisconnect,
  gdriveGetStatus,
  gdriveListBackups,
  gdriveOpenDriveFolder,
  gdriveSaveCredentials,
  gdriveSyncNow,
  listenGDriveAuthStarted,
  listenGDriveSyncProgress,
} from "../../lib/gdrive";
import { isTauriRuntime, openExternalUrl, openPath } from "../../lib/tauri";
import { Badge, ConfirmDialog, cn, getErrorMessage } from "../SharedUi";
import { AnimatedNumber, AnimatedProgressBar, MotionCollapse, PulseDot } from "../Motion";
import { useI18n } from "../I18nContext";
import { useToast } from "../ToastContext";

export interface GoogleDriveSyncPanelProps {
  /** Optional callback triggered after a sync completes (e.g. to refresh Settings page state). */
  onSynced?: (result: GDriveSyncResult) => void;
  className?: string;
}

const GOOGLE_CLOUD_CONSOLE_URL = "https://console.cloud.google.com/apis/credentials";

export function GoogleDriveSyncPanel({ onSynced, className }: GoogleDriveSyncPanelProps) {
  const { tr, fmtDateTime, isEn } = useI18n();
  const toast = useToast();

  const [status, setStatus] = useState<GDriveStatus | null>(null);
  const [backups, setBackups] = useState<GDriveBackupInfo[]>([]);
  const [loading, setLoading] = useState(true);

  // Credentials form state
  const [clientIdInput, setClientIdInput] = useState("");
  const [clientSecretInput, setClientSecretInput] = useState("");
  const [showSecret, setShowSecret] = useState(false);
  const [savingCreds, setSavingCreds] = useState(false);
  const [savingAutoSync, setSavingAutoSync] = useState(false);

  // Guide & Backups accordions
  const [guideOpen, setGuideOpen] = useState(false);
  const [backupsOpen, setBackupsOpen] = useState(false);

  // OAuth flow state
  const [connecting, setConnecting] = useState(false);
  const [pendingAuthUrl, setPendingAuthUrl] = useState<string | null>(null);
  const [copiedAuthUrl, setCopiedAuthUrl] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);

  // Sync execution state
  const [syncingMode, setSyncingMode] = useState<GDriveSyncMode | null>(null);
  const [progress, setProgress] = useState<GDriveProgressEvent | null>(null);
  const [lastError, setLastError] = useState<string | null>(null);

  // Confirmation dialogs
  const [confirmMode, setConfirmMode] = useState<"push" | "pull" | "disconnect" | null>(null);

  const hydrateStatus = useCallback((next: GDriveStatus) => {
    setStatus(next);
    setClientIdInput(next.clientId || "");
  }, []);

  const loadAll = useCallback(async () => {
    if (!isTauriRuntime()) {
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      const [st, bk] = await Promise.all([
        gdriveGetStatus(),
        gdriveListBackups().catch(() => [] as GDriveBackupInfo[]),
      ]);
      hydrateStatus(st);
      setBackups(bk);
      if (!st.configured) {
        setGuideOpen(true);
      }
    } catch (err) {
      setLastError(getErrorMessage(err));
    } finally {
      setLoading(false);
    }
  }, [hydrateStatus]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  // Subscribe to real-time sync progress & OAuth auth-started URL events
  useEffect(() => {
    let disposed = false;
    let unProgress: (() => void) | null = null;
    let unAuth: (() => void) | null = null;

    void (async () => {
      const u1 = await listenGDriveSyncProgress((ev) => {
        setProgress(ev);
      });
      if (disposed) {
        u1();
        return;
      }
      unProgress = u1;

      const u2 = await listenGDriveAuthStarted((ev) => {
        setPendingAuthUrl(ev.authUrl);
      });
      if (disposed) {
        u2();
        return;
      }
      unAuth = u2;
    })();

    return () => {
      disposed = true;
      unProgress?.();
      unAuth?.();
    };
  }, []);

  const handleSaveCredentials = async () => {
    if (!isTauriRuntime()) {
      toast.warning(tr("请在桌面端运行以保存配置", "Desktop app required to save credentials"));
      return;
    }
    const cleanId = clientIdInput.trim();
    if (!cleanId) {
      toast.warning(tr("请填写 Google OAuth Client ID", "Please enter a Google OAuth Client ID"));
      return;
    }
    if (!status?.clientSecretSet && !clientSecretInput.trim()) {
      toast.warning(
        tr("首次配置请填写 Google OAuth Client Secret", "Please enter your Google OAuth Client Secret"),
      );
      return;
    }
    setSavingCreds(true);
    setLastError(null);
    try {
      const updated = await gdriveSaveCredentials({
        clientId: cleanId,
        clientSecret: clientSecretInput.trim() || null,
        autoSync: status?.autoSync ?? false,
      });
      hydrateStatus(updated);
      setClientSecretInput("");
      setShowSecret(false);
      toast.success(
        tr(
          "已加密保存 Google OAuth 凭据（仅存本机）",
          "Google OAuth credentials encrypted and saved locally",
        ),
      );
    } catch (err) {
      const msg = getErrorMessage(err);
      setLastError(msg);
      toast.error(msg, tr("保存凭据失败", "Failed to save credentials"));
    } finally {
      setSavingCreds(false);
    }
  };

  const handleClearSecret = async () => {
    if (!isTauriRuntime()) return;
    setSavingCreds(true);
    try {
      const updated = await gdriveSaveCredentials({
        clientId: clientIdInput.trim(),
        clientSecret: "__CLEAR__",
      });
      hydrateStatus(updated);
      setClientSecretInput("");
      toast.success(tr("已清除本地保存的 Client Secret", "Cleared saved Client Secret"));
    } catch (err) {
      toast.error(getErrorMessage(err), tr("清除失败", "Failed to clear secret"));
    } finally {
      setSavingCreds(false);
    }
  };

  const handleConnect = async () => {
    if (!isTauriRuntime()) {
      toast.warning(tr("请在桌面端执行 Google 授权", "Desktop app required for Google OAuth"));
      return;
    }
    // Auto-save unsaved credential input before connecting
    if (
      clientIdInput.trim() &&
      (clientIdInput.trim() !== (status?.clientId ?? "") || clientSecretInput.trim().length > 0)
    ) {
      try {
        const saved = await gdriveSaveCredentials({
          clientId: clientIdInput.trim(),
          clientSecret: clientSecretInput.trim() || null,
        });
        hydrateStatus(saved);
        setClientSecretInput("");
      } catch (err) {
        toast.error(getErrorMessage(err), tr("保存凭据失败", "Failed to save credentials"));
        return;
      }
    }

    setConnecting(true);
    setPendingAuthUrl(null);
    setLastError(null);
    try {
      const updated = await gdriveConnect();
      hydrateStatus(updated);
      setPendingAuthUrl(null);
      setGuideOpen(false);
      toast.success(
        updated.accountEmail
          ? tr("已成功连接 Google Drive ({email})", "Connected to Google Drive ({email})", {
              email: updated.accountEmail,
            })
          : tr("已成功连接 Google Drive", "Connected to Google Drive"),
      );
    } catch (err) {
      const msg = getErrorMessage(err);
      setLastError(msg);
      if (!msg.includes("取消") && !msg.toLowerCase().includes("cancel")) {
        toast.error(msg, tr("Google Drive 授权失败", "Google Drive authorization failed"));
      }
    } finally {
      setConnecting(false);
      setPendingAuthUrl(null);
    }
  };

  const handleCancelConnect = async () => {
    try {
      await gdriveCancelConnect();
    } catch {
      // ignore cancel race
    }
    setConnecting(false);
    setPendingAuthUrl(null);
  };

  const handleConfirmDisconnect = async () => {
    setDisconnecting(true);
    setLastError(null);
    try {
      const updated = await gdriveDisconnect(false);
      hydrateStatus(updated);
      setConfirmMode(null);
      toast.success(tr("已断开 Google Drive 连接", "Disconnected from Google Drive"));
    } catch (err) {
      toast.error(getErrorMessage(err), tr("断开连接失败", "Failed to disconnect"));
    } finally {
      setDisconnecting(false);
    }
  };

  const executeSync = async (mode: GDriveSyncMode) => {
    if (!isTauriRuntime()) return;
    setConfirmMode(null);
    setSyncingMode(mode);
    setLastError(null);
    setProgress({
      stage: "auth",
      message: tr("正在连接 Google Drive...", "Connecting to Google Drive..."),
      current: 0,
      total: 5,
    });

    try {
      const result = await gdriveSyncNow(mode);
      const [freshStatus, freshBackups] = await Promise.all([
        gdriveGetStatus(),
        gdriveListBackups().catch(() => [] as GDriveBackupInfo[]),
      ]);
      hydrateStatus(freshStatus);
      setBackups(freshBackups);

      // Notify rest of app if local DB may have changed
      if (mode === "pull" || result.pulledRecords > 0 || result.deletedLocally > 0) {
        window.dispatchEvent(new Event("orion:settings-updated"));
        window.dispatchEvent(new Event("orion:research-lines-updated"));
        window.dispatchEvent(new Event("orion:gdrive-synced"));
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
      toast.error(msg, tr("Google Drive 同步失败", "Google Drive sync failed"));
    } finally {
      setSyncingMode(null);
      window.setTimeout(() => {
        setProgress((prev) => (prev?.stage === "done" ? null : prev));
      }, 4500);
    }
  };

  const handleToggleAutoSync = async (enabled: boolean) => {
    if (!isTauriRuntime() || !status) return;
    setSavingAutoSync(true);
    try {
      const updated = await gdriveSaveCredentials({
        clientId: status.clientId || clientIdInput.trim(),
        autoSync: enabled,
      });
      hydrateStatus(updated);
      toast.success(
        enabled
          ? tr("已开启启动时自动同步 Google Drive", "Auto-sync on startup enabled")
          : tr("已关闭启动时自动同步", "Auto-sync on startup disabled"),
      );
    } catch (err) {
      toast.error(getErrorMessage(err), tr("更新失败", "Failed to update setting"));
    } finally {
      setSavingAutoSync(false);
    }
  };

  const handleOpenDriveFolder = async () => {
    try {
      await gdriveOpenDriveFolder();
    } catch (err) {
      toast.error(getErrorMessage(err), tr("打开 Google Drive 目录失败", "Failed to open Drive folder"));
    }
  };

  const handleCopyAuthUrl = async () => {
    if (!pendingAuthUrl) return;
    try {
      await navigator.clipboard.writeText(pendingAuthUrl);
      setCopiedAuthUrl(true);
      window.setTimeout(() => setCopiedAuthUrl(false), 1800);
    } catch {
      // ignore clipboard errors
    }
  };

  const progressPct =
    progress && progress.total > 0
      ? Math.min(100, Math.max(8, Math.round((progress.current / progress.total) * 100)))
      : 0;

  const isBusy = Boolean(syncingMode) || connecting || disconnecting;
  const lastSummary = status?.lastSyncSummary ?? null;

  return (
    <section className={cn("orion-card p-5", className)}>
      {/* Header & Connection Status */}
      <div className="mb-4 flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <Cloud className="h-4 w-4 shrink-0" style={{ color: "var(--accent)" }} />
            <h2
              className="text-[15px] font-semibold"
              style={{ color: "var(--text-primary)" }}
            >
              {tr("Google Drive 跨端云同步", "Google Drive Cross-Platform Sync")}
            </h2>
            {loading ? (
              <Badge variant="muted" size="xs">
                {tr("加载中...", "Loading...")}
              </Badge>
            ) : status?.connected ? (
              <Badge variant="emerald" size="xs" dot>
                {tr("已连接", "Connected")}
              </Badge>
            ) : status?.configured ? (
              <Badge variant="amber" size="xs" dot>
                {tr("未登录", "Not Connected")}
              </Badge>
            ) : (
              <Badge variant="muted" size="xs">
                {tr("未配置", "Not Configured")}
              </Badge>
            )}
            {status?.connected && status.accountEmail && (
              <Badge variant="accent" size="xs" className="font-mono">
                {status.accountEmail}
              </Badge>
            )}
            {syncingMode && <PulseDot color="var(--accent)" size={6} />}
          </div>
          <p className="text-[12px]" style={{ color: "var(--text-secondary)" }}>
            {tr(
              "在 Windows 与 macOS 之间同步所有研究数据与附件（实验随手记图片、记账凭证、灵感截图、学者头像），数据存放于您个人 Google Drive 的可见目录「Orion Studio Sync」。",
              "Sync all research records and attachments (lab note images, expense receipts, idea clips, scholar avatars) across Windows & macOS inside your visible Google Drive folder \"Orion Studio Sync\".",
            )}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {status?.connected && (
            <button
              type="button"
              onClick={() => void handleOpenDriveFolder()}
              className="orion-btn-secondary px-2.5 py-1.5 text-[12px]"
            >
              <ExternalLink className="h-3.5 w-3.5" />
              {tr("打开云端目录", "Open Drive Folder")}
            </button>
          )}
          <button
            type="button"
            disabled={loading || isBusy}
            onClick={() => void loadAll()}
            title={tr("刷新状态", "Refresh status")}
            className="orion-btn-secondary px-2.5 py-1.5 text-[12px]"
          >
            <RefreshCw className={cn("h-3.5 w-3.5", loading && "animate-spin")} />
            {tr("刷新", "Refresh")}
          </button>
        </div>
      </div>

      {/* Collapsible 3-Minute OAuth Setup Guide */}
      <div
        className="mb-4 overflow-hidden rounded-xl border"
        style={{
          backgroundColor: "var(--bg-elevated)",
          borderColor: "var(--border-subtle)",
        }}
      >
        <button
          type="button"
          onClick={() => setGuideOpen((v) => !v)}
          className="flex w-full cursor-pointer items-center justify-between gap-2 px-3.5 py-2.5 text-left transition-colors hover:bg-[var(--bg-hover)]"
        >
          <div className="flex items-center gap-2">
            <BookOpen className="h-3.5 w-3.5 shrink-0" style={{ color: "var(--accent)" }} />
            <span className="text-[12.5px] font-medium" style={{ color: "var(--text-primary)" }}>
              {tr(
                "如何获取 Google OAuth Client ID & Secret（3 分钟配置指南）",
                "How to get Google OAuth Client ID & Secret (3-Min Setup Guide)",
              )}
            </span>
          </div>
          <div className="flex items-center gap-2">
            <Badge variant="default" size="xs" className="font-mono">
              drive.file
            </Badge>
            {guideOpen ? (
              <ChevronUp className="h-4 w-4" style={{ color: "var(--text-muted)" }} />
            ) : (
              <ChevronDown className="h-4 w-4" style={{ color: "var(--text-muted)" }} />
            )}
          </div>
        </button>

        <MotionCollapse open={guideOpen}>
          <div
            className="space-y-2.5 border-t px-4 py-3.5 text-[12px] leading-relaxed"
            style={{
              borderColor: "var(--border-subtle)",
              color: "var(--text-secondary)",
            }}
          >
            <ol className="list-decimal space-y-1.5 pl-4">
              <li>
                {tr(
                  "打开 Google Cloud Console 并新建一个项目（例如命名为 Orion Studio Sync）。",
                  "Open Google Cloud Console and create a new project (e.g., Orion Studio Sync).",
                )}
              </li>
              <li>
                {tr(
                  "在左侧菜单进入「API 和服务 → 库」，搜索并启用 Google Drive API。",
                  "Go to APIs & Services → Library, search for and enable the Google Drive API.",
                )}
              </li>
              <li>
                {tr(
                  "进入「OAuth 同意屏幕（OAuth consent screen）」，用户类型选择「外部（External）」，填写应用名称（Orion Studio）与联系邮箱。",
                  "Open OAuth consent screen, choose External user type, and enter an App name (Orion Studio) and email.",
                )}
              </li>
              <li>
                <strong style={{ color: "var(--text-primary)" }}>
                  {tr("重要：", "Important: ")}
                </strong>
                {tr(
                  "在「测试用户（Test users）」中添加您自己的 Google 邮箱账号（应用处于测试状态时必须添加，否则登录会提示 403）。",
                  "Under Test users, add your own Gmail address (required while the app is in Testing mode to avoid 403 access_denied).",
                )}
              </li>
              <li>
                {tr(
                  "进入「凭据（Credentials）→ 创建凭据 → OAuth 客户端 ID」，应用类型选择「桌面应用（Desktop app）」（无需手填重定向 URI）。",
                  "Go to Credentials → Create Credentials → OAuth client ID, and choose Application type: Desktop app (no manual redirect URI needed).",
                )}
              </li>
              <li>
                {tr(
                  "复制生成的 Client ID 与 Client Secret 粘贴到下方表单并点击「保存凭据」，然后点击「连接 Google Drive」完成授权。",
                  "Copy the generated Client ID and Client Secret into the form below, click Save Credentials, then click Connect Google Drive.",
                )}
              </li>
            </ol>

            <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
              <span className="text-[11px]" style={{ color: "var(--text-muted)" }}>
                {tr(
                  "最小权限原则：仅申请 drive.file 权限，Orion Studio 仅能访问自己创建的「Orion Studio Sync」目录，无法读取您网盘中的其他文件。",
                  "Minimal scope: drive.file only grants access to files created by Orion Studio inside \"Orion Studio Sync\" — other Drive files remain private.",
                )}
              </span>
              <button
                type="button"
                onClick={() => void openExternalUrl(GOOGLE_CLOUD_CONSOLE_URL)}
                className="orion-btn-secondary shrink-0 px-2.5 py-1 text-[11.5px]"
              >
                <ExternalLink className="h-3 w-3" />
                {tr("打开 Google Cloud Console", "Open Google Cloud Console")}
              </button>
            </div>
          </div>
        </MotionCollapse>
      </div>

      {/* Local Encrypted Credentials Form */}
      <div
        className="mb-4 space-y-3 rounded-xl border p-4"
        style={{
          backgroundColor: "var(--bg-elevated)",
          borderColor: "var(--border-subtle)",
        }}
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 text-[12.5px] font-semibold" style={{ color: "var(--text-primary)" }}>
            <KeyRound className="h-3.5 w-3.5" style={{ color: "var(--accent)" }} />
            {tr("OAuth 桌面端应用凭据", "OAuth Desktop App Credentials")}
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
              "本机 ChaCha20 加密存储 · 永不上传云端",
              "Encrypted locally · Never uploaded",
            )}
          </span>
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div>
            <label
              className="mb-1 block text-[11.5px] font-medium"
              style={{ color: "var(--text-secondary)" }}
            >
              Client ID
            </label>
            <input
              type="text"
              value={clientIdInput}
              onChange={(e) => setClientIdInput(e.target.value)}
              disabled={isBusy}
              placeholder="1234567890-xxxx.apps.googleusercontent.com"
              className="orion-input w-full px-3 py-1.5 font-mono text-[12px]"
            />
          </div>

          <div>
            <div className="mb-1 flex items-center justify-between gap-2">
              <label
                className="text-[11.5px] font-medium"
                style={{ color: "var(--text-secondary)" }}
              >
                Client Secret
              </label>
              {status?.clientSecretSet && (
                <div className="flex items-center gap-1.5">
                  <Badge variant="emerald" size="xs">
                    {tr("已加密保存", "Saved")}
                  </Badge>
                  <button
                    type="button"
                    disabled={savingCreds || isBusy}
                    onClick={() => void handleClearSecret()}
                    className="inline-flex cursor-pointer items-center gap-0.5 text-[11px] hover:underline"
                    style={{ color: "var(--text-muted)" }}
                  >
                    <Trash2 className="h-2.5 w-2.5" />
                    {tr("清除", "Clear")}
                  </button>
                </div>
              )}
            </div>
            <div className="relative">
              <input
                type={showSecret ? "text" : "password"}
                value={clientSecretInput}
                onChange={(e) => setClientSecretInput(e.target.value)}
                disabled={isBusy}
                placeholder={
                  status?.clientSecretSet
                    ? tr("已加密保存，留空保持不变", "Encrypted — leave blank to keep")
                    : "GOCSPX-..."
                }
                className="orion-input w-full py-1.5 pr-9 pl-3 font-mono text-[12px]"
              />
              <button
                type="button"
                onClick={() => setShowSecret((v) => !v)}
                aria-label={showSecret ? tr("隐藏密钥", "Hide secret") : tr("显示密钥", "Show secret")}
                className="absolute top-1/2 right-2 -translate-y-1/2 rounded p-1 transition-colors hover:bg-[var(--bg-hover)]"
                style={{ color: "var(--text-muted)" }}
              >
                {showSecret ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
              </button>
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={savingCreds || isBusy}
              onClick={() => void handleSaveCredentials()}
              className="orion-btn-secondary px-3 py-1.5 text-[12px]"
            >
              {savingCreds ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Save className="h-3.5 w-3.5" />
              )}
              {tr("保存凭据", "Save Credentials")}
            </button>

            {!connecting ? (
              <button
                type="button"
                disabled={isBusy || (!status?.configured && (!clientIdInput.trim() || !clientSecretInput.trim()))}
                onClick={() => void handleConnect()}
                className="orion-btn-primary px-3.5 py-1.5 text-[12px]"
              >
                <Link2 className="h-3.5 w-3.5" />
                {status?.connected
                  ? tr("重新授权 Google", "Reconnect Google")
                  : tr("连接 Google Drive", "Connect Google Drive")}
              </button>
            ) : (
              <button
                type="button"
                onClick={() => void handleCancelConnect()}
                className="orion-btn-danger px-3 py-1.5 text-[12px]"
              >
                <X className="h-3.5 w-3.5" />
                {tr("取消授权", "Cancel Auth")}
              </button>
            )}
          </div>

          {status?.connected && (
            <button
              type="button"
              disabled={isBusy}
              onClick={() => setConfirmMode("disconnect")}
              className="orion-btn-ghost px-2.5 py-1.5 text-[12px] hover:text-[var(--danger)]"
            >
              <LogOut className="h-3.5 w-3.5" />
              {tr("断开连接", "Disconnect")}
            </button>
          )}
        </div>

        {/* In-progress OAuth browser hint + fallback copyable URL */}
        {connecting && (
          <div
            className="flex flex-col gap-2 rounded-lg border px-3 py-2.5 text-[11.5px]"
            style={{
              backgroundColor: "var(--accent-soft)",
              borderColor: "var(--accent-border)",
              color: "var(--text-primary)",
            }}
          >
            <div className="flex items-center gap-2">
              <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" style={{ color: "var(--accent)" }} />
              <span>
                {tr(
                  "正在等待浏览器完成 Google 账号授权（本地 Loopback 回调，最长等待 3 分钟）...",
                  "Waiting for Google sign-in in your browser (local loopback callback, up to 3 min)...",
                )}
              </span>
            </div>
            {pendingAuthUrl && (
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => void openExternalUrl(pendingAuthUrl)}
                  className="orion-btn-secondary px-2 py-1 text-[11px]"
                >
                  <ExternalLink className="h-3 w-3" />
                  {tr("再次打开浏览器", "Open Browser Again")}
                </button>
                <button
                  type="button"
                  onClick={() => void handleCopyAuthUrl()}
                  className="orion-btn-secondary px-2 py-1 text-[11px]"
                >
                  {copiedAuthUrl ? (
                    <Check className="h-3 w-3" style={{ color: "var(--emerald)" }} />
                  ) : (
                    <Copy className="h-3 w-3" />
                  )}
                  {copiedAuthUrl
                    ? tr("已复制授权链接", "Copied Auth URL")
                    : tr("复制授权链接", "Copy Auth URL")}
                </button>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Sync Controls & Stats (always visible once configured, primary actions active when connected) */}
      {status?.connected && (
        <div className="space-y-3.5">
          {/* Primary & Secondary Sync Actions */}
          <div className="flex flex-wrap items-center justify-between gap-2.5">
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                data-ripple="true"
                disabled={isBusy}
                onClick={() => void executeSync("smart_merge")}
                className="orion-btn-primary px-4 py-2 text-[12.5px] font-semibold"
              >
                {syncingMode === "smart_merge" ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <RefreshCw className="h-3.5 w-3.5" />
                )}
                {tr("立即双向同步", "Smart Sync Now")}
              </button>

              <button
                type="button"
                disabled={isBusy}
                onClick={() => setConfirmMode("push")}
                className="orion-btn-secondary px-3 py-2 text-[12px]"
              >
                {syncingMode === "push" ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <ArrowUpFromLine className="h-3.5 w-3.5" />
                )}
                {tr("仅推送至云端 (Push)", "Push Local → Cloud")}
              </button>

              <button
                type="button"
                disabled={isBusy}
                onClick={() => setConfirmMode("pull")}
                className="orion-btn-secondary px-3 py-2 text-[12px]"
              >
                {syncingMode === "pull" ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <ArrowDownToLine className="h-3.5 w-3.5" />
                )}
                {tr("从云端恢复 (Pull)", "Pull Cloud → Local")}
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
                <span className="inline-flex items-center gap-1.5 font-medium" style={{ color: "var(--text-primary)" }}>
                  {progress.stage === "done" ? (
                    <CheckCircle2 className="h-3.5 w-3.5 shrink-0" style={{ color: "var(--emerald)" }} />
                  ) : (
                    <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" style={{ color: "var(--accent)" }} />
                  )}
                  <span>{progress.message}</span>
                </span>
                <span className="font-mono text-[11px] tabular-nums" style={{ color: "var(--text-muted)" }}>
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

          {/* Local Syncable Data Stats & Last Sync Summary */}
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
            <div
              className="rounded-xl border px-3.5 py-2.5"
              style={{
                backgroundColor: "var(--bg-elevated)",
                borderColor: "var(--border-subtle)",
              }}
            >
              <div className="flex items-center gap-1.5 text-[11px]" style={{ color: "var(--text-muted)" }}>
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
              <div className="flex items-center gap-1.5 text-[11px]" style={{ color: "var(--text-muted)" }}>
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
              <div className="flex items-center gap-1.5 text-[11px]" style={{ color: "var(--text-muted)" }}>
                <HardDrive className="h-3.5 w-3.5" />
                {tr("最近一次同步", "Last Sync")}
              </div>
              <div
                className="mt-1 truncate text-[13px] font-semibold tabular-nums"
                style={{ color: "var(--text-primary)" }}
              >
                {status.lastSyncAt
                  ? fmtDateTime(status.lastSyncAt)
                  : tr("尚未同步", "Never synced")}
              </div>
              <div className="mt-0.5 truncate text-[10.5px]" style={{ color: "var(--text-muted)" }}>
                {lastSummary
                  ? tr(
                      "上传 {up} / 拉取 {down} · 附件 ↑{mup} ↓{mdown}",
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
                className="flex w-full cursor-pointer items-center justify-between gap-2 px-3.5 py-2 text-left text-[12px] transition-colors hover:bg-[var(--bg-hover)]"
              >
                <span className="inline-flex items-center gap-2 font-medium" style={{ color: "var(--text-secondary)" }}>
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
                        <div className="text-[10.5px] tabular-nums" style={{ color: "var(--text-muted)" }}>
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

      {/* Confirm Dialogs for Destructive / Overwrite Actions */}
      <ConfirmDialog
        open={confirmMode === "push"}
        onClose={() => setConfirmMode(null)}
        onConfirm={() => void executeSync("push")}
        danger
        loading={syncingMode === "push"}
        title={tr("确认以本地数据覆盖云端？", "Overwrite Cloud with Local Data?")}
        description={tr(
          "将把当前设备的 13 张业务表与附件全量推送至 Google Drive「Orion Studio Sync」，替换云端旧快照。其他设备尚未同步的云端修改将被覆盖。本地 API Key 与路径设置不会被上传。",
          "This will replace the cloud snapshot in \"Orion Studio Sync\" with this device's data and media. Unsynced cloud changes from other devices will be overwritten. Local API keys and machine paths are never uploaded.",
        )}
        confirmText={tr("确认推送覆盖", "Push & Overwrite Cloud")}
      />

      <ConfirmDialog
        open={confirmMode === "pull"}
        onClose={() => setConfirmMode(null)}
        onConfirm={() => void executeSync("pull")}
        danger
        loading={syncingMode === "pull"}
        title={tr("确认从云端恢复并覆盖本地？", "Restore Cloud Snapshot to This Device?")}
        description={tr(
          "系统会先自动在本地 backups/ 目录创建完整的同步前安全备份（保留最近 5 份），随后以云端数据替换本地记录并下载缺失附件。本机 Zotero/CLI 路径与 API Key 均会保留不受影响。",
          "An automatic local safety backup (VACUUM INTO backups/, keeping the latest 5) will be created first. Local records will then be replaced with the cloud snapshot and missing media downloaded. Machine-local paths and API keys are preserved.",
        )}
        confirmText={tr("备份并从云端恢复", "Backup & Restore from Cloud")}
      />

      <ConfirmDialog
        open={confirmMode === "disconnect"}
        onClose={() => setConfirmMode(null)}
        onConfirm={() => void handleConfirmDisconnect()}
        danger
        loading={disconnecting}
        title={tr("确认断开 Google Drive 连接？", "Disconnect Google Drive?")}
        description={tr(
          "将撤销并清除本机保存的 Google OAuth Token，但会保留您已填写的 Client ID / Client Secret 以及云端已同步的文件，随时可重新连接。",
          "This revokes and clears local OAuth tokens while keeping your saved Client ID / Client Secret and existing cloud files intact so you can reconnect anytime.",
        )}
        confirmText={tr("确认断开", "Disconnect")}
      />
    </section>
  );
}

export default GoogleDriveSyncPanel;
