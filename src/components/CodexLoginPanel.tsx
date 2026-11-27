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

export interface CodexLoginPanelProps {
  status: CodexStatus | null;
  onStatusChange?: (status: CodexStatus) => void;
  onSwitchToCustomApi?: () => void;
  compact?: boolean;
  className?: string;
}

const AUTH_MODE_META: Record<
  string,
  { label: string; variant: "emerald" | "accent" | "amber" | "muted" }
> = {
  chatgpt: { label: "ChatGPT OAuth 已登录", variant: "emerald" },
  api_key: { label: "API Key 已登录", variant: "accent" },
  none: { label: "未登录认证", variant: "amber" },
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
      toast.error(getErrorMessage(err), "检测 Codex 状态失败");
    } finally {
      setChecking(false);
    }
  }, [applyStatus, toast]);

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
          toast.success(payload.message || "ChatGPT / Codex 登录成功");
        } else {
          setAuthError(payload.message || "Codex 登录未完成");
          toast.error(payload.message || "Codex 登录失败");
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
  }, [applyStatus, toast]);

  const handleStartLogin = async (mode: CodexLoginMode) => {
    if (!isTauriRuntime()) {
      toast.warning("请在桌面端运行以完成 ChatGPT / Codex 登录");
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
        ? "正在启动本地 OAuth 回调并打开系统浏览器..."
        : "正在向 OpenAI 请求设备登录码...",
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
      toast.error(msg, "启动 Codex 登录失败");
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
    toast.info("已取消本次登录流程");
  };

  const handleApiKeyLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    const key = apiKeyInput.trim();
    if (!key) return;
    if (!isTauriRuntime()) {
      toast.warning("请在桌面端运行");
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
        toast.success("已使用 OpenAI API Key 登录 Codex CLI");
      } else {
        toast.warning(next.authSummary || "登录完成，但认证状态尚未就绪");
      }
    } catch (err) {
      const msg = getErrorMessage(err);
      setAuthError(msg);
      toast.error(msg, "API Key 登录失败");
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
      toast.success("已退出 Codex 登录");
    } catch (err) {
      toast.error(getErrorMessage(err), "退出登录失败");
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
      toast.success(which === "code" ? "已复制设备码" : "已复制安装命令");
    } catch {
      toast.error("复制到剪贴板失败");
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
                ? status.version || "已检测到 Codex CLI"
                : "未检测到 Codex CLI"
              : "正在检测 Codex CLI..."}
          </Badge>

          {status?.binaryExists && (
            <Badge variant={authBadge.variant} size="sm">
              <ShieldCheck className="h-3 w-3" />
              {authBadge.label}
            </Badge>
          )}
        </div>

        <div className="flex items-center gap-1.5">
          <button
            type="button"
            disabled={checking || isLoggingIn}
            onClick={() => void handleRefreshStatus()}
            title="重新检测 Codex CLI 与登录状态"
            className="orion-btn-ghost px-2 py-1 text-[11.5px]"
          >
            <RefreshCw className={cn("h-3 w-3", checking && "animate-spin")} />
            刷新状态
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
              退出登录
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
              <div className="font-semibold">尚未检测到本机 OpenAI Codex CLI</div>
              <p className="mt-0.5 text-[11.5px]" style={{ color: "var(--text-secondary)" }}>
                如需直接登录 ChatGPT 账号使用 GPT 模型，请先安装官方 Codex CLI（需 Node.js 18+），或一键切换为「自定义 API」直连 OpenAI / DeepSeek / Ollama 等模型服务。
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
                  已复制
                </>
              ) : (
                <>
                  <Copy className="h-3 w-3" />
                  复制命令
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
              安装文档
            </button>
            {onSwitchToCustomApi && (
              <button
                type="button"
                onClick={onSwitchToCustomApi}
                className="orion-btn-primary px-3 py-1.5 text-[12px]"
              >
                <Globe className="h-3.5 w-3.5" />
                一键切换至自定义 API 模式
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
                  ? "设备码登录等待授权中..."
                  : "浏览器 ChatGPT OAuth 登录中..."}
              </span>
            </div>
            <button
              type="button"
              onClick={() => void handleCancelLogin()}
              className="orion-btn-secondary px-2.5 py-1 text-[11.5px]"
            >
              <X className="h-3 w-3" />
              取消登录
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
                      一次性设备验证码 (User Code)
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
                        已复制
                      </>
                    ) : (
                      <>
                        <Copy className="h-3.5 w-3.5" />
                        复制验证码
                      </>
                    )}
                  </button>
                </div>
              )}

              {verificationUrl && (
                <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                  <div className="min-w-0 flex-1">
                    <div className="text-[11px]" style={{ color: "var(--text-muted)" }}>
                      授权验证页面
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
                    打开验证页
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
              {status.authenticated ? "切换账号（浏览器登录）" : "浏览器登录 ChatGPT"}
            </button>

            <button
              type="button"
              onClick={() => void handleStartLogin("device")}
              className="orion-btn-secondary px-3 py-1.5 text-[12px]"
            >
              <Smartphone className="h-3.5 w-3.5" />
              设备码登录 (Device Auth)
            </button>

            <button
              type="button"
              onClick={() => setApiKeyOpen((v) => !v)}
              className="orion-btn-ghost px-2.5 py-1.5 text-[12px]"
            >
              <KeyRound className="h-3.5 w-3.5" />
              OpenAI API Key 登录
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
                使用 OpenAI API Key 通过标准输入 (`codex login --with-api-key`) 认证本机 Codex CLI，密钥由 Codex 官方凭据库托管，不会写入 Orion 数据库或日志。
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
                  认证登录
                </button>
              </div>
            </form>
          </MotionCollapse>
        </div>
      )}
    </div>
  );
}
