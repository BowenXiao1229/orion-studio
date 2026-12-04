export type PaperDateLocale = "zh-CN" | "en";

export type PaperDatePrecision = "day" | "month" | "year" | "unknown";

export interface PaperDateInput {
  publishedDate?: string | null;
  year?: number | null;
  createdAt?: string | null;
}

export interface PaperDateMeta {
  label: string;
  precision: PaperDatePrecision;
  publishedValue: string | null;
  publishedLine: string;
  collectedLocal: string | null;
  collectedLine: string | null;
  titleText: string;
}

const EN_MONTH_SHORT = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

const MS_PER_DAY = 86_400_000;

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function isValidYear(y: number): boolean {
  return Number.isInteger(y) && y >= 1000 && y <= 2999;
}

function isValidYmd(year: number, month: number, day: number): boolean {
  if (!isValidYear(year) || month < 1 || month > 12 || day < 1 || day > 31) {
    return false;
  }
  const probe = new Date(year, month - 1, day);
  return (
    probe.getFullYear() === year &&
    probe.getMonth() === month - 1 &&
    probe.getDate() === day
  );
}

function diffCalendarDays(
  fromYear: number,
  fromMonth: number,
  fromDay: number,
  toYear: number,
  toMonth: number,
  toDay: number,
): number {
  const fromEpoch = Date.UTC(fromYear, fromMonth - 1, fromDay);
  const toEpoch = Date.UTC(toYear, toMonth - 1, toDay);
  return Math.round((fromEpoch - toEpoch) / MS_PER_DAY);
}

interface ParsedPublishedDate {
  precision: PaperDatePrecision;
  year: number | null;
  month: number | null;
  day: number | null;
}

function parsePublishedDate(raw?: string | null): ParsedPublishedDate {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) {
    return { precision: "unknown", year: null, month: null, day: null };
  }

  // Year only: YYYY
  const yearOnly = /^(\d{4})$/.exec(trimmed);
  if (yearOnly) {
    const year = Number(yearOnly[1]);
    if (isValidYear(year)) {
      return { precision: "year", year, month: null, day: null };
    }
    return { precision: "unknown", year: null, month: null, day: null };
  }

  // Year and month only: YYYY-MM or YYYY/MM
  const yearMonth = /^(\d{4})[-/](\d{1,2})$/.exec(trimmed);
  if (yearMonth) {
    const year = Number(yearMonth[1]);
    const month = Number(yearMonth[2]);
    if (isValidYear(year) && month >= 1 && month <= 12) {
      return { precision: "month", year, month, day: null };
    }
    return { precision: "unknown", year: null, month: null, day: null };
  }

  // Date-only (YYYY-MM-DD, YYYY/MM/DD) or midnight UTC ISO (YYYY-MM-DDT00:00:00Z):
  // Treat strictly as calendar date in local time so UTC parsing never shifts by 1 day.
  const dateOnlyOrMidnight =
    /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[T\s]00:00:00(?:\.0+)?(?:Z|[+-]00:00)?)?$/i.exec(
      trimmed,
    );
  if (dateOnlyOrMidnight) {
    const year = Number(dateOnlyOrMidnight[1]);
    const month = Number(dateOnlyOrMidnight[2]);
    const day = Number(dateOnlyOrMidnight[3]);
    if (isValidYmd(year, month, day)) {
      return { precision: "day", year, month, day };
    }
    return { precision: "unknown", year: null, month: null, day: null };
  }

  // Full ISO timestamp with non-midnight time: convert to local calendar date.
  if (/^\d{4}[-/]\d{1,2}[-/]\d{1,2}[T\s]/.test(trimmed)) {
    const parsed = new Date(trimmed);
    if (!Number.isNaN(parsed.getTime())) {
      return {
        precision: "day",
        year: parsed.getFullYear(),
        month: parsed.getMonth() + 1,
        day: parsed.getDate(),
      };
    }
  }

  // Fallback for strings like "2025 Spring" that start with a 4-digit year
  const leadingYear = /^(\d{4})\b/.exec(trimmed);
  if (leadingYear) {
    const year = Number(leadingYear[1]);
    if (isValidYear(year)) {
      return { precision: "year", year, month: null, day: null };
    }
  }

  return { precision: "unknown", year: null, month: null, day: null };
}

