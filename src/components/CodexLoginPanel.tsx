import { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertCircle,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  ExternalLink,
  Globe,
  KeyRound,
  Loader2,
  LogOut,
  RefreshCw,
  ShieldCheck,
  Smartphone,
  Terminal,
  X,
} from "lucide-react";
import type { CodexAuthEvent, CodexLoginMode, CodexStatus } from "../types/orion";
import {
  codexGetStatus,
  codexLoginCancel,
  codexLoginStart,
  codexLoginWithApiKey,
  codexLogout,
  isTauriRuntime,
  listenCodexAuthDone,
  listenCodexAuthEvent,
  openExternalUrl,
} from "../lib/tauri";
import { Badge, cn, getErrorMessage } from "./SharedUi";
import { MotionCollapse } from "./Motion";
import { useToast } from "./ToastContext";
import { useI18n } from "./I18nContext";

export interface CodexLoginPanelProps {
  status: CodexStatus | null;
  onStatusChange?: (status: CodexStatus) => void;
  onSwitchToCustomApi?: () => void;
  compact?: boolean;
  className?: string;
}

const AUTH_MODE_META: Record<
  string,
  { labelZh: string; labelEn: string; variant: "emerald" | "accent" | "amber" | "muted" }
> = {
  chatgpt: {
    labelZh: "ChatGPT OAuth 已登录",
    labelEn: "ChatGPT OAuth Signed In",
    variant: "emerald",
  },
  api_key: {
    labelZh: "API Key 已登录",
    labelEn: "API Key Signed In",
    variant: "accent",
  },
  none: { labelZh: "未登录认证", labelEn: "Not Signed In", variant: "amber" },
};

const INSTALL_CMD = "npm install -g @openai/codex";

