import { BookOpen } from "lucide-react";
import type { JournalMetrics } from "../../types/orion";
import { useI18n } from "../I18nContext";

export interface JournalBadgesProps {
  venue?: string | null;
  metrics?: JournalMetrics | null;
  /** "card" for compact high-density Paper Cards; "drawer" for detailed Preview Drawer header */
  variant?: "card" | "drawer";
  className?: string;
}

const CAS_CATEGORY_EN: Record<string, string> = {
  医学: "Medicine",
  生物学: "Biology",
  综合性期刊: "Multidisciplinary",
  农林科学: "Agriculture & Forestry",
  环境科学与生态学: "Environmental Science & Ecology",
  化学: "Chemistry",
  工程技术: "Engineering",
  数学: "Mathematics",
  物理与天体物理: "Physics & Astronomy",
  地球科学: "Earth Sciences",
  材料科学: "Materials Science",
  计算机科学: "Computer Science",
  心理学: "Psychology",
  经济学: "Economics",
  法学: "Law",
  教育学: "Education",
  管理学: "Management",
  人文科学: "Humanities",
  社会科学: "Social Sciences",
  艺术学: "Arts",
};

function formatCasCategoryEn(raw?: string | null): string {
  const trimmed = (raw || "").trim();
  if (!trimmed) return "";
  if (CAS_CATEGORY_EN[trimmed]) return CAS_CATEGORY_EN[trimmed];
  return /^[\x20-\x7E]+$/.test(trimmed) ? trimmed : "";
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
  isEn: boolean,
): PartitionBadgeSpec | null {
  const rawEdition = metrics.edition?.trim();
  const edition = rawEdition
    ? isEn
      ? rawEdition.replace(/\s*\/\s*/g, " · ")
      : rawEdition
    : isEn
      ? "CAS 2025 · JCR 2024"
      : "CAS 2025 / JCR 2024";
  const categorySuffixZh = metrics.casCategory ? `（${metrics.casCategory}）` : "";
  const categoryEn = formatCasCategoryEn(metrics.casCategory);
  const categorySuffixEn = categoryEn ? ` (${categoryEn})` : "";

  if (metrics.casZone && metrics.casZone >= 1 && metrics.casZone <= 4) {
    const topSuffix = metrics.casTop ? " Top" : "";
    const label = isEn
      ? `CAS Q${metrics.casZone}${topSuffix}`
      : `${variant === "drawer" ? "中科院 " : ""}${metrics.casZone}区${topSuffix}`;
    const tooltip = isEn
      ? `CAS Q${metrics.casZone}${topSuffix}${categorySuffixEn}${
          metrics.jcrQuartile ? ` · JCR ${metrics.jcrQuartile}` : ""
        } · ${edition}`
      : `中科院 ${metrics.casZone}区${topSuffix}${categorySuffixZh}${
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
    const label = isEn ? `JCR ${q}` : q;
    const tooltip = `JCR ${q} · ${edition}`;
    if (q === "Q1") {
      return {
        label,
        tooltip,
        className:
          "border-[var(--amber-border)] bg-[var(--amber-soft)] text-[var(--amber)] font-semibold",
      };
    }
    if (q === "Q2") {
      return {
        label,
        tooltip,
        className:
          "border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent)] font-medium",
      };
    }
    if (q === "Q3") {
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

  return null;
}

export function JournalBadges({
  venue,
  metrics,
  variant = "card",
  className = "",
}: JournalBadgesProps) {
  const { isEn, tr } = useI18n();
  const rawVenue = (venue || "").trim();
  const displayName = (metrics?.canonicalName || rawVenue).trim();
  if (!displayName && !metrics) return null;

  const partition = metrics ? getPartitionBadgeSpec(metrics, variant, isEn) : null;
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
    journalTooltipParts.push(tr("原文刊名: {venue}", "Original venue: {venue}", { venue: rawVenue }));
  }
  if (metrics?.casCategory) {
    if (isEn) {
      const catEn = formatCasCategoryEn(metrics.casCategory);
      if (catEn) journalTooltipParts.push(`Category: ${catEn}`);
    } else {
      journalTooltipParts.push(`大类: ${metrics.casCategory}`);
    }
  }
  if (metrics?.issn) journalTooltipParts.push(`ISSN: ${metrics.issn}`);

  const ifEdition = metrics?.edition?.trim()
    ? isEn
      ? metrics.edition.trim().replace(/\s*\/\s*/g, " · ")
      : metrics.edition.trim()
    : "JCR 2024";
  const ifTooltip = ifText
    ? isEn
      ? `JCR Impact Factor ${ifText}${metrics?.jcrQuartile ? ` (${metrics.jcrQuartile})` : ""} · ${ifEdition}`
      : `JCR 影响因子 IF ${ifText}${metrics?.jcrQuartile ? ` (${metrics.jcrQuartile})` : ""} · ${ifEdition}`
    : twoYrText
      ? tr(
          "OpenAlex 2年篇均被引 ({val})，非 Clarivate JCR IF",
          "OpenAlex 2-yr mean citedness ({val}), not Clarivate JCR IF",
          { val: twoYrText },
        )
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
          <span className="text-[9.5px] text-[var(--text-muted)]">
            {tr("2yr引用", "2yr Cite")}
          </span>
          <span className="font-medium">{twoYrText}</span>
        </span>
      )}
    </div>
  );
}
