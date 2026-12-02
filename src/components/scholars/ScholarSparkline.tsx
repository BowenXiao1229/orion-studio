import { useEffect, useRef } from "react";
import * as echarts from "echarts";
import { useI18n } from "../I18nContext";
import { getChartThemePalette } from "../SharedUi";
import { useOrionContrast, type ResolvedTheme } from "./useOrionTheme";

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
  accentColor,
}: ScholarSparklineProps) {
  const { locale, isEn } = useI18n();
  const contrast = useOrionContrast();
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
    const chartPalette = getChartThemePalette(theme, contrast);
    const lineColor = accentColor ?? chartPalette.accent;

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
        backgroundColor: chartPalette.tooltipBg,
        borderColor: chartPalette.tooltipBorder,
        borderWidth: 1,
        padding: [4, 8],
        textStyle: {
          color: chartPalette.tooltipText,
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
            color: lineColor,
          },
          itemStyle: {
            color: lineColor,
          },
          areaStyle: {
            color: new echarts.graphic.LinearGradient(0, 0, 0, 1, [
              { offset: 0, color: chartPalette.accentSoft },
              { offset: 1, color: "rgba(47, 117, 195, 0.01)" },
            ]),
          },
          markPoint: {
            symbol: "circle",
            symbolSize: 5,
            label: { show: false },
            itemStyle: {
              color: lineColor,
              borderColor: chartPalette.surfaceBg,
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
  }, [data, labels, theme, contrast, accentColor, locale, isEn]);

  return <div ref={containerRef} className="h-9 w-full" />;
}
