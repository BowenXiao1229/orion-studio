import { useEffect, useMemo, useRef } from "react";
import * as echarts from "echarts";
import { Filter, Sparkles, X } from "lucide-react";
import type { ResearchTopic, Scholar, ScholarPaper } from "../../types/orion";
import { useI18n } from "../I18nContext";
import { ActivePill, AnimatedNumber } from "../Motion";
import { getChartThemePalette } from "../SharedUi";
import {
  extractMonthKey,
  getLast12Months,
  useOrionContrast,
  type ResolvedTheme,
} from "./useOrionTheme";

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
];

export type TimeWindowKey = "30d" | "90d" | "1y" | "all";

interface ScholarAnalyticsProps {
  scholars: Scholar[];
  papers: ScholarPaper[];
  topics: ResearchTopic[];
  theme: ResolvedTheme;
  timeWindow: TimeWindowKey;
  onTimeWindowChange: (w: TimeWindowKey) => void;
  selectedScholarId: string | null;
  onSelectScholarId: (id: string | null) => void;
  selectedTopic: string | null;
  onSelectTopic: (topic: string | null) => void;
  selectedMonthKey: string | null;
  onSelectMonthKey: (monthKey: string | null) => void;
  relevantOnly: boolean;
  onRelevantOnlyChange: (v: boolean) => void;
  onInspectPaper: (paper: ScholarPaper) => void;
  filteredCount: number;
}