export function CodexLoginPanel({
  status: externalStatus,
  onStatusChange,
  onSwitchToCustomApi,
  compact = false,
  className,
}: CodexLoginPanelProps) {
  const toast = useToast();
  const { tr } = useI18n();

  const [internalStatus, setInternalStatus] = useState<CodexStatus | null>(externalStatus);
  const status = externalStatus ?? internalStatus;

  const [checking, setChecking] = useState(false);
  const [loggingInMode, setLoggingInMode] = useState<CodexLoginMode | null>(null);
  const [authStageMessage, setAuthStageMessage] = useState<string>("");
  const [verificationUrl, setVerificationUrl] = useState<string | null>(null);
  const [userCode, setUserCode] = useState<string | null>(null);
  const [authError, setAuthError] = useState<string | null>(null);

  const [copiedCode, setCopiedCode] = useState(false);
  const [copiedInstallCmd, setCopiedInstallCmd] = useState(false);

  const [apiKeyOpen, setApiKeyOpen] = useState(false);
  const [apiKeyInput, setApiKeyInput] = useState("");
  const [submittingApiKey, setSubmittingApiKey] = useState(false);
  const [loggingOut, setLoggingOut] = useState(false);

  const activeLoginIdRef = useRef<string | null>(null);
  const initiatedHereRef = useRef<boolean>(false);

  useEffect(() => {
    if (externalStatus !== undefined) {
      setInternalStatus(externalStatus);
    }
  }, [externalStatus]);

  const applyStatus = useCallback(
    (next: CodexStatus) => {
      setInternalStatus(next);
      onStatusChange?.(next);
    },
    [onStatusChange],
  );

  const handleRefreshStatus = useCallback(async () => {
    if (!isTauriRuntime()) return;
    setChecking(true);
    try {
      const fresh = await codexGetStatus();
      applyStatus(fresh);
    } catch (err) {
      toast.error(getErrorMessage(err), tr("检测 Codex 状态失败", "Failed to check Codex status"));
    } finally {
      setChecking(false);
    }
  }, [applyStatus, toast, tr]);

  useEffect(() => {
    if (externalStatus === null && isTauriRuntime()) {
      void handleRefreshStatus();
    }
  }, [externalStatus, handleRefreshStatus]);

  // Subscribe to codex:auth-event and codex:auth-done
  useEffect(() => {
    let disposed = false;
    let unEv: (() => void) | null = null;
    let unDone: (() => void) | null = null;

    const matchesLogin = (loginId: string) => {
      if (activeLoginIdRef.current && loginId === activeLoginIdRef.current) return true;
      if (initiatedHereRef.current && !activeLoginIdRef.current) return true;
      return false;
    };

    void (async () => {
      const u1 = await listenCodexAuthEvent((ev: CodexAuthEvent) => {
        if (!matchesLogin(ev.loginId)) return;
        if (!activeLoginIdRef.current && ev.loginId) {
          activeLoginIdRef.current = ev.loginId;
        }
        if (ev.message) {
          setAuthStageMessage(ev.message);
        }
        if (ev.verificationUrl) {
          setVerificationUrl(ev.verificationUrl);
        }
        if (ev.userCode) {
          setUserCode(ev.userCode);
        }
        if (ev.stage === "cancelled") {
          setLoggingInMode(null);
          activeLoginIdRef.current = null;
          initiatedHereRef.current = false;
        }
      });
      if (disposed) {
        u1();
        return;
      }
      unEv = u1;

      const u2 = await listenCodexAuthDone((payload) => {
        const wasMine = matchesLogin(payload.loginId);
        // Always update status when any Codex login finishes
        applyStatus(payload.status);
        window.dispatchEvent(new Event("orion:ai-updated"));

        if (!wasMine) return;
        setLoggingInMode(null);
        activeLoginIdRef.current = null;
        initiatedHereRef.current = false;
        setVerificationUrl(null);
        setUserCode(null);
        setAuthStageMessage("");

        if (payload.success) {
          setAuthError(null);
          toast.success(
            payload.message || tr("ChatGPT / Codex 登录成功", "Signed in to ChatGPT / Codex"),
          );
        } else {
          setAuthError(payload.message || tr("Codex 登录未完成", "Codex sign-in did not complete"));
          toast.error(payload.message || tr("Codex 登录失败", "Codex sign-in failed"));
        }
      });
      if (disposed) {
        u2();
        return;
      }
      unDone = u2;
    })();

    return () => {
      disposed = true;
      unEv?.();
      unDone?.();
    };
  }, [applyStatus, toast, tr]);

  const handleStartLogin = async (mode: CodexLoginMode) => {
    if (!isTauriRuntime()) {
      toast.warning(
        tr(
          "请在桌面端运行以完成 ChatGPT / Codex 登录",
          "Run in the desktop app to sign in with ChatGPT / Codex",
        ),
      );
      return;
    }
    setAuthError(null);
    setVerificationUrl(null);
    setUserCode(null);
    setLoggingInMode(mode);
    initiatedHereRef.current = true;
    activeLoginIdRef.current = null;
    setAuthStageMessage(
      mode === "browser"
        ? tr(
            "正在启动本地 OAuth 回调并打开系统浏览器...",
            "Starting local OAuth callback and opening your browser...",
          )
        : tr("正在向 OpenAI 请求设备登录码...", "Requesting a device sign-in code from OpenAI..."),
    );

    try {
      const handle = await codexLoginStart(mode);
      activeLoginIdRef.current = handle.loginId;
    } catch (err) {
      setLoggingInMode(null);
      initiatedHereRef.current = false;
      activeLoginIdRef.current = null;
      const msg = getErrorMessage(err);
      setAuthError(msg);
      toast.error(msg, tr("启动 Codex 登录失败", "Failed to start Codex sign-in"));
    }
  };

  const handleCancelLogin = async () => {
    try {
      await codexLoginCancel();
    } catch {
      // ignore cancel race
    }
    setLoggingInMode(null);
    activeLoginIdRef.current = null;
    initiatedHereRef.current = false;
    setVerificationUrl(null);
    setUserCode(null);
    setAuthStageMessage("");
    toast.info(tr("已取消本次登录流程", "Sign-in cancelled"));
  };

  const handleApiKeyLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    const key = apiKeyInput.trim();
    if (!key) return;
    if (!isTauriRuntime()) {
      toast.warning(tr("请在桌面端运行", "Desktop app required"));
      return;
    }
    setSubmittingApiKey(true);
    setAuthError(null);
    try {
      const next = await codexLoginWithApiKey(key);
      applyStatus(next);
      setApiKeyInput("");
      setApiKeyOpen(false);
      window.dispatchEvent(new Event("orion:ai-updated"));
      if (next.authenticated) {
        toast.success(
          tr("已使用 OpenAI API Key 登录 Codex CLI", "Signed in to Codex CLI with OpenAI API key"),
        );
      } else {
        toast.warning(
          next.authSummary ||
            tr("登录完成，但认证状态尚未就绪", "Sign-in finished, but authentication is not ready"),
        );
      }
    } catch (err) {
      const msg = getErrorMessage(err);
      setAuthError(msg);
      toast.error(msg, tr("API Key 登录失败", "API key sign-in failed"));
    } finally {
      setSubmittingApiKey(false);
    }
  };

  const handleLogout = async () => {
    if (!isTauriRuntime()) return;
    setLoggingOut(true);
    setAuthError(null);
    try {
      const next = await codexLogout();
      applyStatus(next);
      window.dispatchEvent(new Event("orion:ai-updated"));
      toast.success(tr("已退出 Codex 登录", "Signed out of Codex"));
    } catch (err) {
      toast.error(getErrorMessage(err), tr("退出登录失败", "Sign-out failed"));
    } finally {
      setLoggingOut(false);
    }
  };

  const copyText = async (text: string, which: "code" | "install") => {
    try {
      await navigator.clipboard.writeText(text);
      if (which === "code") {
        setCopiedCode(true);
        window.setTimeout(() => setCopiedCode(false), 1800);
      } else {
        setCopiedInstallCmd(true);
        window.setTimeout(() => setCopiedInstallCmd(false), 1800);
      }
      toast.success(
        which === "code"
          ? tr("已复制设备码", "Device code copied")
          : tr("已复制安装命令", "Install command copied"),
      );
    } catch {
      toast.error(tr("复制到剪贴板失败", "Failed to copy to clipboard"));
    }
  };

  const authModeKey = status?.authenticated
    ? status.authMode === "api_key"
      ? "api_key"
      : "chatgpt"
    : "none";
  const authBadge = AUTH_MODE_META[authModeKey] ?? AUTH_MODE_META.none;
  const isLoggingIn = loggingInMode !== null;

  return (
    <div
      className={cn(
        "space-y-3 rounded-xl border",
        compact ? "p-3.5" : "p-4",
        className,
      )}
      style={{
        backgroundColor: "var(--bg-elevated)",
        borderColor: "var(--border-subtle)",
      }}
    >
      {/* Top Status Row */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <Badge
            variant={status ? (status.binaryExists ? "emerald" : "danger") : "muted"}
            size="sm"
            dot
          >
            <Terminal className="h-3 w-3" />
            {status
              ? status.binaryExists
                ? status.version || tr("已检测到 Codex CLI", "Codex CLI detected")
                : tr("未检测到 Codex CLI", "Codex CLI not found")
              : tr("正在检测 Codex CLI...", "Checking Codex CLI...")}
          </Badge>

          {status?.binaryExists && (
            <Badge variant={authBadge.variant} size="sm">
              <ShieldCheck className="h-3 w-3" />
              {tr(authBadge.labelZh, authBadge.labelEn)}
            </Badge>
          )}
        </div>

        <div className="flex items-center gap-1.5">
          <button
            type="button"
            disabled={checking || isLoggingIn}
            onClick={() => void handleRefreshStatus()}
            title={tr("重新检测 Codex CLI 与登录状态", "Re-check Codex CLI and sign-in status")}
            className="orion-btn-ghost px-2 py-1 text-[11.5px]"
          >
            <RefreshCw className={cn("h-3 w-3", checking && "animate-spin")} />
            {tr("刷新状态", "Refresh")}
          </button>

          {status?.binaryExists && status.authenticated && !isLoggingIn && (
            <button
              type="button"
              disabled={loggingOut}
              onClick={() => void handleLogout()}
              className="orion-btn-danger px-2.5 py-1 text-[11.5px]"
            >
              {loggingOut ? (
                <Loader2 className="h-3 w-3 animate-spin" />
              ) : (
                <LogOut className="h-3 w-3" />
              )}
              {tr("退出登录", "Sign Out")}
            </button>
          )}
        </div>
      </div>

      {/* Auth Summary */}
      {status?.authSummary && status.binaryExists && (
        <p className="text-[11.5px]" style={{ color: "var(--text-muted)" }}>
          {status.authSummary}
        </p>
      )}

      {/* Missing Codex Binary Guidance */}
      <MotionCollapse open={Boolean(status && !status.binaryExists)}>
        <div
          className="space-y-3 rounded-xl border p-3.5"
          style={{
            backgroundColor: "var(--bg-surface)",
            borderColor: "var(--amber-border)",
          }}
        >
          <div className="flex items-start gap-2 text-[12px]" style={{ color: "var(--amber)" }}>
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
            <div>
              <div className="font-semibold">
                {tr("未检测到本机 Codex CLI", "Local Codex CLI not found")}
              </div>
              <p className="mt-0.5 text-[11.5px]" style={{ color: "var(--text-secondary)" }}>
                {tr(
                  "安装 Codex CLI（需 Node.js 18+）或切换为「自定义 API」。",
                  "Install Codex CLI (requires Node.js 18+) or switch to Custom API.",
                )}
              </p>
            </div>
          </div>

          <div
            className="flex items-center justify-between gap-2 rounded-lg border px-3 py-2 font-mono text-[12px]"
            style={{
              backgroundColor: "var(--bg-input)",
              borderColor: "var(--border-subtle)",
              color: "var(--text-primary)",
            }}
          >
            <code className="truncate">{INSTALL_CMD}</code>
            <button
              type="button"
              onClick={() => void copyText(INSTALL_CMD, "install")}
              className="orion-btn-secondary shrink-0 px-2 py-1 text-[11px]"
            >
              {copiedInstallCmd ? (
                <>
                  <Check className="h-3 w-3" style={{ color: "var(--emerald)" }} />
                  {tr("已复制", "Copied")}
                </>
              ) : (
                <>
                  <Copy className="h-3 w-3" />
                  {tr("复制命令", "Copy")}
                </>
              )}
            </button>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => void openExternalUrl("https://github.com/openai/codex")}
              className="orion-btn-secondary px-2.5 py-1.5 text-[12px]"
            >
              <ExternalLink className="h-3.5 w-3.5" />
              {tr("安装文档", "Install Docs")}
            </button>
            {onSwitchToCustomApi && (
              <button
                type="button"
                onClick={onSwitchToCustomApi}
                className="orion-btn-primary px-3 py-1.5 text-[12px]"
              >
                <Globe className="h-3.5 w-3.5" />
                {tr("一键切换至自定义 API 模式", "Switch to Custom API")}
              </button>
            )}
          </div>
        </div>
      </MotionCollapse>

      {/* Active Login Progress (Browser OAuth or Device Code Flow) */}
      <MotionCollapse open={isLoggingIn}>
        <div
          className="space-y-3 rounded-xl border p-3.5"
          style={{
            backgroundColor: "var(--bg-surface)",
            borderColor: "var(--accent-border)",
          }}
        >
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-[12.5px] font-medium" style={{ color: "var(--accent)" }}>
              <Loader2 className="h-4 w-4 animate-spin shrink-0" />
              <span>
                {loggingInMode === "device"
                  ? tr("设备码登录等待授权中...", "Waiting for device authorization...")
                  : tr("浏览器 ChatGPT OAuth 登录中...", "Signing in via browser OAuth...")}
              </span>
            </div>
            <button
              type="button"
              onClick={() => void handleCancelLogin()}
              className="orion-btn-secondary px-2.5 py-1 text-[11.5px]"
            >
              <X className="h-3 w-3" />
              {tr("取消登录", "Cancel")}
            </button>
          </div>

          {authStageMessage && (
            <p className="text-[12px]" style={{ color: "var(--text-secondary)" }}>
              {authStageMessage}
            </p>
          )}

          {/* Device Auth Code Pill & Verification Link */}
          <MotionCollapse open={Boolean(userCode || verificationUrl)}>
            <div
              className="space-y-2.5 rounded-xl border p-3"
              style={{
                backgroundColor: "var(--bg-elevated)",
                borderColor: "var(--border-subtle)",
              }}
            >
              {userCode && (
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <div className="text-[11px]" style={{ color: "var(--text-muted)" }}>
                      {tr("一次性设备验证码 (User Code)", "One-Time Device Code")}
                    </div>
                    <div
                      className="mt-1 inline-flex items-center rounded-lg border px-3.5 py-1.5 font-mono text-[20px] font-bold tracking-[0.18em]"
                      style={{
                        backgroundColor: "var(--accent-soft)",
                        borderColor: "var(--accent-border)",
                        color: "var(--accent)",
                      }}
                    >
                      {userCode}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => void copyText(userCode, "code")}
                    className="orion-btn-primary px-3 py-1.5 text-[12px]"
                  >
                    {copiedCode ? (
                      <>
                        <Check className="h-3.5 w-3.5" />
                        {tr("已复制", "Copied")}
                      </>
                    ) : (
                      <>
                        <Copy className="h-3.5 w-3.5" />
                        {tr("复制验证码", "Copy Code")}
                      </>
                    )}
                  </button>
                </div>
              )}

              {verificationUrl && (
                <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                  <div className="min-w-0 flex-1">
                    <div className="text-[11px]" style={{ color: "var(--text-muted)" }}>
                      {tr("授权验证页面", "Verification Page")}
                    </div>
                    <button
                      type="button"
                      onClick={() => void openExternalUrl(verificationUrl)}
                      className="mt-0.5 inline-flex max-w-full items-center gap-1 truncate text-[12px] font-medium underline underline-offset-2"
                      style={{ color: "var(--accent)" }}
                    >
                      <span className="truncate">{verificationUrl}</span>
                      <ExternalLink className="h-3 w-3 shrink-0" />
                    </button>
                  </div>
                  <button
                    type="button"
                    onClick={() => void openExternalUrl(verificationUrl)}
                    className="orion-btn-secondary shrink-0 px-2.5 py-1 text-[11.5px]"
                  >
                    <ExternalLink className="h-3 w-3" />
                    {tr("打开验证页", "Open Page")}
                  </button>
                </div>
              )}
            </div>
          </MotionCollapse>
        </div>
      </MotionCollapse>

      {/* Auth Error Banner */}
      <MotionCollapse open={Boolean(authError)}>
        <div
          className="flex items-start justify-between gap-2 rounded-lg border px-3 py-2 text-[12px]"
          style={{
            backgroundColor: "var(--danger-soft)",
            borderColor: "var(--danger-border)",
            color: "var(--danger)",
          }}
        >
          <span className="flex items-start gap-1.5">
            <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span>{authError}</span>
          </span>
          <button type="button" onClick={() => setAuthError(null)} className="p-0.5 opacity-80 hover:opacity-100">
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      </MotionCollapse>

      {/* Login Action Buttons (shown when binary exists and not currently mid-login) */}
      {status?.binaryExists && !isLoggingIn && (
        <div className="space-y-2.5">
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => void handleStartLogin("browser")}
              className={cn(
                status.authenticated ? "orion-btn-secondary" : "orion-btn-primary",
                "px-3 py-1.5 text-[12px]",
              )}
            >
              <Globe className="h-3.5 w-3.5" />
              {status.authenticated
                ? tr("切换账号（浏览器登录）", "Switch Account (Browser)")
                : tr("浏览器登录 ChatGPT", "Sign in with ChatGPT")}
            </button>

            <button
              type="button"
              onClick={() => void handleStartLogin("device")}
              className="orion-btn-secondary px-3 py-1.5 text-[12px]"
            >
              <Smartphone className="h-3.5 w-3.5" />
              {tr("设备码登录 (Device Auth)", "Device Code Sign-In")}
            </button>

            <button
              type="button"
              onClick={() => setApiKeyOpen((v) => !v)}
              className="orion-btn-ghost px-2.5 py-1.5 text-[12px]"
            >
              <KeyRound className="h-3.5 w-3.5" />
              {tr("OpenAI API Key 登录", "Sign in with API Key")}
              {apiKeyOpen ? (
                <ChevronUp className="h-3 w-3" />
              ) : (
                <ChevronDown className="h-3 w-3" />
              )}
            </button>
          </div>

          {/* Collapsible API Key Login for Codex */}
          <MotionCollapse open={apiKeyOpen}>
            <form
              onSubmit={(e) => void handleApiKeyLogin(e)}
              className="space-y-2 rounded-xl border p-3"
              style={{
                backgroundColor: "var(--bg-surface)",
                borderColor: "var(--border-subtle)",
              }}
            >
              <div className="text-[11.5px]" style={{ color: "var(--text-secondary)" }}>
                {tr(
                  "通过 `codex login --with-api-key` 认证，密钥由 Codex 本地托管。",
                  "Authenticates via `codex login --with-api-key`; credentials are stored locally by Codex.",
                )}
              </div>
              <div className="flex gap-2">
                <input
                  type="password"
                  value={apiKeyInput}
                  onChange={(e) => setApiKeyInput(e.target.value)}
                  autoComplete="new-password"
                  placeholder="sk-..."
                  className="orion-input flex-1 px-3 py-1.5 font-mono text-[12.5px]"
                />
                <button
                  type="submit"
                  disabled={submittingApiKey || !apiKeyInput.trim()}
                  className="orion-btn-primary shrink-0 px-3 py-1.5 text-[12px]"
                >
                  {submittingApiKey ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <KeyRound className="h-3.5 w-3.5" />
                  )}
                  {tr("认证登录", "Sign In")}
                </button>
              </div>
            </form>
          </MotionCollapse>
        </div>
      )}
    </div>
  );
}
