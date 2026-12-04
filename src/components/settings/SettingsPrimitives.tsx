import React from "react";
import { Loader2, X } from "lucide-react";
import { cn } from "../SharedUi";

// ============================================================
// Unified Input & Select Classes
// ============================================================
export const SETTINGS_INPUT_CLASS =
  "orion-input h-9 w-full px-3 text-[12.5px] leading-none";

export const SETTINGS_INPUT_MONO_CLASS =
  "orion-input h-9 w-full px-3 font-mono text-[12.5px] leading-none";

export const SETTINGS_SELECT_CLASS =
  "orion-input h-8 px-2.5 text-[12px] leading-none";

// ============================================================
// SettingsButton — Unified heights, typography, icon spacing & spinner
// ============================================================
export type SettingsButtonVariant = "primary" | "secondary" | "ghost" | "danger";
export type SettingsButtonSize = "xs" | "sm" | "md";

export interface SettingsButtonProps
  extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: SettingsButtonVariant;
  size?: SettingsButtonSize;
  loading?: boolean;
  icon?: React.ReactNode;
}

const BUTTON_VARIANT_CLASS: Record<SettingsButtonVariant, string> = {
  primary: "orion-btn-primary",
  secondary: "orion-btn-secondary",
  ghost: "orion-btn-ghost",
  danger: "orion-btn-danger",
};

const BUTTON_SIZE_CLASS: Record<SettingsButtonSize, string> = {
  xs: "h-7 px-2.5 text-[11.5px] gap-1",
  sm: "h-8 px-3 text-[12px] gap-1.5",
  md: "h-9 px-3.5 text-[12.5px] gap-1.5",
};

export function SettingsButton({
  variant = "secondary",
  size = "sm",
  loading = false,
  icon,
  children,
  className,
  disabled,
  type = "button",
  ...rest
}: SettingsButtonProps) {
  return (
    <button
      type={type}
      disabled={disabled || loading}
      className={cn(
        BUTTON_VARIANT_CLASS[variant],
        BUTTON_SIZE_CLASS[size],
        "shrink-0 whitespace-nowrap",
        className,
      )}
      {...rest}
    >
      {loading ? (
        <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
      ) : (
        icon && <span className="inline-flex shrink-0 items-center">{icon}</span>
      )}
      {children}
    </button>
  );
}

// ============================================================
// SettingsSectionHeader & SettingsCard
// ============================================================
export type SettingsIconTone = "accent" | "emerald" | "purple" | "amber" | "neutral";

const ICON_TONE_STYLE: Record<SettingsIconTone, React.CSSProperties> = {
  accent: {
    backgroundColor: "var(--accent-soft)",
    color: "var(--accent)",
    borderColor: "var(--accent-border)",
  },
  emerald: {
    backgroundColor: "var(--emerald-soft)",
    color: "var(--emerald)",
    borderColor: "var(--emerald-border)",
  },
  purple: {
    backgroundColor: "var(--purple-soft)",
    color: "var(--purple)",
    borderColor: "var(--purple-border)",
  },
  amber: {
    backgroundColor: "var(--amber-soft)",
    color: "var(--amber)",
    borderColor: "var(--amber-border)",
  },
  neutral: {
    backgroundColor: "var(--bg-elevated)",
    color: "var(--text-secondary)",
    borderColor: "var(--border-subtle)",
  },
};

export interface SettingsSectionHeaderProps {
  title: React.ReactNode;
  description?: React.ReactNode;
  icon?: React.ReactNode;
  iconTone?: SettingsIconTone;
  badge?: React.ReactNode;
  actions?: React.ReactNode;
  className?: string;
}

export function SettingsSectionHeader({
  title,
  description,
  icon,
  iconTone = "accent",
  badge,
  actions,
  className,
}: SettingsSectionHeaderProps) {
  return (
    <div className={cn("flex flex-wrap items-start justify-between gap-3", className)}>
      <div className="flex min-w-0 flex-1 items-start gap-2.5">
        {icon && (
          <div
            className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border"
            style={ICON_TONE_STYLE[iconTone]}
          >
            {icon}
          </div>
        )}
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h2
              className="text-[14.5px] font-semibold tracking-tight"
              style={{ color: "var(--text-primary)" }}
            >
              {title}
            </h2>
            {badge}
          </div>
          {description && (
            <p className="mt-0.5 text-[12px] leading-snug" style={{ color: "var(--text-muted)" }}>
              {description}
            </p>
          )}
        </div>
      </div>
      {actions && <div className="flex shrink-0 flex-wrap items-center gap-2">{actions}</div>}
    </div>
  );
}

