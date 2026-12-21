import React, { useEffect, useMemo, useRef } from "react";
import * as echarts from "echarts";
import type { ECharts, EChartsOption } from "echarts";
import { marked } from "marked";
import { AlertTriangle, Loader2, X } from "lucide-react";
import type { NavTab } from "../types/orion";
import { openExternalUrl } from "../lib/tauri";
import { useTheme, type ContrastPreference, type ResolvedTheme } from "./ThemeContext";
import { useI18n } from "./I18nContext";
import { SpringModal } from "./Motion";

// ============================================================
// Shared Page Navigation Contract
// ============================================================
export type SettingsCategoryId =
  | "general"
  | "ai"
  | "academic"
  | "zotero"
  | "sync"
  | "mcp"
  | "system"
  | "all";

export interface PageNavContext {
  zoteroItemKey?: string;
  ideaId?: string;
  sopId?: string;
  labTab?: "daily" | "library";
  labDate?: string;
  logId?: string;
  scholarsUnreadOnly?: boolean;
  settingsCategory?: SettingsCategoryId;
}

export interface PageProps {
  onNavigate: (tab: NavTab, ctx?: PageNavContext) => void;
  navContext?: PageNavContext;
}

// ============================================================
// Utility helpers
// ============================================================
export function cn(...classes: Array<string | false | null | undefined>): string {
  return classes.filter(Boolean).join(" ");
}

export function daysUntil(dateStr: string): number {
  const parsed = parseLocalDate(dateStr);
  if (!parsed) return 0;
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const diffMs = parsed.getTime() - today.getTime();
  return Math.round(diffMs / 86_400_000);
}

export function parseLocalDate(dateStr: string): Date | null {
  if (!dateStr) return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(dateStr.trim());
  if (match) {
    const y = Number(match[1]);
    const m = Number(match[2]) - 1;
    const d = Number(match[3]);
    return new Date(y, m, d);
  }
  const fallback = new Date(dateStr);
  return Number.isNaN(fallback.getTime()) ? null : fallback;
}

export function formatShortDateTime(iso: string): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.slice(0, 16);
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const mi = String(d.getMinutes()).padStart(2, "0");
  return `${mm}-${dd} ${hh}:${mi}`;
}