export function ScholarAnalytics({
  scholars,
  papers,
  topics,
  theme,
  timeWindow,
  onTimeWindowChange,
  selectedScholarId,
  onSelectScholarId,
  selectedTopic,
  onSelectTopic,
  selectedMonthKey,
  onSelectMonthKey,
  relevantOnly,
  onRelevantOnlyChange,
  onInspectPaper,
  filteredCount,
}: ScholarAnalyticsProps) {
  const { locale, isEn, tr } = useI18n();
  const contrast = useOrionContrast();
  const heatmapRef = useRef<HTMLDivElement | null>(null);
  const heatmapChartRef = useRef<echarts.ECharts | null>(null);
  const monthlyRef = useRef<HTMLDivElement | null>(null);
  const monthlyChartRef = useRef<echarts.ECharts | null>(null);

  const months = useMemo(() => getLast12Months(), []);
  const localizedMonths = useMemo(
    () =>
      months.map((m) => {
        const mNum = Number(m.key.slice(5, 7));
        return {
          ...m,
          displayLabel: isEn ? (EN_MONTH_SHORT[mNum - 1] ?? m.label) : m.label,
        };
      }),
    [months, isEn],
  );
  const monthIndexMap = useMemo(() => {
    const map = new Map<string, number>();
    months.forEach((m, idx) => map.set(m.key, idx));
    return map;
  }, [months]);

  // Top 12 scholars sorted by citations / activity for heatmap rows
  const heatmapScholars = useMemo(() => {
    const sorted = [...scholars].sort(
      (a, b) => b.citationsCount - a.citationsCount || b.worksCount - a.worksCount,
    );
    return sorted.slice(0, 12);
  }, [scholars]);

  // Heatmap matrix data: [monthIdx, scholarIdx, count]
  const heatmapStats = useMemo(() => {
    const scholarIndexMap = new Map<string, number>();
    heatmapScholars.forEach((s, idx) => scholarIndexMap.set(s.id, idx));

    const grid = new Map<string, number>();
    let maxCount = 0;

    for (const p of papers) {
      if (!p.scholarId) continue;
      const sIdx = scholarIndexMap.get(p.scholarId);
      if (sIdx === undefined) continue;
      const mKey = extractMonthKey(p.publishedDate, p.createdAt, p.year);
      if (!mKey) continue;
      const mIdx = monthIndexMap.get(mKey);
      if (mIdx === undefined) continue;
      const cellKey = `${mIdx}:${sIdx}`;
      const next = (grid.get(cellKey) ?? 0) + 1;
      grid.set(cellKey, next);
      if (next > maxCount) maxCount = next;
    }

    const cells: [number, number, number][] = [];
    for (let sIdx = 0; sIdx < heatmapScholars.length; sIdx += 1) {
      for (let mIdx = 0; mIdx < months.length; mIdx += 1) {
        cells.push([mIdx, sIdx, grid.get(`${mIdx}:${sIdx}`) ?? 0]);
      }
    }

    return { cells, maxCount: Math.max(1, maxCount) };
  }, [heatmapScholars, papers, months, monthIndexMap]);

  // Monthly stacked bar series (Orange = hits my topic, Blue = other)
  const monthlyStats = useMemo(() => {
    const hitCounts = new Array<number>(months.length).fill(0);
    const otherCounts = new Array<number>(months.length).fill(0);
    let undatedCount = 0;

    for (const p of papers) {
      const mKey = extractMonthKey(p.publishedDate, p.createdAt, p.year);
      const mIdx = mKey ? monthIndexMap.get(mKey) : undefined;
      if (mIdx === undefined) {
        undatedCount += 1;
        continue;
      }
      if (p.matchedTopics.length > 0 || p.relevanceScore >= 60) {
        hitCounts[mIdx] += 1;
      } else {
        otherCounts[mIdx] += 1;
      }
    }

    const totals = hitCounts.map((h, i) => h + otherCounts[i]);
    const peakVal = Math.max(0, ...totals);
    const peakIdx = totals.indexOf(peakVal);

    return { hitCounts, otherCounts, totals, peakVal, peakIdx, undatedCount };
  }, [papers, months, monthIndexMap]);

  // Topic distribution horizontal bars
  const topicDistribution = useMemo(() => {
    const counts = new Map<string, number>();
    for (const t of topics) {
      counts.set(t.name, 0);
    }
    for (const p of papers) {
      if (p.matchedTopics.length > 0) {
        for (const t of p.matchedTopics) {
          counts.set(t, (counts.get(t) ?? 0) + 1);
        }
      } else if (p.venue) {
        // Group untagged papers loosely only if topics empty
      }
    }
    const entries = [...counts.entries()]
      .filter(([, count]) => count > 0 || topics.some((t) => t.name === ""))
      .sort((a, b) => b[1] - a[1])
      .slice(0, 10);

    // If no papers matched topics yet, still show configured topics with 0
    if (entries.length === 0 && topics.length > 0) {
      return topics.slice(0, 8).map((t) => ({ name: t.name, count: 0 }));
    }
    return entries.map(([name, count]) => ({ name, count }));
  }, [papers, topics]);

  const maxTopicCount = useMemo(
    () => Math.max(1, ...topicDistribution.map((t) => t.count)),
    [topicDistribution],
  );

  // Recent papers hitting my topics
  const recentHits = useMemo(() => {
    return [...papers]
      .filter((p) => p.matchedTopics.length > 0 || p.relevanceScore >= 65)
      .sort((a, b) => {
        const da = (a.publishedDate || a.createdAt || "").localeCompare(
          b.publishedDate || b.createdAt || "",
        );
        return -da;
      })
      .slice(0, 7);
  }, [papers]);

  // Init & update Heatmap ECharts on the dedicated always-mounted empty leaf container
  const hasHeatmapScholars = heatmapScholars.length > 0;
  useEffect(() => {
    if (!hasHeatmapScholars) return;
    const el = heatmapRef.current;
    if (!el) return;

    let disposed = false;
    let resizeRafId: number | null = null;

    const existing = echarts.getInstanceByDom(el);
    if (existing && !existing.isDisposed()) {
      existing.dispose();
    }

    const chart = echarts.init(el);
    heatmapChartRef.current = chart;

    const ro = new ResizeObserver(() => {
      if (disposed || chart.isDisposed()) return;
      if (resizeRafId !== null) window.cancelAnimationFrame(resizeRafId);
      resizeRafId = window.requestAnimationFrame(() => {
        resizeRafId = null;
        if (!disposed && !chart.isDisposed() && el.clientWidth > 0 && el.clientHeight > 0) {
          chart.resize();
        }
      });
    });
    ro.observe(el);

    return () => {
      disposed = true;
      if (resizeRafId !== null) {
        window.cancelAnimationFrame(resizeRafId);
        resizeRafId = null;
      }
      ro.disconnect();
      if (!chart.isDisposed()) {
        chart.dispose();
      }
      if (heatmapChartRef.current === chart) {
        heatmapChartRef.current = null;
      }
    };
  }, [hasHeatmapScholars]);

  useEffect(() => {
    const chart = heatmapChartRef.current;
    if (!chart || chart.isDisposed() || !hasHeatmapScholars) return;
    const isDark = theme === "dark";
    const chartPalette = getChartThemePalette(theme, contrast);

    const yNames = heatmapScholars.map((s) =>
      s.name.length > 18 ? `${s.name.slice(0, 17)}…` : s.name,
    );

    const palette = isDark
      ? contrast === "strong"
        ? ["#1c1c1c", "#1b3a63", "#23538f", "#357fd1", "#4c96eb", "#9bc7fb"]
        : ["#1f1f1f", "#183354", "#1f4b7e", "#2f75c3", "#4c96eb", "#8ec0f8"]
      : ["#f1f5f9", "#dbeafe", "#93c5fd", "#60a5fa", "#2563eb", "#1d4ed8"];

    const reduced =
      typeof window !== "undefined" &&
      window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

    const option: echarts.EChartsOption = {
      animation: !reduced,
      animationDuration: reduced ? 0 : 650,
      animationEasing: "cubicOut",
      tooltip: {
        position: "top",
        backgroundColor: chartPalette.tooltipBg,
        borderColor: chartPalette.tooltipBorder,
        borderWidth: 1,
        textStyle: {
          color: chartPalette.tooltipText,
          fontSize: 12,
        },
        formatter: (params: unknown) => {
          const p = params as { value?: [number, number, number] };
          if (!p?.value) return "";
          const [mIdx, sIdx, count] = p.value;
          const scholar = heatmapScholars[sIdx];
          const month = months[mIdx];
          if (isEn) {
            return `<div style="font-weight:600;margin-bottom:2px">${scholar?.name ?? ""}</div>
            <div style="opacity:0.8">${month?.key ?? ""}: <b>${count}</b> ${count === 1 ? "paper" : "papers"}</div>
            <div style="font-size:11px;opacity:0.6;margin-top:2px">Click cell to filter this scholar &amp; month</div>`;
          }
          return `<div style="font-weight:600;margin-bottom:2px">${scholar?.name ?? ""}</div>
            <div style="opacity:0.8">${month?.key ?? ""}：<b>${count}</b> 篇论文</div>
            <div style="font-size:11px;opacity:0.6;margin-top:2px">点击格子筛选该学者该月论文</div>`;
        },
      },
      grid: {
        top: 26,
        bottom: 8,
        left: 118,
        right: 12,
      },
      xAxis: {
        type: "category",
        position: "top",
        data: localizedMonths.map((m) => m.displayLabel),
        axisLine: { show: false },
        axisTick: { show: false },
        axisLabel: {
          color: chartPalette.textSecondary,
          fontSize: 11,
        },
        splitArea: { show: false },
      },
      yAxis: {
        type: "category",
        inverse: true,
        data: yNames,
        axisLine: { show: false },
        axisTick: { show: false },
        axisLabel: {
          color: isDark
            ? contrast === "strong"
              ? "#ffffff"
              : "#d4d4d4"
            : chartPalette.textSecondary,
          fontSize: 11,
          margin: 10,
        },
        splitArea: { show: false },
      },
      visualMap: {
        show: false,
        min: 0,
        max: heatmapStats.maxCount,
        inRange: {
          color: palette,
        },
      },
      series: [
        {
          name: tr("月度产出", "Monthly Output"),
          type: "heatmap",
          data: heatmapStats.cells.map(([mIdx, sIdx, val]) => {
            const scholar = heatmapScholars[sIdx];
            const month = months[mIdx];
            const isActive =
              selectedScholarId === scholar?.id && selectedMonthKey === month?.key;
            return {
              value: [mIdx, sIdx, val],
              itemStyle: {
                borderRadius: 4,
                borderColor: isActive ? "#f97316" : chartPalette.surfaceBg,
                borderWidth: isActive ? 2 : 2.5,
              },
            };
          }),
          emphasis: {
            itemStyle: {
              borderColor: chartPalette.accent,
              borderWidth: 1.5,
            },
          },
        },
      ],
    };

    chart.setOption(option, true);

    chart.off("click");
    chart.on("click", (params: unknown) => {
      const p = params as { value?: [number, number, number] };
      if (!p?.value) return;
      const [mIdx, sIdx] = p.value;
      const scholar = heatmapScholars[sIdx];
      const month = months[mIdx];
      if (!scholar || !month) return;
      if (selectedScholarId === scholar.id && selectedMonthKey === month.key) {
        onSelectScholarId(null);
        onSelectMonthKey(null);
      } else {
        onSelectScholarId(scholar.id);
        onSelectMonthKey(month.key);
      }
    });

    return () => {
      if (!chart.isDisposed()) {
        chart.off("click");
      }
    };
  }, [
    hasHeatmapScholars,
    heatmapScholars,
    heatmapStats,
    months,
    localizedMonths,
    theme,
    contrast,
    locale,
    isEn,
    tr,
    selectedScholarId,
    selectedMonthKey,
    onSelectScholarId,
    onSelectMonthKey,
  ]);

  // Init & update Monthly Stacked Bar ECharts
  useEffect(() => {
    const el = monthlyRef.current;
    if (!el) return;

    let disposed = false;
    let resizeRafId: number | null = null;

    const existing = echarts.getInstanceByDom(el);
    if (existing && !existing.isDisposed()) {
      existing.dispose();
    }

    const chart = echarts.init(el);
    monthlyChartRef.current = chart;

    const ro = new ResizeObserver(() => {
      if (disposed || chart.isDisposed()) return;
      if (resizeRafId !== null) window.cancelAnimationFrame(resizeRafId);
      resizeRafId = window.requestAnimationFrame(() => {
        resizeRafId = null;
        if (!disposed && !chart.isDisposed() && el.clientWidth > 0 && el.clientHeight > 0) {
          chart.resize();
        }
      });
    });
    ro.observe(el);

    return () => {
      disposed = true;
      if (resizeRafId !== null) {
        window.cancelAnimationFrame(resizeRafId);
        resizeRafId = null;
      }
      ro.disconnect();
      if (!chart.isDisposed()) {
        chart.dispose();
      }
      if (monthlyChartRef.current === chart) {
        monthlyChartRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    const chart = monthlyChartRef.current;
    if (!chart || chart.isDisposed()) return;
    const isDark = theme === "dark";
    const chartPalette = getChartThemePalette(theme, contrast);

    const reduced =
      typeof window !== "undefined" &&
      window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

    const option: echarts.EChartsOption = {
      animation: !reduced,
      animationDuration: reduced ? 0 : 650,
      animationEasing: "cubicOut",
      tooltip: {
        trigger: "axis",
        axisPointer: { type: "shadow" },
        backgroundColor: chartPalette.tooltipBg,
        borderColor: chartPalette.tooltipBorder,
        borderWidth: 1,
        textStyle: {
          color: chartPalette.tooltipText,
          fontSize: 12,
        },
      },
      grid: {
        top: 24,
        bottom: 24,
        left: 30,
        right: 10,
      },
      xAxis: {
        type: "category",
        data: localizedMonths.map((m) => m.displayLabel),
        axisLine: { show: false },
        axisTick: { show: false },
        axisLabel: {
          color: chartPalette.textSecondary,
          fontSize: 11,
        },
      },
      yAxis: {
        type: "value",
        splitNumber: 2,
        axisLine: { show: false },
        axisTick: { show: false },
        axisLabel: {
          color: chartPalette.textMuted,
          fontSize: 11,
        },
        splitLine: {
          lineStyle: {
            color: isDark
              ? contrast === "strong"
                ? "rgba(255, 255, 255, 0.16)"
                : "rgba(255, 255, 255, 0.08)"
              : contrast === "strong"
                ? "rgba(15, 23, 42, 0.16)"
                : "rgba(15, 23, 42, 0.08)",
            type: "dashed",
          },
        },
      },
      series: [
        {
          name: tr("触及我的课题", "Topic Hits"),
          type: "bar",
          stack: "output",
          barWidth: "56%",
          data: monthlyStats.hitCounts,
          itemStyle: {
            color: "#f97316",
            borderRadius: [0, 0, 3, 3],
          },
        },
        {
          name: tr("其他", "Other"),
          type: "bar",
          stack: "output",
          barWidth: "56%",
          data: monthlyStats.otherCounts.map((val, idx) => {
            const total = monthlyStats.totals[idx];
            const showTop =
              total > 0 && (idx === monthlyStats.peakIdx || idx === months.length - 1);
            return {
              value: val,
              label: {
                show: showTop,
                position: "top",
                formatter: `${total}`,
                color: isDark
                  ? contrast === "strong"
                    ? "#ffffff"
                    : "#d4d4d4"
                  : chartPalette.textSecondary,
                fontSize: 11,
                fontWeight: 600,
              },
            };
          }),
          itemStyle: {
            color: chartPalette.accent,
            borderRadius: [4, 4, 0, 0],
          },
        },
      ],
    };

    chart.setOption(option, true);

    chart.off("click");
    chart.on("click", (params: unknown) => {
      const p = params as { dataIndex?: number };
      if (typeof p?.dataIndex !== "number") return;
      const month = months[p.dataIndex];
      if (!month) return;
      onSelectMonthKey(selectedMonthKey === month.key ? null : month.key);
    });

    return () => {
      if (!chart.isDisposed()) {
        chart.off("click");
      }
    };
  }, [
    monthlyStats,
    months,
    localizedMonths,
    theme,
    contrast,
    locale,
    tr,
    selectedMonthKey,
    onSelectMonthKey,
  ]);

  const legendColors =
    theme === "dark"
      ? contrast === "strong"
        ? ["#1c1c1c", "#1b3a63", "#23538f", "#357fd1", "#4c96eb", "#9bc7fb"]
        : ["#1f1f1f", "#183354", "#1f4b7e", "#2f75c3", "#4c96eb", "#8ec0f8"]
      : ["#f1f5f9", "#dbeafe", "#93c5fd", "#60a5fa", "#2563eb", "#1d4ed8"];

  const heatmapHeight = Math.max(210, heatmapScholars.length * 26 + 44);

  return (
    <section className="space-y-4">
      {/* Unified Filter Bar (Ref 2 top strip) */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <span className="text-sm font-semibold text-[var(--text-primary)]">
          {tr("动态分析", "Activity Analytics")}
        </span>
        <span className="text-xs tabular-nums text-[var(--text-muted)]">
          {isEn ? (
            <>
              <strong className="text-[var(--text-primary)]">
                <AnimatedNumber value={filteredCount} />
              </strong>{" "}
              {filteredCount === 1 ? "paper" : "papers"}
            </>
          ) : (
            <>
              当前{" "}
              <strong className="text-[var(--text-primary)]">
                <AnimatedNumber value={filteredCount} />
              </strong>{" "}
              篇
            </>
          )}
        </span>
      </div>

      <div
        className="flex flex-wrap items-center gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2"
      >
        {/* Time window segmented control */}
        <div className="flex items-center rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-0.5 text-xs">
          {(
            [
              { key: "30d", label: tr("30 天", "30d") },
              { key: "90d", label: tr("90 天", "90d") },
              { key: "1y", label: tr("1 年", "1y") },
              { key: "all", label: tr("全部", "All") },
            ] as const
          ).map((item) => {
            const active = timeWindow === item.key;
            return (
              <button
                key={item.key}
                type="button"
                data-ripple="true"
                onClick={() => onTimeWindowChange(item.key)}
                className={`relative rounded-md px-2.5 py-1 font-medium transition-colors ${
                  active
                    ? "text-[var(--text-primary)]"
                    : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                }`}
              >
                {active && (
                  <ActivePill
                    layoutId="analytics-time-pill"
                    className="pointer-events-none absolute inset-0 rounded-md bg-[var(--bg-elevated)] shadow-xs"
                  />
                )}
                <span className="relative z-10">{item.label}</span>
              </button>
            );
          })}
        </div>

        {/* Scholar dropdown */}
        <select
          value={selectedScholarId ?? ""}
          onChange={(e) => onSelectScholarId(e.target.value || null)}
          className="h-7 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
        >
          <option value="">{tr("全部学者", "All Scholars")}</option>
          {scholars.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name}
            </option>
          ))}
        </select>

        {/* Topic dropdown */}
        <select
          value={selectedTopic ?? ""}
          onChange={(e) => onSelectTopic(e.target.value || null)}
          className="h-7 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
        >
          <option value="">{tr("全部主题", "All Topics")}</option>
          {topics.map((t) => (
            <option key={t.id} value={t.name}>
              {t.name}
            </option>
          ))}
        </select>

        {/* All / Relevant toggle */}
        <div className="flex items-center rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-0.5 text-xs">
          <button
            type="button"
            data-ripple="true"
            onClick={() => onRelevantOnlyChange(false)}
            className={`relative rounded-md px-2.5 py-1 transition-colors ${
              !relevantOnly
                ? "font-medium text-[var(--text-primary)]"
                : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
            }`}
          >
            {!relevantOnly && (
              <ActivePill
                layoutId="analytics-rel-pill"
                className="pointer-events-none absolute inset-0 rounded-md bg-[var(--bg-elevated)] shadow-xs"
              />
            )}
            <span className="relative z-10">{tr("全部", "All")}</span>
          </button>
          <button
            type="button"
            data-ripple="true"
            onClick={() => onRelevantOnlyChange(true)}
            className={`relative rounded-md px-2.5 py-1 transition-colors ${
              relevantOnly
                ? "font-medium text-[var(--amber,#f97316)]"
                : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
            }`}
          >
            {relevantOnly && (
              <ActivePill
                layoutId="analytics-rel-pill"
                className="pointer-events-none absolute inset-0 rounded-md bg-orange-500/15"
              />
            )}
            <span className="relative z-10">{tr("触及我的课题", "Topic Hits")}</span>
          </button>
        </div>

        {/* Quick Topic pills */}
        {topics.slice(0, 4).map((t) => {
          const active = selectedTopic === t.name;
          return (
            <button
              key={t.id}
              type="button"
              onClick={() => onSelectTopic(active ? null : t.name)}
              className={`rounded-md border px-2 py-1 text-xs transition-colors ${
                active
                  ? "border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--accent)]"
                  : "border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[var(--text-secondary)] hover:border-[var(--border-strong)]"
              }`}
            >
              {t.name}
            </button>
          );
        })}

        {/* Active month filter pill */}
        {selectedMonthKey && (
          <button
            type="button"
            onClick={() => onSelectMonthKey(null)}
            className="inline-flex items-center gap-1 rounded-md border border-orange-500/40 bg-orange-500/10 px-2 py-1 text-xs text-[var(--amber,#f97316)]"
          >
            <Filter className="h-3 w-3" />
            {tr("月份: {month}", "Month: {month}", { month: selectedMonthKey })}
            <X className="h-3 w-3" />
          </button>
        )}
      </div>

      {/* Main 2-column Analytics Grid (Ref 2: 7:5 proportion) */}
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-12">
        {/* LEFT COLUMN (Heatmap + Topic Distribution) */}
        <div className="space-y-4 xl:col-span-7">
          <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
            <div className="mb-2 flex items-center justify-between gap-2">
              <h3 className="text-sm font-semibold text-[var(--text-primary)]">
                {tr("发表热力图", "Publication Heatmap")}
              </h3>
              {selectedMonthKey && (
                <button
                  type="button"
                  onClick={() => {
                    onSelectMonthKey(null);
                    onSelectScholarId(null);
                  }}
                  className="text-xs text-[var(--accent)] hover:underline"
                >
                  {tr("清除筛选", "Clear Filter")}
                </button>
              )}
            </div>

            {/* Dedicated empty leaf ECharts mount + sibling empty-state overlay */}
            <div
              className="relative w-full"
              style={{ height: `${hasHeatmapScholars ? heatmapHeight : 192}px` }}
            >
              <div
                ref={heatmapRef}
                aria-hidden={!hasHeatmapScholars}
                className={`h-full w-full ${hasHeatmapScholars ? "" : "invisible pointer-events-none"}`}
              />
              {!hasHeatmapScholars && (
                <div className="absolute inset-0 flex items-center justify-center bg-[var(--bg-surface)] text-xs text-[var(--text-muted)]">
                  {tr("暂无学者数据", "No scholar data yet")}
                </div>
              )}
            </div>
            {hasHeatmapScholars && (
              <div className="mt-2 flex items-center justify-end gap-1.5 text-[11px] text-[var(--text-muted)]">
                <span>0</span>
                {legendColors.map((c) => (
                  <span
                    key={c}
                    className="inline-block h-2.5 w-2.5 rounded-[2px]"
                    style={{ backgroundColor: c }}
                  />
                ))}
                <span className="tabular-nums">
                  {isEn
                    ? `${heatmapStats.maxCount} ${heatmapStats.maxCount === 1 ? "paper" : "papers"}`
                    : `${heatmapStats.maxCount} 篇`}
                </span>
              </div>
            )}

            {/* Topic Distribution */}
            <div className="mt-5 border-t border-[var(--border-subtle)] pt-4">
              <div className="mb-3 flex items-center justify-between">
                <h4 className="text-sm font-semibold text-[var(--text-primary)]">
                  {tr("主题分布", "Topic Distribution")}
                </h4>
                {selectedTopic && (
                  <button
                    type="button"
                    onClick={() => onSelectTopic(null)}
                    className="text-xs text-[var(--accent)] hover:underline"
                  >
                    {tr("显示全部", "Show All")}
                  </button>
                )}
              </div>

              {topicDistribution.length === 0 ? (
                <div className="py-6 text-center text-xs text-[var(--text-muted)]">
                  {tr("暂无匹配主题", "No matching topics")}
                </div>
              ) : (
                <div className="space-y-2.5">
                  {topicDistribution.map((item) => {
                    const pct = Math.max(4, Math.round((item.count / maxTopicCount) * 100));
                    const active = selectedTopic === item.name;
                    return (
                      <button
                        key={item.name}
                        type="button"
                        onClick={() => onSelectTopic(active ? null : item.name)}
                        className={`group flex w-full items-center gap-3 rounded-lg px-2 py-1 text-left transition-colors ${
                          active
                            ? "bg-[var(--accent-soft)]"
                            : "hover:bg-[var(--bg-hover)]"
                        }`}
                      >
                        <span
                          className={`w-40 shrink-0 truncate text-xs ${
                            active
                              ? "font-semibold text-[var(--accent)]"
                              : "text-[var(--text-secondary)] group-hover:text-[var(--text-primary)]"
                          }`}
                          title={item.name}
                        >
                          {item.name}
                        </span>
                        <div className="h-2 flex-1 overflow-hidden rounded-full bg-[var(--bg-elevated)]">
                          <div
                            className="h-full rounded-full transition-all duration-300"
                            style={{
                              width: `${item.count === 0 ? 0 : pct}%`,
                              backgroundColor: active ? "#60a5fa" : "#3b82f6",
                            }}
                          />
                        </div>
                        <span className="w-10 shrink-0 text-right text-xs font-medium tabular-nums text-[var(--text-muted)]">
                          <AnimatedNumber value={item.count} />
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        </div>

        {/* RIGHT COLUMN (Monthly Stacked Output + Recent Hits My Topic) */}
        <div className="flex flex-col gap-4 xl:col-span-5">
          <div className="flex flex-1 flex-col rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
            <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-sm font-semibold text-[var(--text-primary)]">
                {tr("每月产出", "Monthly Output")}
              </h3>
              <div className="flex items-center gap-3 text-[11px] text-[var(--text-secondary)]">
                <span className="inline-flex items-center gap-1.5">
                  <span className="h-2.5 w-2.5 rounded-[2px] bg-[#f97316]" />
                  {tr("触及我的课题", "Topic Hits")}
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <span className="h-2.5 w-2.5 rounded-[2px] bg-[#3b82f6]" />
                  {tr("其他", "Other")}
                </span>
                {monthlyStats.undatedCount > 0 && (
                  <span className="text-[var(--text-muted)]">
                    {tr("无月份 {n}", "Undated {n}", { n: monthlyStats.undatedCount })}
                  </span>
                )}
              </div>
            </div>

            <div ref={monthlyRef} className="h-52 w-full" />

            {/* Recent Hits My Topic */}
            <div className="mt-4 flex-1 border-t border-[var(--border-subtle)] pt-4">
              <div className="mb-2.5 flex items-center justify-between">
                <h4 className="flex items-center gap-1.5 text-sm font-semibold text-[var(--text-primary)]">
                  <Sparkles className="h-3.5 w-3.5 text-[#f97316]" />
                  {tr("最近触及我的课题", "Recent Topic Hits")}
                </h4>
                <span className="text-xs tabular-nums text-[var(--text-muted)]">
                  <AnimatedNumber value={recentHits.length} />{" "}
                  {isEn ? (recentHits.length === 1 ? "paper" : "papers") : "篇"}
                </span>
              </div>

              {recentHits.length === 0 ? (
                <div className="rounded-lg border border-dashed border-[var(--border-subtle)] py-8 text-center text-xs text-[var(--text-muted)]">
                  {tr("暂无命中论文", "No matching papers yet")}
                </div>
              ) : (
                <div className="space-y-2">
                  {recentHits.map((paper) => {
                    const shortDate = (paper.publishedDate || paper.createdAt || "").slice(5, 10);
                    return (
                      <button
                        key={paper.id}
                        type="button"
                        onClick={() => onInspectPaper(paper)}
                        title={paper.keyTakeaway || paper.aiSummary || paper.title}
                        className="group block w-full rounded-r-lg border-l-2 border-l-[#f97316] bg-[var(--bg-canvas)]/55 px-3 py-2 text-left transition-colors hover:bg-[var(--bg-hover)]"
                      >
                        <div className="truncate text-xs font-medium text-[var(--text-primary)] group-hover:text-[var(--accent)]">
                          {paper.title}
                        </div>
                        <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px] text-[var(--text-muted)]">
                          <span className="tabular-nums">{shortDate || tr("近期", "Recent")}</span>
                          {paper.matchedTopics.length > 0 && (
                            <>
                              <span>·</span>
                              <span className="truncate text-[#f97316]">
                                {paper.matchedTopics.join(" / ")}
                              </span>
                            </>
                          )}
                          {paper.scholarName && (
                            <>
                              <span>·</span>
                              <span className="truncate">{paper.scholarName}</span>
                            </>
                          )}
                        </div>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
