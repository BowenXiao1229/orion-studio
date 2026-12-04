import React from "react";
import { AlertTriangle, Check, ChevronDown, ChevronUp, Copy, RefreshCw, RotateCcw } from "lucide-react";

interface ErrorBoundaryProps {
  children: React.ReactNode;
}

interface ErrorBoundaryState {
  hasError: boolean;
  error: Error | null;
  componentStack: string;
  detailsOpen: boolean;
  copied: boolean;
}

function detectFallbackIsEnglish(): boolean {
  try {
    if (typeof document !== "undefined") {
      const lang = (document.documentElement.lang || "").toLowerCase();
      if (lang.startsWith("en")) return true;
      if (lang.startsWith("zh")) return false;
    }
    if (typeof window !== "undefined") {
      const stored = (window.localStorage.getItem("orion.locale.v1") || "").toLowerCase();
      if (stored.startsWith("en")) return true;
      if (stored.startsWith("zh")) return false;
    }
    if (typeof navigator !== "undefined") {
      const navLang = (navigator.language || "").toLowerCase();
      return !navLang.startsWith("zh");
    }
  } catch {
    // Ignore restricted environment access errors
  }
  return false;
}

export class ErrorBoundary extends React.Component<ErrorBoundaryProps, ErrorBoundaryState> {
  private copyTimer: number | null = null;

  constructor(props: ErrorBoundaryProps) {
    super(props);
    this.state = {
      hasError: false,
      error: null,
      componentStack: "",
      detailsOpen: false,
      copied: false,
    };
  }

  static getDerivedStateFromError(error: Error): Partial<ErrorBoundaryState> {
    return {
      hasError: true,
      error,
    };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo): void {
    this.setState({
      error,
      componentStack: info.componentStack || "",
    });
    console.error("[Orion Studio ErrorBoundary]", error, info.componentStack);
  }

  componentWillUnmount(): void {
    if (this.copyTimer !== null) {
      window.clearTimeout(this.copyTimer);
      this.copyTimer = null;
    }
  }

  private handleReload = (): void => {
    window.location.reload();
  };

  private handleReset = (): void => {
    this.setState({
      hasError: false,
      error: null,
      componentStack: "",
      detailsOpen: false,
      copied: false,
    });
  };

  private handleCopyDetails = async (): Promise<void> => {
    const { error, componentStack } = this.state;
    const text = [
      error ? `${error.name}: ${error.message}` : "Unknown error",
      error?.stack ? `\nStack:\n${error.stack}` : "",
      componentStack ? `\nComponent Stack:${componentStack}` : "",
    ]
      .filter(Boolean)
      .join("\n");

    try {
      await navigator.clipboard.writeText(text);
      this.setState({ copied: true });
      if (this.copyTimer !== null) window.clearTimeout(this.copyTimer);
      this.copyTimer = window.setTimeout(() => {
        this.setState({ copied: false });
        this.copyTimer = null;
      }, 1800);
    } catch {
      // Clipboard may be unavailable in restricted webview contexts
    }
  };

  render(): React.ReactNode {
    if (!this.state.hasError) {
      return this.props.children;
    }

    const isEn = detectFallbackIsEnglish();
    const t = (zh: string, en: string) => (isEn ? en : zh);
    const { error, componentStack, detailsOpen, copied } = this.state;
    const errorMessage = error?.message || t("发生未知界面渲染错误", "An unexpected rendering error occurred");

    return (
      <div
        className="flex min-h-screen w-full items-center justify-center p-6"
        style={{
          backgroundColor: "var(--bg-canvas)",
          color: "var(--text-primary)",
        }}
        role="alert"
      >
        <div className="orion-card w-full max-w-lg p-6">
          <div className="flex items-start gap-3.5">
            <div
              className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border"
              style={{
                backgroundColor: "var(--danger-soft)",
                borderColor: "var(--danger-border)",
                color: "var(--danger)",
              }}
            >
              <AlertTriangle className="h-5 w-5" />
            </div>

            <div className="min-w-0 flex-1">
              <h1
                className="text-[16px] font-semibold tracking-tight"
                style={{ color: "var(--text-primary)" }}
              >
                {t("页面遇到意外错误", "Something went wrong")}
              </h1>
              <p
                className="mt-1 text-[13px] leading-relaxed"
                style={{ color: "var(--text-secondary)" }}
              >
                {t(
                  "您的本地数据仍然安全，刷新页面即可恢复正常使用。",
                  "Your local data is safe. Reload the page to restore the workspace.",
                )}
              </p>
            </div>
          </div>

          <div
            className="mt-4 rounded-lg border px-3 py-2 font-mono text-[12px] break-words"
            style={{
              backgroundColor: "var(--bg-elevated)",
              borderColor: "var(--border-subtle)",
              color: "var(--danger)",
            }}
          >
            {errorMessage}
          </div>

          <div className="mt-4 flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={this.handleReload}
              className="orion-btn-primary h-9 px-3.5 text-[12.5px]"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              {t("刷新页面", "Reload")}
            </button>

            <button
              type="button"
              onClick={this.handleReset}
              className="orion-btn-secondary h-9 px-3.5 text-[12.5px]"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              {t("尝试恢复", "Try Again")}
            </button>

            <button
              type="button"
              onClick={() => void this.handleCopyDetails()}
              className="orion-btn-ghost h-9 px-3 text-[12.5px]"
            >
              {copied ? (
                <>
                  <Check className="h-3.5 w-3.5" style={{ color: "var(--emerald)" }} />
                  {t("已复制", "Copied")}
                </>
              ) : (
                <>
                  <Copy className="h-3.5 w-3.5" />
                  {t("复制详情", "Copy Details")}
                </>
              )}
            </button>
          </div>

          <div
            className="mt-4 overflow-hidden rounded-xl border"
            style={{
              backgroundColor: "var(--bg-elevated)",
              borderColor: "var(--border-subtle)",
            }}
          >
            <button
              type="button"
              onClick={() => this.setState((prev) => ({ detailsOpen: !prev.detailsOpen }))}
              className="flex w-full cursor-pointer items-center justify-between px-3.5 py-2 text-[12px] font-medium transition-colors hover:bg-[var(--bg-hover)]"
              style={{ color: "var(--text-secondary)" }}
              aria-expanded={detailsOpen}
            >
              <span>{t("错误详情", "Error Details")}</span>
              {detailsOpen ? (
                <ChevronUp className="h-3.5 w-3.5" />
              ) : (
                <ChevronDown className="h-3.5 w-3.5" />
              )}
            </button>

            {detailsOpen && (
              <pre
                className="max-h-56 overflow-auto border-t px-3.5 py-2.5 font-mono text-[11px] leading-relaxed whitespace-pre-wrap break-all"
                style={{
                  borderColor: "var(--border-subtle)",
                  backgroundColor: "var(--bg-input)",
                  color: "var(--text-secondary)",
                }}
              >
                {[
                  error ? `${error.name}: ${error.message}` : "Unknown error",
                  error?.stack ? `\n${error.stack}` : "",
                  componentStack ? `\nComponent Stack:${componentStack}` : "",
                ]
                  .filter(Boolean)
                  .join("\n")}
              </pre>
            )}
          </div>
        </div>
      </div>
    );
  }
}

export default ErrorBoundary;
