import { BookOpen } from "lucide-react";
import type { JournalMetrics } from "../../types/orion";

export interface JournalBadgesProps {
  venue?: string | null;
  metrics?: JournalMetrics | null;
  /** "card" for compact high-density Paper Cards; "drawer" for detailed Preview Drawer header */
  variant?: "card" | "drawer";
  className?: string;
}

export function formatImpactFactor(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return "";
  if (value < 0.1) return "<0.1";
  return value.toFixed(1);
}

interface PartitionBadgeSpec {
  label: string;
  className: string;
  tooltip: string;
}

function getPartitionBadgeSpec(
  metrics: JournalMetrics,
  variant: "card" | "drawer",
): PartitionBadgeSpec | null {
  const edition = metrics.edition?.trim() || "CAS 2025 / JCR 2024";
  const categorySuffix = metrics.casCategory ? `（${metrics.casCategory}）` : "";

  if (metrics.casZone && metrics.casZone >= 1 && metrics.casZone <= 4) {
    const prefix = variant === "drawer" ? "中科院 " : "";
    const topSuffix = metrics.casTop ? " Top" : "";
    const label = `${prefix}${metrics.casZone}区${topSuffix}`;
    const tooltip = `中科院 ${metrics.casZone}区${topSuffix}${categorySuffix}${
      metrics.jcrQuartile ? ` · JCR ${metrics.jcrQuartile}` : ""
    } · ${edition}`;

    if (metrics.casZone === 1 && metrics.casTop) {
      return {
        label,
        tooltip,
        className:
          "border-[var(--danger-border)] bg-[var(--danger-soft)] text-[var(--danger)] font-semibold",
      };
    }
    if (metrics.casZone === 1) {
      return {
        label,
        tooltip,
        className:
          "border-[var(--amber-border)] bg-[var(--amber-soft)] text-[var(--amber)] font-semibold",
      };
    }
    if (metrics.casZone === 2) {
      return {
        label,
        tooltip,
        className:
          "border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent)] font-medium",
      };
    }
    if (metrics.casZone === 3) {
      return {
        label,
        tooltip,
        className:
          "border-[var(--emerald-border)] bg-[var(--emerald-soft)] text-[var(--emerald)] font-medium",
      };
    }
    return {
      label,
      tooltip,
      className:
        "border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-secondary)] font-medium",
    };
  }

  const q = metrics.jcrQuartile?.trim().toUpperCase();
  if (q === "Q1" || q === "Q2" || q === "Q3" || q === "Q4") {
    const tooltip = `JCR ${q} · ${edition}`;
    if (q === "Q1") {
      return {
        label: q,
        tooltip,
        className:
          "border-[var(--amber-border)] bg-[var(--amber-soft)] text-[var(--amber)] font-semibold",
      };
    }
    if (q === "Q2") {
      return {
        label: q,
        tooltip,
        className:
          "border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent)] font-medium",
      };
    }
    if (q === "Q3") {
      return {
        label: q,
        tooltip,
        className:
          "border-[var(--emerald-border)] bg-[var(--emerald-soft)] text-[var(--emerald)] font-medium",
      };
    }
    return {
      label: q,
      tooltip,
      className:
        "border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-secondary)] font-medium",
    };
  }

  return null;
}

export function JournalBadges({
  venue,
  metrics,
  variant = "card",
  className = "",
}: JournalBadgesProps) {
  const rawVenue = (venue || "").trim();
  const displayName = (metrics?.canonicalName || rawVenue).trim();
  if (!displayName && !metrics) return null;

  const partition = metrics ? getPartitionBadgeSpec(metrics, variant) : null;
  const ifText =
    metrics?.impactFactor != null && metrics.impactFactor > 0
      ? formatImpactFactor(metrics.impactFactor)
      : "";
  const twoYrText =
    !ifText && metrics?.twoYrCitedness != null && metrics.twoYrCitedness > 0
      ? metrics.twoYrCitedness.toFixed(1)
      : "";

  const isDrawer = variant === "drawer";
  const showJcrSecondary =
    isDrawer &&
    Boolean(metrics?.casZone) &&
    Boolean(metrics?.jcrQuartile?.trim());

  const journalTooltipParts: string[] = [];
  if (displayName) journalTooltipParts.push(displayName);
  if (rawVenue && rawVenue.toLowerCase() !== displayName.toLowerCase()) {
    journalTooltipParts.push(`原文刊名: ${rawVenue}`);
  }
  if (metrics?.casCategory) journalTooltipParts.push(`大类: ${metrics.casCategory}`);
  if (metrics?.issn) journalTooltipParts.push(`ISSN: ${metrics.issn}`);

  const ifTooltip = ifText
    ? `JCR 影响因子 IF ${ifText}${metrics?.jcrQuartile ? ` (${metrics.jcrQuartile})` : ""} · ${metrics?.edition || "JCR 2024"}`
    : twoYrText
      ? `OpenAlex 2年篇均被引 (${twoYrText})，非 Clarivate JCR IF`
      : "";

  return (
    <div
      className={`flex flex-wrap items-center gap-1.5 ${className}`.trim()}
    >
      {displayName && (
        <span
          title={journalTooltipParts.join(" · ")}
          className={`inline-flex min-w-0 items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/85 text-[var(--text-secondary)] ${
            isDrawer
              ? "max-w-[280px] px-2 py-0.5 text-xs font-medium"
              : "max-w-[185px] px-1.5 py-0.5 text-[11px] font-medium"
          }`}
        >
          <BookOpen className="h-2.5 w-2.5 shrink-0 opacity-65" />
          <span className="truncate">{displayName}</span>
        </span>
      )}

      {partition && (
        <span
          title={partition.tooltip}
          className={`inline-flex shrink-0 items-center rounded-md border leading-none ${
            isDrawer ? "px-2 py-1 text-[11px]" : "px-1.5 py-[3px] text-[10.5px]"
          } ${partition.className}`}
        >
          {partition.label}
        </span>
      )}

      {ifText && (
        <span
          title={ifTooltip}
          className={`inline-flex shrink-0 items-baseline gap-0.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)] leading-none tabular-nums ${
            isDrawer ? "px-2 py-1 text-[11px]" : "px-1.5 py-[3px] text-[10.5px]"
          }`}
        >
          <span className="text-[9.5px] font-medium tracking-tight text-[var(--text-muted)]">
            IF
          </span>
          <span className="font-semibold text-[var(--text-primary)]">{ifText}</span>
        </span>
      )}

      {showJcrSecondary && metrics?.jcrQuartile && (
        <span
          title={`Clarivate JCR ${metrics.jcrQuartile}`}
          className="inline-flex shrink-0 items-center rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-1.5 py-1 text-[10.5px] font-medium leading-none text-[var(--text-secondary)] tabular-nums"
        >
          JCR {metrics.jcrQuartile}
        </span>
      )}

      {twoYrText && (
        <span
          title={ifTooltip}
          className={`inline-flex shrink-0 items-baseline gap-0.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)] leading-none text-[var(--text-secondary)] tabular-nums ${
            isDrawer ? "px-2 py-1 text-[11px]" : "px-1.5 py-[3px] text-[10.5px]"
          }`}
        >
          <span className="text-[9.5px] text-[var(--text-muted)]">2yr引用</span>
          <span className="font-medium">{twoYrText}</span>
        </span>
      )}
    </div>
  );
}