function parseCreatedAt(raw?: string | null): Date | null {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return null;

  const dateOnly = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/.exec(trimmed);
  if (dateOnly) {
    const year = Number(dateOnly[1]);
    const month = Number(dateOnly[2]);
    const day = Number(dateOnly[3]);
    if (!isValidYmd(year, month, day)) return null;
    return new Date(year, month - 1, day);
  }

  const parsed = new Date(trimmed);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function formatLocalDateTime(date: Date): string {
  return (
    `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ` +
    `${pad2(date.getHours())}:${pad2(date.getMinutes())}`
  );
}

function resolveNumericYear(year?: number | null): number | null {
  if (typeof year !== "number" || !Number.isFinite(year)) return null;
  const truncated = Math.trunc(year);
  return isValidYear(truncated) ? truncated : null;
}

/**
 * Computes both the concise relative/precision-aware display label and the detailed
 * hover tooltip lines for a paper's publication date and collection timestamp.
 */
export function resolvePaperDateMeta(
  input: PaperDateInput,
  locale: PaperDateLocale = "zh-CN",
  now: Date = new Date(),
): PaperDateMeta {
  const isZh = locale !== "en";
  const nowY = now.getFullYear();
  const nowM = now.getMonth() + 1;
  const nowD = now.getDate();

  const pub = parsePublishedDate(input.publishedDate);
  const fallbackYear = resolveNumericYear(input.year);
  const effectiveYear = pub.year ?? fallbackYear;
  const createdDate = parseCreatedAt(input.createdAt);

  let label: string;

  if (pub.precision === "day" && pub.year !== null && pub.month !== null && pub.day !== null) {
    const diffDays = diffCalendarDays(nowY, nowM, nowD, pub.year, pub.month, pub.day);
    if (diffDays === 0) {
      label = isZh ? "今天" : "Today";
    } else if (diffDays === 1) {
      label = isZh ? "昨天" : "Yesterday";
    } else if (diffDays < 0) {
      if (pub.year === nowY && pub.month === nowM) {
        label = isZh ? "本月" : "This month";
      } else {
        label = `${pub.year}-${pad2(pub.month)}-${pad2(pub.day)}`;
      }
    } else if (diffDays < 30) {
      label = isZh ? `${diffDays}天前` : `${diffDays}d ago`;
    } else if (diffDays < 365) {
      const months = Math.floor(diffDays / 30);
      label = isZh ? `${months}个月前` : `${months}mo ago`;
    } else {
      const years = Math.floor(diffDays / 365);
      label = isZh ? `${years}年前` : `${years}y ago`;
    }
  } else if (pub.precision === "month" && pub.year !== null && pub.month !== null) {
    const monthDiff = (nowY - pub.year) * 12 + (nowM - pub.month);
    if (monthDiff === 0) {
      label = isZh ? "本月" : "This month";
    } else if (monthDiff === 1) {
      label = isZh ? "上月" : "Last month";
    } else {
      label = isZh
        ? `${pub.year}年${pub.month}月`
        : `${EN_MONTH_SHORT[pub.month - 1]} ${pub.year}`;
    }
  } else if (effectiveYear !== null && effectiveYear !== nowY) {
    // Past or future year with unknown month/day: never mislabel as "This week" / "This month"
    label = isZh ? `${effectiveYear}年` : String(effectiveYear);
  } else if (createdDate !== null) {
    const cY = createdDate.getFullYear();
    const cM = createdDate.getMonth() + 1;
    const cD = createdDate.getDate();
    const createdDiffDays = diffCalendarDays(nowY, nowM, nowD, cY, cM, cD);
    if (createdDiffDays >= 0 && createdDiffDays < 7) {
      label = isZh ? "本周" : "This week";
    } else if ((cY === nowY && cM === nowM) || (createdDiffDays >= 0 && createdDiffDays < 30)) {
      label = isZh ? "本月" : "This month";
    } else if (cY === nowY || effectiveYear === nowY) {
      label = isZh ? "今年" : "This year";
    } else if (createdDiffDays < 0) {
      label =
        effectiveYear !== null
          ? isZh
            ? `${effectiveYear}年`
            : String(effectiveYear)
          : isZh
            ? "近期"
            : "Recent";
    } else {
      label = isZh ? `${cY}年` : String(cY);
    }
  } else if (effectiveYear !== null) {
    label = isZh ? `${effectiveYear}年` : String(effectiveYear);
  } else {
    label = isZh ? "近期" : "Recent";
  }

  let publishedValue: string | null = null;
  let publishedLine: string;

  if (pub.precision === "day" && pub.year !== null && pub.month !== null && pub.day !== null) {
    publishedValue = `${pub.year}-${pad2(pub.month)}-${pad2(pub.day)}`;
    publishedLine = isZh ? `发表日期：${publishedValue}` : `Published: ${publishedValue}`;
  } else if (pub.precision === "month" && pub.year !== null && pub.month !== null) {
    publishedValue = `${pub.year}-${pad2(pub.month)}`;
    publishedLine = isZh
      ? `发表日期：${publishedValue}（未知具体日）`
      : `Published: ${publishedValue} (day unknown)`;
  } else if (effectiveYear !== null) {
    publishedValue = String(effectiveYear);
    publishedLine = isZh
      ? `发表日期：${effectiveYear}年（未知具体日期）`
      : `Published: ${effectiveYear} (exact date unknown)`;
  } else {
    publishedLine = isZh
      ? "发表日期：未知具体发表日期"
      : "Published: Exact publication date unknown";
  }

  const collectedLocal = createdDate ? formatLocalDateTime(createdDate) : null;
  const collectedLine = collectedLocal
    ? isZh
      ? `收录时间：${collectedLocal}`
      : `Collected: ${collectedLocal}`
    : null;
  const titleText = collectedLine ? `${publishedLine}\n${collectedLine}` : publishedLine;

  return {
    label,
    precision: pub.precision,
    publishedValue,
    publishedLine,
    collectedLocal,
    collectedLine,
    titleText,
  };
}

/**
 * Convenience helper returning just the display label for a paper's date.
 */
export function formatPaperRelativeDate(
  input: PaperDateInput,
  locale: PaperDateLocale = "zh-CN",
  now: Date = new Date(),
): string {
  return resolvePaperDateMeta(input, locale, now).label;
}
