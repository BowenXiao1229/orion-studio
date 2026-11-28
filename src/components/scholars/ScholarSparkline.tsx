import { useEffect, useRef } from "react";
import * as echarts from "echarts";
import { useI18n } from "../I18nContext";
import type { ResolvedTheme } from "./useOrionTheme";

interface ScholarSparklineProps {
  data: number[];
  labels: string[];
  theme: ResolvedTheme;
  accentColor?: string;
}

export function ScholarSparkline({
  data,
  labels,
  theme,
  accentColor = "#3b82f6",
}: ScholarSparklineProps) {
  const { locale, isEn } = useI18n();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const chartRef = useRef<echarts.ECharts | null>(null);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const chart = echarts.init(el, undefined, { renderer: "svg" });
    chartRef.current = chart;

    const ro = new ResizeObserver(() => {
      chart.resize();
    });
    ro.observe(el);

    return () => {
      ro.disconnect();
      chart.dispose();
      chartRef.current = null;
    };
  }, []);

  useEffect(() => {
    const chart = chartRef.current;
    if (!chart) return;

    const safeData = data.length > 0 ? data : [0, 0, 0, 0, 0, 0];
    const maxVal = Math.max(1, ...safeData);
    const isDark = theme === "dark";

    const reduced =
      typeof window !== "undefined" &&
      window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

    const option: echarts.EChartsOption = {
      animation: !reduced,
      animationDuration: reduced ? 0 : 650,
      animationEasing: "cubicOut",
      grid: { left: 2, right: 6, top: 6, bottom: 4 },
      tooltip: {
        trigger: "axis",
        confine: true,
        backgroundColor: isDark ? "#181c26" : "#ffffff",
        borderColor: isDark ? "#2a3142" : "#e2e8f0",
        borderWidth: 1,
        padding: [4, 8],
        textStyle: {
          color: isDark ? "#f1f5f9" : "#0f172a",
          fontSize: 11,
        },
        formatter: (params: unknown) => {
          const arr = Array.isArray(params) ? params : [params];
          const item = arr[0] as { name?: string; value?: number } | undefined;
          if (!item) return "";
          const count = item.value ?? 0;
          return isEn
            ? `${item.name ?? ""}: <b>${count}</b> ${count === 1 ? "paper" : "papers"}`
            : `${item.name ?? ""}：<b>${count}</b> 篇`;
        },
      },
      xAxis: {
        type: "category",
        show: false,
        boundaryGap: false,
        data: labels.length === safeData.length ? labels : safeData.map((_, i) => `${i + 1}`),
      },
      yAxis: {
        type: "value",
        show: false,
        min: 0,
        max: maxVal * 1.15,
      },
      series: [
        {
          type: "line",
          smooth: 0.35,
          data: safeData,
          showSymbol: false,
          symbol: "circle",
          symbolSize: 5,
          lineStyle: {
            width: 1.8,
            color: accentColor,
          },
          itemStyle: {
            color: accentColor,
          },
          areaStyle: {
            color: new echarts.graphic.LinearGradient(0, 0, 0, 1, [
              { offset: 0, color: isDark ? "rgba(59, 130, 246, 0.28)" : "rgba(59, 130, 246, 0.22)" },
              { offset: 1, color: "rgba(59, 130, 246, 0.01)" },
            ]),
          },
          markPoint: {
            symbol: "circle",
            symbolSize: 5,
            label: { show: false },
            itemStyle: {
              color: "#60a5fa",
              borderColor: isDark ? "#0f172a" : "#ffffff",
              borderWidth: 1,
            },
            data: [
              {
                name: "latest",
                coord: [safeData.length - 1, safeData[safeData.length - 1]],
              },
            ],
          },
        },
      ],
    };

    chart.setOption(option, true);
  }, [data, labels, theme, accentColor, locale, isEn]);

  return <div ref={containerRef} className="h-9 w-full" />;
}