export interface SettingsCardProps {
  title?: React.ReactNode;
  description?: React.ReactNode;
  icon?: React.ReactNode;
  iconTone?: SettingsIconTone;
  badge?: React.ReactNode;
  actions?: React.ReactNode;
  footer?: React.ReactNode;
  children: React.ReactNode;
  className?: string;
}

export function SettingsCard({
  title,
  description,
  icon,
  iconTone = "accent",
  badge,
  actions,
  footer,
  children,
  className,
}: SettingsCardProps) {
  return (
    <section className={cn("orion-card overflow-hidden", className)}>
      <div className="p-5">
        {(title || actions) && (
          <SettingsSectionHeader
            title={title}
            description={description}
            icon={icon}
            iconTone={iconTone}
            badge={badge}
            actions={actions}
            className="mb-4"
          />
        )}
        <div className="space-y-4">{children}</div>
      </div>

      {footer && (
        <div
          className="flex flex-wrap items-center justify-end gap-2 border-t px-5 py-3"
          style={{
            borderColor: "var(--border-subtle)",
            backgroundColor: "var(--bg-elevated)",
          }}
        >
          {footer}
        </div>
      )}
    </section>
  );
}

// ============================================================
// SettingsRow — Crisp horizontal preference row
// ============================================================
export interface SettingsRowProps {
  title: React.ReactNode;
  description?: React.ReactNode;
  icon?: React.ReactNode;
  badge?: React.ReactNode;
  control: React.ReactNode;
  elevated?: boolean;
  className?: string;
}

export function SettingsRow({
  title,
  description,
  icon,
  badge,
  control,
  elevated = true,
  className,
}: SettingsRowProps) {
  return (
    <div
      className={cn(
        "flex flex-wrap items-center justify-between gap-3 rounded-xl border px-4 py-3",
        className,
      )}
      style={{
        backgroundColor: elevated ? "var(--bg-elevated)" : "transparent",
        borderColor: "var(--border-subtle)",
      }}
    >
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          {icon && (
            <span className="inline-flex shrink-0 items-center" style={{ color: "var(--accent)" }}>
              {icon}
            </span>
          )}
          <span
            className="text-[13px] font-medium"
            style={{ color: "var(--text-primary)" }}
          >
            {title}
          </span>
          {badge}
        </div>
        {description && (
          <p className="mt-0.5 text-[11.5px] leading-snug" style={{ color: "var(--text-muted)" }}>
            {description}
          </p>
        )}
      </div>
      <div className="flex shrink-0 items-center gap-2">{control}</div>
    </div>
  );
}

// ============================================================
// SettingsField — Label + optional extra + input + concise hint
// ============================================================
export interface SettingsFieldProps {
  label: React.ReactNode;
  labelExtra?: React.ReactNode;
  hint?: React.ReactNode;
  children: React.ReactNode;
  className?: string;
}

export function SettingsField({
  label,
  labelExtra,
  hint,
  children,
  className,
}: SettingsFieldProps) {
  return (
    <div className={className}>
      <div className="mb-1.5 flex items-center justify-between gap-2">
        <label
          className="text-[12px] font-medium"
          style={{ color: "var(--text-secondary)" }}
        >
          {label}
        </label>
        {labelExtra && <div className="flex items-center gap-1.5">{labelExtra}</div>}
      </div>
      {children}
      {hint && (
        <p className="mt-1 text-[11px] leading-snug" style={{ color: "var(--text-muted)" }}>
          {hint}
        </p>
      )}
    </div>
  );
}

// ============================================================
// SettingsToggle — Unified accessible switch (macOS CSS compatible)
// ============================================================
export interface SettingsToggleProps {
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
  ariaLabel?: string;
}