export function formatSlashDate(dateStr: string): string {
  const d = parseLocalDate(dateStr);
  if (!d) return dateStr;
  return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`;
}

export function todayIsoDate(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function getErrorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === "string") return err;
  try {
    return JSON.stringify(err);
  } catch {
    return typeof document !== "undefined" && document.documentElement.lang === "en"
      ? "An unknown error occurred"
      : "发生未知错误";
  }
}

// ============================================================
// Badge
// ============================================================
export type BadgeVariant =
  | "default"
  | "accent"
  | "amber"
  | "emerald"
  | "danger"
  | "purple"
  | "muted";

interface BadgeProps {
  children: React.ReactNode;
  variant?: BadgeVariant;
  size?: "xs" | "sm";
  dot?: boolean;
  className?: string;
  onClick?: (e: React.MouseEvent) => void;
  title?: string;
}

const BADGE_STYLES: Record<BadgeVariant, React.CSSProperties> = {
  default: {
    backgroundColor: "var(--bg-elevated)",
    color: "var(--text-secondary)",
    borderColor: "var(--border-subtle)",
  },
  accent: {
    backgroundColor: "var(--accent-soft)",
    color: "var(--accent)",
    borderColor: "var(--accent-border)",
  },
  amber: {
    backgroundColor: "var(--amber-soft)",
    color: "var(--amber)",
    borderColor: "var(--amber-border)",
  },
  emerald: {
    backgroundColor: "var(--emerald-soft)",
    color: "var(--emerald)",
    borderColor: "var(--emerald-border)",
  },
  danger: {
    backgroundColor: "var(--danger-soft)",
    color: "var(--danger)",
    borderColor: "var(--danger-border)",
  },
  purple: {
    backgroundColor: "var(--purple-soft)",
    color: "var(--purple)",
    borderColor: "var(--purple-border)",
  },
  muted: {
    backgroundColor: "transparent",
    color: "var(--text-muted)",
    borderColor: "var(--border-subtle)",
  },
};

export function Badge({
  children,
  variant = "default",
  size = "xs",
  dot = false,
  className,
  onClick,
  title,
}: BadgeProps) {
  const Component = onClick ? "button" : "span";
  return (
    <Component
      type={onClick ? "button" : undefined}
      onClick={onClick}
      title={title}
      className={cn(
        "orion-badge inline-flex items-center gap-1 rounded-md border font-medium leading-none whitespace-nowrap transition-opacity",
        size === "xs" ? "px-1.5 py-0.5 text-[11px]" : "px-2 py-1 text-[12px]",
        onClick && "cursor-pointer hover:opacity-85",
        className,
      )}
      style={BADGE_STYLES[variant]}
    >
      {dot && (
        <span
          className="inline-block h-1.5 w-1.5 rounded-full"
          style={{ backgroundColor: "currentColor" }}
        />
      )}
      {children}
    </Component>
  );
}

// ============================================================
// Modal
// ============================================================
export type ModalSize = "sm" | "md" | "lg" | "xl" | "2xl";

interface ModalProps {
  open: boolean;
  onClose: () => void;
  title?: React.ReactNode;
  subtitle?: React.ReactNode;
  children: React.ReactNode;
  footer?: React.ReactNode;
  size?: ModalSize;
  closeOnBackdrop?: boolean;
}

const MODAL_WIDTHS: Record<ModalSize, string> = {
  sm: "max-w-md",
  md: "max-w-xl",
  lg: "max-w-2xl",
  xl: "max-w-4xl",
  "2xl": "max-w-5xl",
};

export function Modal({
  open,
  onClose,
  title,
  subtitle,
  children,
  footer,
  size = "md",
  closeOnBackdrop = true,
}: ModalProps) {
  const { tr } = useI18n();
  return (
    <SpringModal
      open={open}
      onClose={onClose}
      closeOnBackdrop={closeOnBackdrop}
      panelClassName={cn(
        "orion-modal-panel flex max-h-[88vh] w-full flex-col overflow-hidden rounded-2xl",
        MODAL_WIDTHS[size],
      )}
      panelStyle={{
        backgroundColor: "var(--modal-bg, var(--bg-surface))",
        border: "var(--chrome-border-w, 1px) solid var(--modal-border, var(--border-strong))",
        boxShadow: "var(--shadow-modal)",
      }}
    >
      {(title || subtitle) && (
        <div
          className="orion-modal-header flex items-start justify-between gap-4 px-5 py-4"
          style={{
            borderBottom: "var(--chrome-border-w, 1px) solid var(--mac-hairline, var(--border-subtle))",
          }}
        >
          <div className="min-w-0">
            {title && (
              <h2
                className="truncate text-[15px] font-semibold"
                style={{ color: "var(--text-primary)" }}
              >
                {title}
              </h2>
            )}
            {subtitle && (
              <p className="mt-0.5 text-[12.5px]" style={{ color: "var(--text-secondary)" }}>
                {subtitle}
              </p>
            )}
          </div>
          <button
            type="button"
            onClick={onClose}
            className="orion-modal-close orion-btn-ghost -mr-1 -mt-1 p-1.5"
            aria-label={tr("关闭窗口", "Close dialog")}
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      )}

      <div className="flex-1 overflow-y-auto px-5 py-4">{children}</div>

      {footer && (
        <div
          className="orion-modal-footer flex items-center justify-end gap-2 px-5 py-3.5"
          style={{
            borderTop: "var(--chrome-border-w, 1px) solid var(--mac-hairline, var(--border-subtle))",
            backgroundColor: "var(--modal-footer-bg, var(--bg-elevated))",
          }}
        >
          {footer}
        </div>
      )}
    </SpringModal>
  );
}

// ============================================================
// ConfirmDialog
// ============================================================
interface ConfirmDialogProps {
  open: boolean;
  onClose: () => void;
  onConfirm: () => void | Promise<void>;
  title: string;
  description: string;
  confirmText?: string;
  cancelText?: string;
  danger?: boolean;
  loading?: boolean;
}

export function ConfirmDialog({
  open,
  onClose,
  onConfirm,
  title,
  description,
  confirmText,
  cancelText,
  danger = true,
  loading = false,
}: ConfirmDialogProps) {
  const { tr } = useI18n();
  const resolvedConfirmText = confirmText ?? tr("确认", "Confirm");
  const resolvedCancelText = cancelText ?? tr("取消", "Cancel");

  return (
    <Modal
      open={open}
      onClose={onClose}
      size="sm"
      title={
        <span className="inline-flex items-center gap-2">
          {danger && <AlertTriangle className="h-4 w-4" style={{ color: "var(--danger)" }} />}
          {title}
        </span>
      }
      footer={
        <>
          <button
            type="button"
            className="orion-btn-secondary px-3.5 py-1.5 text-[13px]"
            onClick={onClose}
            disabled={loading}
          >
            {resolvedCancelText}
          </button>
          <button
            type="button"
            className={cn(
              danger ? "orion-btn-danger" : "orion-btn-primary",
              "px-3.5 py-1.5 text-[13px]",
            )}
            onClick={onConfirm}
            disabled={loading}
          >
            {loading && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            {resolvedConfirmText}
          </button>
        </>
      }
    >
      <p className="text-[13.5px] leading-relaxed" style={{ color: "var(--text-secondary)" }}>
        {description}
      </p>
    </Modal>
  );
}

// ============================================================
// EmptyState
// ============================================================
interface EmptyStateProps {
  icon?: React.ReactNode;
  title: string;
  description?: string;
  action?: React.ReactNode;
  compact?: boolean;
  className?: string;
}

export function EmptyState({
  icon,
  title,
  description,
  action,
  compact = false,
  className,
}: EmptyStateProps) {
  return (
    <div
      className={cn(
        "flex flex-col items-center justify-center text-center",
        compact ? "px-4 py-7" : "px-6 py-12",
        className,
      )}
    >
      {icon && (
        <div
          className="orion-empty-icon mb-3 flex h-10 w-10 items-center justify-center rounded-xl"
          style={{
            backgroundColor: "var(--bg-elevated)",
            border: "1px solid var(--border-subtle)",
            color: "var(--text-muted)",
          }}
        >
          {icon}
        </div>
      )}
      <div className="text-[13.5px] font-medium" style={{ color: "var(--text-primary)" }}>
        {title}
      </div>
      {description && (
        <p className="mt-1 max-w-sm text-[12.5px] leading-relaxed" style={{ color: "var(--text-secondary)" }}>
          {description}
        </p>
      )}
      {action && <div className="mt-4">{action}</div>}
    </div>
  );
}

// ============================================================
// MarkdownView (marked + XSS sanitization + external link handling)
// ============================================================
function sanitizeHtml(rawHtml: string): string {
  return rawHtml
    .replace(/<script[\s\S]*?>[\s\S]*?<\/script>/gi, "")
    .replace(/<iframe[\s\S]*?>[\s\S]*?<\/iframe>/gi, "")
    .replace(/<object[\s\S]*?>[\s\S]*?<\/object>/gi, "")
    .replace(/<embed[\s\S]*?>/gi, "")
    .replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "")
    .replace(/href\s*=\s*"javascript:[^"]*"/gi, 'href="#"')
    .replace(/href\s*=\s*'javascript:[^']*'/gi, "href='#'");
}

interface MarkdownViewProps {
  content: string;
  className?: string;
}

export function MarkdownView({ content, className }: MarkdownViewProps) {
  const html = useMemo(() => {
    if (!content.trim()) return "";
    const rendered = marked.parse(content, {
      async: false,
      gfm: true,
      breaks: true,
    });
    return sanitizeHtml(typeof rendered === "string" ? rendered : "");
  }, [content]);

  const handleClick = (e: React.MouseEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement | null;
    const anchor = target?.closest("a");
    if (!anchor) return;
    const href = anchor.getAttribute("href");
    if (href && /^https?:\/\//i.test(href)) {
      e.preventDefault();
      void openExternalUrl(href);
    }
  };

  return (
    <div
      className={cn("orion-markdown", className)}
      onClick={handleClick}
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
}

// ============================================================
// Chart Theme Palette & EChartBox (ResizeObserver + Theme & Contrast Reactivity)
// ============================================================
export function readOrionCssVar(name: string, fallback: string): string {
  if (typeof window === "undefined" || typeof document === "undefined") return fallback;
  const value = window.getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return value || fallback;
}

export interface ChartThemePalette {
  textPrimary: string;
  textSecondary: string;
  textMuted: string;
  surfaceBg: string;
  elevatedBg: string;
  tooltipBg: string;
  tooltipBorder: string;
  tooltipText: string;
  splitLine: string;
  axisLine: string;
  accent: string;
  accentSoft: string;
  amber: string;
  emerald: string;
  danger: string;
  purple: string;
}

export function getChartThemePalette(
  theme: ResolvedTheme,
  contrast: ContrastPreference = "default",
): ChartThemePalette {
  const strong = contrast === "strong";
  if (theme === "dark") {
    return {
      textPrimary: "#ffffff",
      textSecondary: strong ? "#d4d4d4" : "#a1a1a1",
      textMuted: strong ? "#a3a3a3" : "#737373",
      surfaceBg: strong ? "#141414" : "#161616",
      elevatedBg: strong ? "#1f1f1f" : "#1c1c1c",
      tooltipBg: strong ? "#1f1f1f" : "#1c1c1c",
      tooltipBorder: strong ? "#5c5c5c" : "#383838",
      tooltipText: "#ffffff",
      splitLine: strong ? "#3d3d3d" : "#262626",
      axisLine: strong ? "#5c5c5c" : "#262626",
      accent: strong ? "#4c96eb" : "#2f75c3",
      accentSoft: strong ? "rgba(76, 150, 235, 0.34)" : "rgba(47, 117, 195, 0.28)",
      amber: strong ? "#ff9f4d" : "#f0883e",
      emerald: strong ? "#3fb950" : "#2ea043",
      danger: strong ? "#ff6b63" : "#f85149",
      purple: strong ? "#bc92ff" : "#a371f7",
    };
  }
  return {
    textPrimary: strong ? "#0a0a0a" : "#1a202c",
    textSecondary: strong ? "#2d3748" : "#5a6577",
    textMuted: strong ? "#4a5568" : "#8a94a6",
    surfaceBg: "#ffffff",
    elevatedBg: strong ? "#f3f5f9" : "#f8fafc",
    tooltipBg: "#ffffff",
    tooltipBorder: strong ? "#748094" : "#d0d7e2",
    tooltipText: strong ? "#0a0a0a" : "#1a202c",
    splitLine: strong ? "#a8b2c1" : "#e5e9f0",
    axisLine: strong ? "#748094" : "#d0d7e2",
    accent: strong ? "#0b5ed7" : "#1677ff",
    accentSoft: strong ? "rgba(11, 94, 215, 0.26)" : "rgba(22, 119, 255, 0.22)",
    amber: strong ? "#b45309" : "#d97706",
    emerald: strong ? "#15803d" : "#16a34a",
    danger: strong ? "#b91c1c" : "#dc2626",
    purple: strong ? "#6d28d9" : "#7c3aed",
  };
}

interface EChartBoxProps {
  option:
    | EChartsOption
    | ((theme: ResolvedTheme, contrast: ContrastPreference) => EChartsOption);
  height?: number | string;
  className?: string;
  onChartClick?: (params: unknown) => void;
}

export function EChartBox({
  option,
  height = 220,
  className,
  onChartClick,
}: EChartBoxProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const chartRef = useRef<ECharts | null>(null);
  const { resolvedTheme, contrast } = useTheme();

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const instance = echarts.init(el, undefined, { renderer: "canvas" });
    chartRef.current = instance;

    const observer = new ResizeObserver(() => {
      if (chartRef.current && !chartRef.current.isDisposed()) {
        chartRef.current.resize();
      }
    });
    observer.observe(el);

    return () => {
      observer.disconnect();
      instance.dispose();
      chartRef.current = null;
    };
  }, []);

  useEffect(() => {
    const instance = chartRef.current;
    if (!instance || instance.isDisposed()) return;
    const resolvedOption =
      typeof option === "function" ? option(resolvedTheme, contrast) : option;
    const reduced =
      typeof window !== "undefined" &&
      window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    instance.setOption(
      {
        animationDuration: reduced ? 0 : 650,
        animationEasing: "cubicOut",
        ...resolvedOption,
        ...(reduced ? { animation: false, animationDuration: 0 } : {}),
      },
      { notMerge: true },
    );
  }, [option, resolvedTheme, contrast]);

  useEffect(() => {
    const instance = chartRef.current;
    if (!instance || instance.isDisposed() || !onChartClick) return;
    const handler = (params: unknown) => onChartClick(params);
    instance.on("click", handler);
    return () => {
      if (!instance.isDisposed()) {
        instance.off("click", handler);
      }
    };
  }, [onChartClick]);

  return (
    <div
      ref={containerRef}
      className={cn("w-full", className)}
      style={{ height: typeof height === "number" ? `${height}px` : height }}
    />
  );
}