export function SettingsToggle({
  checked,
  onChange,
  disabled = false,
  ariaLabel,
}: SettingsToggleProps) {
  return (
    <label
      className={cn(
        "relative inline-flex shrink-0 items-center",
        disabled ? "cursor-not-allowed opacity-60" : "cursor-pointer",
      )}
    >
      <input
        type="checkbox"
        checked={checked}
        disabled={disabled}
        onChange={(e) => onChange(e.target.checked)}
        aria-label={ariaLabel}
        className="peer sr-only"
      />
      <div
        className="h-5 w-9 rounded-full transition-colors"
        style={{
          backgroundColor: checked ? "var(--accent)" : "var(--border-strong)",
        }}
      />
      <span
        className={cn(
          "pointer-events-none absolute left-0.5 h-4 w-4 rounded-full bg-white shadow-xs transition-transform",
          checked && "translate-x-4",
        )}
      />
    </label>
  );
}

// ============================================================
// SettingsNotice — Standardized inline status / warning / info bar
// ============================================================
export type SettingsNoticeTone = "info" | "success" | "warning" | "danger" | "neutral";

const NOTICE_STYLES: Record<SettingsNoticeTone, React.CSSProperties> = {
  info: {
    backgroundColor: "var(--accent-soft)",
    borderColor: "var(--accent-border)",
    color: "var(--accent)",
  },
  success: {
    backgroundColor: "var(--emerald-soft)",
    borderColor: "var(--emerald-border)",
    color: "var(--text-primary)",
  },
  warning: {
    backgroundColor: "var(--amber-soft)",
    borderColor: "var(--amber-border)",
    color: "var(--amber)",
  },
  danger: {
    backgroundColor: "var(--danger-soft)",
    borderColor: "var(--danger-border)",
    color: "var(--danger)",
  },
  neutral: {
    backgroundColor: "var(--bg-elevated)",
    borderColor: "var(--border-subtle)",
    color: "var(--text-secondary)",
  },
};

export interface SettingsNoticeProps {
  tone?: SettingsNoticeTone;
  icon?: React.ReactNode;
  children: React.ReactNode;
  action?: React.ReactNode;
  onDismiss?: () => void;
  dismissLabel?: string;
  className?: string;
}

export function SettingsNotice({
  tone = "neutral",
  icon,
  children,
  action,
  onDismiss,
  dismissLabel = "Dismiss",
  className,
}: SettingsNoticeProps) {
  return (
    <div
      className={cn(
        "flex items-start justify-between gap-2.5 rounded-lg border px-3 py-2 text-[12px] leading-snug",
        className,
      )}
      style={NOTICE_STYLES[tone]}
    >
      <div className="flex min-w-0 flex-1 items-start gap-2">
        {icon && <span className="mt-0.5 shrink-0">{icon}</span>}
        <div className="min-w-0 flex-1 break-words">{children}</div>
      </div>
      {(action || onDismiss) && (
        <div className="flex shrink-0 items-center gap-1.5">
          {action}
          {onDismiss && (
            <button
              type="button"
              onClick={onDismiss}
              className="rounded p-0.5 opacity-75 transition-opacity hover:opacity-100"
              aria-label={dismissLabel}
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      )}
    </div>
  );
}

// ============================================================
// SettingsStatTile — Unified diagnostic / summary metric tile
// ============================================================
export interface SettingsStatTileProps {
  label: React.ReactNode;
  value: React.ReactNode;
  sublabel?: React.ReactNode;
  icon?: React.ReactNode;
  className?: string;
}

export function SettingsStatTile({
  label,
  value,
  sublabel,
  icon,
  className,
}: SettingsStatTileProps) {
  return (
    <div
      className={cn("rounded-xl border px-3.5 py-2.5", className)}
      style={{
        backgroundColor: "var(--bg-elevated)",
        borderColor: "var(--border-subtle)",
      }}
    >
      <div
        className="flex items-center gap-1.5 text-[11px]"
        style={{ color: "var(--text-muted)" }}
      >
        {icon}
        <span className="truncate">{label}</span>
      </div>
      <div
        className="mt-1 truncate text-[13.5px] font-semibold tabular-nums"
        style={{ color: "var(--text-primary)" }}
      >
        {value}
      </div>
      {sublabel && (
        <div className="mt-0.5 truncate text-[11px]" style={{ color: "var(--text-muted)" }}>
          {sublabel}
        </div>
      )}
    </div>
  );
}
