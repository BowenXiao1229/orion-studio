import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import * as echarts from "echarts";
import {
  ArrowLeft,
  BookOpen,
  Building2,
  CircleDot,
  ExternalLink,
  Eye,
  Filter,
  GitBranch,
  Layers,
  Loader2,
  Maximize2,
  Network,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Sparkles,
  UserCheck,
  UserPlus,
  Users,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import type { Scholar, ScholarPaper } from "../../types/orion";
import { openExternalUrl } from "../../lib/tauri";
import { useI18n } from "../I18nContext";
import { ActivePill, AnimatedNumber } from "../Motion";
import { getChartThemePalette } from "../SharedUi";
import { JournalBadges } from "./JournalBadges";
import { ScholarAvatar } from "./ScholarAvatar";
import {
  buildScholarNetwork,
  computeNetworkNodeSize,
  computeScholarNetworkLayout,
  searchNetworkNodes,
  type ScholarNetworkEdge,
  type ScholarNetworkLayout,
  type ScholarNetworkNode,
  type ScholarNetworkPaperRef,
  type ScholarNetworkScope,
} from "./scholarNetwork";
import {
  formatNumberCompact,
  useOrionContrast,
  type ResolvedTheme,
} from "./useOrionTheme";

export interface ScholarNetworkViewProps {
  scholars: Scholar[];
  papers: ScholarPaper[];
  loadingPapers?: boolean;
  theme: ResolvedTheme;
  scope: ScholarNetworkScope;
  onScopeChange: (scope: ScholarNetworkScope) => void;
  avatarBustMap?: Record<string, number>;
  onTrackCollaborator: (authorName: string) => void;
  onInspectPaper: (paperId: string, fallbackRef?: ScholarNetworkPaperRef) => void;
  onFilterScholarPapers: (scholarId: string) => void;
  onOpenManageModal: (mode: "ai" | "standard") => void;
  onSyncScholars: () => void;
  syncing?: boolean;
}

type NetworkSelection =
  | { kind: "node"; id: string }
  | { kind: "edge"; id: string }
  | null;

const MAX_NODE_PRESETS = [40, 80, 150] as const;
const MIN_COAUTHOR_PRESETS = [1, 2, 3, 5] as const;
const CHART_PAD_LEFT = 64;
const CHART_PAD_RIGHT = 64;
const CHART_PAD_TOP = 44;
const CHART_PAD_BOTTOM = 58;

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function truncateLabel(name: string, maxLen = 20): string {
  if (name.length <= maxLen) return name;
  return `${name.slice(0, maxLen - 1)}…`;
}

function getPaperOpenUrl(paper: ScholarNetworkPaperRef): string {
  if (paper.url?.trim()) return paper.url.trim();
  if (paper.doi?.trim()) {
    return paper.doi.startsWith("http")
      ? paper.doi.trim()
      : `https://doi.org/${paper.doi.replace(/^doi:\s*/i, "").trim()}`;
  }
  return "";
}

export function ScholarNetworkView({
  scholars,
  papers,
  loadingPapers = false,
  theme,
  scope,
  onScopeChange,
  avatarBustMap,
  onTrackCollaborator,
  onInspectPaper,
  onFilterScholarPapers,
  onOpenManageModal,
  onSyncScholars,
  syncing = false,
}: ScholarNetworkViewProps) {
  const { isEn, tr } = useI18n();
  const contrast = useOrionContrast();

  // Filter & view controls
  const [minCoauthored, setMinCoauthored] = useState<number>(1);
  const [yearFrom, setYearFrom] = useState<number | null>(null);
  const [yearTo, setYearTo] = useState<number | null>(null);
  const [maxNodes, setMaxNodes] = useState<number>(80);
  const [layout, setLayout] = useState<ScholarNetworkLayout>("force");
  const [authorSearch, setAuthorSearch] = useState<string>("");
  const [searchFocused, setSearchFocused] = useState<boolean>(false);
  const [selection, setSelection] = useState<NetworkSelection>(null);

  const chartContainerRef = useRef<HTMLDivElement | null>(null);
  const chartRef = useRef<echarts.ECharts | null>(null);
  const searchBoxRef = useRef<HTMLDivElement | null>(null);
  const pointerDownRef = useRef<{ x: number; y: number } | null>(null);
  const isPointerDraggingRef = useRef<boolean>(false);
  const suppressNextClickRef = useRef<boolean>(false);

  // Build network graph deterministically from pure engine
  const graph = useMemo(
    () =>
      buildScholarNetwork(scholars, papers, {
        scope,
        minCoauthoredPapers: minCoauthored,
        yearFrom,
        yearTo,
        maxNodes,
      }),
    [scholars, papers, scope, minCoauthored, yearFrom, yearTo, maxNodes],
  );

  // Pre-compute deterministic, collision-free coordinates for both organic ("force") and concentric ("circular") modes
  const layoutResult = useMemo(
    () =>
      computeScholarNetworkLayout(graph, {
        layout,
      }),
    [graph, layout],
  );

  const nodeMap = useMemo(() => {
    const map = new Map<string, ScholarNetworkNode>();
    for (const n of graph.nodes) map.set(n.id, n);
    return map;
  }, [graph.nodes]);

  const edgeMap = useMemo(() => {
    const map = new Map<string, ScholarNetworkEdge>();
    for (const e of graph.edges) map.set(e.id, e);
    return map;
  }, [graph.edges]);

  const nodeIndexMap = useMemo(() => {
    const map = new Map<string, number>();
    graph.nodes.forEach((n, idx) => map.set(n.id, idx));
    return map;
  }, [graph.nodes]);

  const scholarById = useMemo(() => {
    const map = new Map<string, Scholar>();
    for (const s of scholars) map.set(s.id, s);
    return map;
  }, [scholars]);

  // Paper counts per tracked scholar for informative scope dropdown
  const scholarPaperCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const p of papers) {
      if (p.scholarId) {
        counts.set(p.scholarId, (counts.get(p.scholarId) ?? 0) + 1);
      }
    }
    return counts;
  }, [papers]);

  const sortedScholarsForScope = useMemo(
    () =>
      [...scholars].sort((a, b) => {
        const ca = scholarPaperCounts.get(a.id) ?? 0;
        const cb = scholarPaperCounts.get(b.id) ?? 0;
        return cb - ca || b.citationsCount - a.citationsCount || a.name.localeCompare(b.name);
      }),
    [scholars, scholarPaperCounts],
  );

  // Author search matches inside the current rendered graph
  const searchMatches = useMemo(
    () => searchNetworkNodes(graph.nodes, authorSearch, 10),
    [graph.nodes, authorSearch],
  );

  const selectedNode =
    selection?.kind === "node" ? nodeMap.get(selection.id) ?? null : null;
  const selectedEdge =
    selection?.kind === "edge" ? edgeMap.get(selection.id) ?? null : null;
  const egoScholar = scope !== "global" ? scholarById.get(scope) ?? null : null;

  // Clear stale selection if current graph no longer contains it
  useEffect(() => {
    if (!selection) return;
    if (selection.kind === "node" && !nodeMap.has(selection.id)) {
      setSelection(null);
    } else if (selection.kind === "edge" && !edgeMap.has(selection.id)) {
      setSelection(null);
    }
  }, [selection, nodeMap, edgeMap]);

  // Reset selection cleanly when switching scope
  useEffect(() => {
    setSelection(null);
    setAuthorSearch("");
    setSearchFocused(false);
  }, [scope]);

  // Close search dropdown on outside click
  useEffect(() => {
    if (!searchFocused) return;
    const onMouseDown = (e: MouseEvent) => {
      if (searchBoxRef.current && !searchBoxRef.current.contains(e.target as Node)) {
        setSearchFocused(false);
      }
    };
    window.addEventListener("mousedown", onMouseDown);
    return () => window.removeEventListener("mousedown", onMouseDown);
  }, [searchFocused]);

  const hasActiveFilters =
    minCoauthored > 1 || yearFrom !== null || yearTo !== null || authorSearch.trim().length > 0;

  const handleResetFilters = useCallback(() => {
    setMinCoauthored(1);
    setYearFrom(null);
    setYearTo(null);
    setAuthorSearch("");
    setSelection(null);
  }, []);

  const focusNodeInChart = useCallback((nodeId: string) => {
    setSelection({ kind: "node", id: nodeId });
  }, []);

  const focusEdgeInChart = useCallback((edgeId: string) => {
    setSelection({ kind: "edge", id: edgeId });
  }, []);

  const clearSelection = useCallback(() => {
    setSelection(null);
  }, []);

  // Initialize ECharts instance + ResizeObserver lifecycle on the dedicated always-mounted empty leaf container
  const shouldRenderChart = !loadingPapers && graph.nodes.length > 0;
  useEffect(() => {
    if (!shouldRenderChart) return;
    const el = chartContainerRef.current;
    if (!el) return;

    let disposed = false;
    let resizeRafId: number | null = null;

    const existing = echarts.getInstanceByDom(el);
    if (existing && !existing.isDisposed()) {
      existing.dispose();
    }

    const chart = echarts.init(el, undefined, { renderer: "canvas" });
    chartRef.current = chart;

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
      if (chartRef.current === chart) {
        chartRef.current = null;
      }
      pointerDownRef.current = null;
      isPointerDraggingRef.current = false;
      suppressNextClickRef.current = false;
    };
  }, [shouldRenderChart]);

  // Compute ECharts option using pre-computed deterministic, collision-free coordinates (layout: "none").
  // Avoids ECharts's continuous force solver jitter/explosions on drag while keeping 1:1 node dragging & smooth roam.
  useEffect(() => {
    const chart = chartRef.current;
    if (!chart || chart.isDisposed() || !shouldRenderChart) return;

    const isDark = theme === "dark";
    const strong = contrast === "strong";
    const palette = getChartThemePalette(theme, contrast);
    const reducedMotion =
      typeof window !== "undefined" &&
      window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

    const trackedColor = palette.accent;
    const egoColor = isDark ? "#60a5fa" : "#1d4ed8";
    const bridgeColor = palette.amber;
    const externalColor = isDark
      ? strong
        ? "#5eead4"
        : "#2dd4bf"
      : strong
        ? "#0f766e"
        : "#0d9488";
    const externalMutedColor = isDark
      ? strong
        ? "#94a3b8"
        : "#64748b"
      : strong
        ? "#475569"
        : "#64748b";

    // Determine top external nodes that deserve always-visible labels
    const topLabelBudget = graph.nodes.length <= 45 ? 14 : graph.nodes.length <= 90 ? 9 : 6;
    const topExternalLabelIds = new Set(
      graph.nodes
        .filter((n) => !n.isTracked && !n.isBridgeCollaborator)
        .sort((a, b) => b.weightedDegree - a.weightedDegree || b.paperCount - a.paperCount)
        .slice(0, topLabelBudget)
        .map((n) => n.id),
    );

    const nodeCount = graph.nodes.length;

    const categories = [
      {
        name: tr("聚焦学者", "Focus Scholar"),
        itemStyle: { color: egoColor },
      },
      {
        name: tr("追踪学者", "Tracked Scholar"),
        itemStyle: { color: trackedColor },
      },
      {
        name: tr("跨学者桥梁", "Bridge Collaborator"),
        itemStyle: { color: bridgeColor },
      },
      {
        name: tr("外部合作者", "External Collaborator"),
        itemStyle: { color: externalColor },
      },
    ];

    const echartsNodes = graph.nodes.map((node) => {
      const category = node.isEgoCenter
        ? 0
        : node.isTracked
          ? 1
          : node.isBridgeCollaborator
            ? 2
            : 3;

      const pos = layoutResult.positions[node.id];
      const symbolSize = pos?.symbolSize ?? computeNetworkNodeSize(node, nodeCount);

      const showLabel =
        node.isEgoCenter ||
        node.isTracked ||
        node.isBridgeCollaborator ||
        topExternalLabelIds.has(node.id);

      const fillColor = node.isEgoCenter
        ? egoColor
        : node.isTracked
          ? trackedColor
          : node.isBridgeCollaborator
            ? bridgeColor
            : node.paperCount >= 2 || node.degree >= 3
              ? externalColor
              : externalMutedColor;

      const borderColor = node.isEgoCenter
        ? isDark
          ? "#ffffff"
          : "#0f172a"
        : node.isTracked
          ? isDark
            ? "#dbeafe"
            : "#ffffff"
          : node.isBridgeCollaborator
            ? isDark
              ? "#ffedd5"
              : "#ffffff"
            : isDark
              ? "rgba(255,255,255,0.22)"
              : "rgba(255,255,255,0.9)";

      return {
        id: node.id,
        name: node.name,
        x: pos?.x ?? 0,
        y: pos?.y ?? 0,
        value: node.paperCount,
        category,
        symbolSize,
        itemStyle: {
          color: fillColor,
          borderColor,
          borderWidth: node.isEgoCenter ? 3 : node.isTracked ? 2.2 : node.isBridgeCollaborator ? 2 : 1.2,
          shadowBlur: node.isEgoCenter ? 16 : node.isTracked ? 10 : node.isBridgeCollaborator ? 7 : 0,
          shadowColor: node.isEgoCenter
            ? isDark
              ? "rgba(96, 165, 250, 0.55)"
              : "rgba(29, 78, 216, 0.35)"
            : node.isTracked
              ? isDark
                ? "rgba(76, 150, 235, 0.38)"
                : "rgba(22, 119, 255, 0.25)"
              : node.isBridgeCollaborator
                ? "rgba(249, 115, 22, 0.36)"
                : "transparent",
        },
        label: {
          show: showLabel,
          position: "bottom" as const,
          distance: 5,
          formatter: () => truncateLabel(node.name, 18),
          color:
            node.isTracked || node.isEgoCenter
              ? palette.textPrimary
              : node.isBridgeCollaborator
                ? isDark
                  ? "#fed7aa"
                  : "#9a3412"
                : palette.textSecondary,
          fontSize: node.isEgoCenter ? 12 : node.isTracked ? 11.5 : 10.5,
          fontWeight: node.isEgoCenter || node.isTracked ? 600 : node.isBridgeCollaborator ? 600 : 400,
          backgroundColor:
            node.isTracked || node.isEgoCenter
              ? isDark
                ? "rgba(20, 20, 20, 0.78)"
                : "rgba(255, 255, 255, 0.88)"
              : node.isBridgeCollaborator
                ? isDark
                  ? "rgba(20, 20, 20, 0.58)"
                  : "rgba(255, 255, 255, 0.72)"
                : "transparent",
          borderRadius: 4,
          padding: node.isTracked || node.isEgoCenter ? [2, 5] : node.isBridgeCollaborator ? [1, 4] : [0, 0],
        },
      };
    });

    const echartsLinks = graph.edges.map((edge) => {
      const baseWidth = Math.min(5.2, 1.1 + Math.sqrt(edge.weight) * 1.15);
      const width = edge.isDirectTrackedBridge ? baseWidth + 0.9 : baseWidth;
      const color = edge.isDirectTrackedBridge
        ? palette.amber
        : edge.isBridge
          ? isDark
            ? "rgba(249, 115, 22, 0.56)"
            : "rgba(217, 119, 6, 0.52)"
          : isDark
            ? strong
              ? "rgba(148, 163, 184, 0.4)"
              : "rgba(148, 163, 184, 0.24)"
            : strong
              ? "rgba(71, 85, 105, 0.38)"
              : "rgba(100, 116, 139, 0.25)";

      return {
        id: edge.id,
        source: edge.source,
        target: edge.target,
        value: edge.weight,
        lineStyle: {
          width,
          color,
          opacity: edge.isDirectTrackedBridge ? 0.9 : edge.isBridge ? 0.72 : 0.6,
          curveness: layout === "circular" ? 0.14 : 0.1,
        },
      };
    });

    const option: echarts.EChartsOption = {
      animation: !reducedMotion,
      animationDuration: reducedMotion ? 0 : 280,
      animationDurationUpdate: reducedMotion ? 0 : 240,
      animationEasingUpdate: "cubicOut",
      tooltip: {
        trigger: "item",
        confine: true,
        backgroundColor: palette.tooltipBg,
        borderColor: palette.tooltipBorder,
        borderWidth: 1,
        padding: [8, 10],
        textStyle: {
          color: palette.tooltipText,
          fontSize: 12,
        },
        formatter: (params: unknown) => {
          if (isPointerDraggingRef.current) return "";
          const p = params as {
            dataType?: "node" | "edge";
            data?: { id?: string };
          };
          if (p.dataType === "node" && p.data?.id) {
            const node = nodeMap.get(p.data.id);
            if (!node) return "";
            const badge = node.isTracked
              ? `<span style="display:inline-block;padding:1px 6px;border-radius:4px;font-size:10px;background:${palette.accentSoft};color:${palette.accent};margin-left:6px">${escapeHtml(tr("已追踪", "Tracked"))}</span>`
              : node.isBridgeCollaborator
                ? `<span style="display:inline-block;padding:1px 6px;border-radius:4px;font-size:10px;background:rgba(249,115,22,0.16);color:${palette.amber};margin-left:6px">${escapeHtml(tr("桥梁合作者", "Bridge"))}</span>`
                : `<span style="display:inline-block;padding:1px 6px;border-radius:4px;font-size:10px;background:rgba(148,163,184,0.16);color:${palette.textSecondary};margin-left:6px">${escapeHtml(tr("外部合作者", "Collaborator"))}</span>`;

            const affLine = node.affiliation
              ? `<div style="font-size:11px;color:${palette.textSecondary};margin-top:2px;max-width:260px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${escapeHtml(node.affiliation)}</div>`
              : "";
            const citesPart =
              node.totalCitations !== null && node.totalCitations > 0
                ? ` · ${escapeHtml(tr("被引", "Cites"))} <b>${escapeHtml(formatNumberCompact(node.totalCitations))}</b>`
                : "";
            const yearPart = node.recentYear ? ` · ${node.recentYear}` : "";

            return `<div style="max-width:280px">
              <div style="font-weight:600;display:flex;align-items:center">${escapeHtml(node.name)}${badge}</div>
              ${affLine}
              <div style="margin-top:5px;font-size:11.5px;color:${palette.textSecondary}">
                ${escapeHtml(tr("论文", "Papers"))} <b>${node.paperCount}</b> · ${escapeHtml(tr("合作者", "Co-authors"))} <b>${node.degree}</b>${citesPart}${yearPart}
              </div>
              <div style="margin-top:4px;font-size:10.5px;color:${palette.textMuted}">
                ${escapeHtml(tr("点击查看作者详情与合著论文", "Click to inspect author & papers"))}
              </div>
            </div>`;
          }
          if (p.dataType === "edge" && p.data?.id) {
            const edge = edgeMap.get(p.data.id);
            if (!edge) return "";
            const bridgeTag = edge.isDirectTrackedBridge
              ? `<span style="display:inline-block;padding:1px 6px;border-radius:4px;font-size:10px;background:rgba(249,115,22,0.18);color:${palette.amber};margin-left:6px">${escapeHtml(tr("跨追踪学者桥梁", "Tracked Bridge"))}</span>`
              : edge.isBridge
                ? `<span style="display:inline-block;padding:1px 6px;border-radius:4px;font-size:10px;background:rgba(249,115,22,0.14);color:${palette.amber};margin-left:6px">${escapeHtml(tr("桥梁连线", "Bridge Link"))}</span>`
                : "";
            const topPaper = edge.papers[0];
            const paperLine = topPaper
              ? `<div style="margin-top:4px;font-size:11px;color:${palette.textSecondary};max-width:270px;white-space:normal;line-height:1.35">“${escapeHtml(truncateLabel(topPaper.title, 78))}”</div>`
              : "";

            return `<div style="max-width:290px">
              <div style="font-weight:600">${escapeHtml(edge.sourceName)} ↔ ${escapeHtml(edge.targetName)}${bridgeTag}</div>
              <div style="margin-top:4px;font-size:11.5px;color:${palette.textSecondary}">
                ${escapeHtml(
                  tr("合作 {n} 篇论文", "{n} co-authored paper(s)", { n: edge.weight }),
                )}${edge.latestYear ? ` · ${escapeHtml(tr("最近", "Latest"))} ${edge.latestYear}` : ""}
              </div>
              ${paperLine}
              <div style="margin-top:4px;font-size:10.5px;color:${palette.textMuted}">
                ${escapeHtml(tr("点击展开合著论文清单", "Click to view shared papers"))}
              </div>
            </div>`;
          }
          return "";
        },
      },
      series: [
        {
          name: tr("学术合作网络", "Academic Collaboration Network"),
          type: "graph",
          layout: "none",
          roam: true,
          roamTrigger: "global",
          draggable: true,
          left: CHART_PAD_LEFT,
          right: CHART_PAD_RIGHT,
          top: CHART_PAD_TOP,
          bottom: CHART_PAD_BOTTOM,
          scaleLimit: { min: 0.35, max: 5 },
          zoom: layoutResult.recommendedZoom,
          nodeScaleRatio: 0.55,
          categories,
          data: echartsNodes,
          links: echartsLinks,
          labelLayout: {
            hideOverlap: true,
          },
          emphasis: {
            focus: "adjacency",
            scale: 1.12,
            label: {
              show: true,
              fontWeight: 600,
            },
            lineStyle: {
              width: 3.2,
              opacity: 0.95,
            },
          },
          blur: {
            itemStyle: {
              opacity: 0.28,
            },
            lineStyle: {
              opacity: 0.1,
            },
            label: {
              opacity: 0.25,
            },
          },
        },
      ],
    };

    chart.setOption(option, true);

    chart.off("click");
    chart.on("click", (params: unknown) => {
      if (suppressNextClickRef.current) {
        suppressNextClickRef.current = false;
        return;
      }
      const p = params as {
        dataType?: "node" | "edge";
        data?: { id?: string };
      };
      if (p.dataType === "node" && p.data?.id) {
        setSelection({ kind: "node", id: p.data.id });
      } else if (p.dataType === "edge" && p.data?.id) {
        setSelection({ kind: "edge", id: p.data.id });
      }
    });

    const zr = chart.getZr();
    const onPointerDown = (e: { offsetX?: number; offsetY?: number }) => {
      pointerDownRef.current = { x: e.offsetX ?? 0, y: e.offsetY ?? 0 };
      isPointerDraggingRef.current = false;
      suppressNextClickRef.current = false;
    };
    const onPointerMove = (e: { offsetX?: number; offsetY?: number }) => {
      const start = pointerDownRef.current;
      if (!start) return;
      const dist = Math.hypot((e.offsetX ?? 0) - start.x, (e.offsetY ?? 0) - start.y);
      if (dist > 3 && !isPointerDraggingRef.current) {
        isPointerDraggingRef.current = true;
        if (!chart.isDisposed()) {
          chart.dispatchAction({ type: "hideTip" });
        }
      }
    };
    const finishPointerGesture = () => {
      if (isPointerDraggingRef.current) {
        suppressNextClickRef.current = true;
        window.setTimeout(() => {
          suppressNextClickRef.current = false;
        }, 60);
      }
      pointerDownRef.current = null;
      isPointerDraggingRef.current = false;
    };
    const onBlankClick = (e: { target?: unknown }) => {
      if (suppressNextClickRef.current) {
        suppressNextClickRef.current = false;
        return;
      }
      if (!e.target) {
        setSelection(null);
      }
    };

    zr.on("mousedown", onPointerDown);
    zr.on("mousemove", onPointerMove);
    zr.on("mouseup", finishPointerGesture);
    zr.on("click", onBlankClick);
    window.addEventListener("mouseup", finishPointerGesture);

    return () => {
      window.removeEventListener("mouseup", finishPointerGesture);
      if (!chart.isDisposed()) {
        chart.off("click");
        zr.off("mousedown", onPointerDown);
        zr.off("mousemove", onPointerMove);
        zr.off("mouseup", finishPointerGesture);
        zr.off("click", onBlankClick);
      }
    };
  }, [graph, layoutResult, nodeMap, edgeMap, layout, theme, contrast, isEn, tr, shouldRenderChart]);

  // Apply non-destructive highlight for author search, node selection, or edge endpoints without resetting force layout
  useEffect(() => {
    const chart = chartRef.current;
    if (!chart || chart.isDisposed() || !shouldRenderChart) return;

    chart.dispatchAction({ type: "downplay", seriesIndex: 0 });
    if (selection?.kind === "node") {
      const idx = nodeIndexMap.get(selection.id);
      if (idx !== undefined) {
        chart.dispatchAction({ type: "highlight", seriesIndex: 0, dataIndex: idx });
      }
    } else if (selection?.kind === "edge") {
      const edge = edgeMap.get(selection.id);
      if (edge) {
        const indices = [nodeIndexMap.get(edge.source), nodeIndexMap.get(edge.target)].filter(
          (idx): idx is number => idx !== undefined,
        );
        if (indices.length > 0) {
          chart.dispatchAction({ type: "highlight", seriesIndex: 0, dataIndex: indices });
        }
      }
    } else if (authorSearch.trim()) {
      const indices = searchMatches
        .map((n) => nodeIndexMap.get(n.id))
        .filter((idx): idx is number => idx !== undefined);
      if (indices.length > 0) {
        chart.dispatchAction({ type: "highlight", seriesIndex: 0, dataIndex: indices });
      }
    }
  }, [
    selection,
    authorSearch,
    searchMatches,
    nodeIndexMap,
    edgeMap,
    layout,
    theme,
    contrast,
    shouldRenderChart,
  ]);

  // Canvas Zoom / Reset Controls (graphRoam adjusts camera smoothly without resetting dragged node coordinates)
  const handleZoom = useCallback((factor: number) => {
    const chart = chartRef.current;
    if (!chart || chart.isDisposed()) return;
    const viewCenterX = (CHART_PAD_LEFT + (chart.getWidth() - CHART_PAD_RIGHT)) / 2;
    const viewCenterY = (CHART_PAD_TOP + (chart.getHeight() - CHART_PAD_BOTTOM)) / 2;
    chart.dispatchAction({
      type: "graphRoam",
      seriesIndex: 0,
      zoom: factor,
      originX: viewCenterX,
      originY: viewCenterY,
    });
  }, []);

  const handleResetView = useCallback(() => {
    const chart = chartRef.current;
    if (!chart || chart.isDisposed()) return;
    const opt = chart.getOption() as {
      series?: Array<{ zoom?: number }>;
    };
    const currentZoom = Number(opt.series?.[0]?.zoom ?? layoutResult.recommendedZoom) || 1;
    const targetZoom = layoutResult.recommendedZoom;
    const viewCenterX = (CHART_PAD_LEFT + (chart.getWidth() - CHART_PAD_RIGHT)) / 2;
    const viewCenterY = (CHART_PAD_TOP + (chart.getHeight() - CHART_PAD_BOTTOM)) / 2;

    const centerPx = chart.convertToPixel(
      { seriesIndex: 0 },
      [layoutResult.bounds.centerX, layoutResult.bounds.centerY],
    );
    if (Array.isArray(centerPx) && Number.isFinite(centerPx[0]) && Number.isFinite(centerPx[1])) {
      const dx = viewCenterX - centerPx[0];
      const dy = viewCenterY - centerPx[1];
      if (Math.abs(dx) > 0.5 || Math.abs(dy) > 0.5) {
        chart.dispatchAction({
          type: "graphRoam",
          seriesIndex: 0,
          dx,
          dy,
        });
      }
    }

    const zoomRatio = targetZoom / currentZoom;
    if (Number.isFinite(zoomRatio) && Math.abs(zoomRatio - 1) > 0.005) {
      chart.dispatchAction({
        type: "graphRoam",
        seriesIndex: 0,
        zoom: zoomRatio,
        originX: viewCenterX,
        originY: viewCenterY,
      });
    }
  }, [layoutResult]);

  const availableYearsDesc = useMemo(
    () => [...graph.stats.availableYears].reverse(),
    [graph.stats.availableYears],
  );

  return (
    <section className="space-y-3.5 pb-6">
      {/* Header Row */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex h-7 w-7 items-center justify-center rounded-lg border border-[var(--accent)]/35 bg-[var(--accent-soft)] text-[var(--accent)]">
            <Network className="h-4 w-4" />
          </div>
          <div>
            <h2 className="text-sm font-semibold text-[var(--text-primary)]">
              {egoScholar
                ? tr("{name} · 学术合作关系网", "{name} · Collaboration Network", {
                    name: egoScholar.name,
                  })
                : tr("学术合作关系网", "Academic Collaboration Network")}
            </h2>
          </div>
          {egoScholar && (
            <button
              type="button"
              onClick={() => onScopeChange("global")}
              className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-0.5 text-[11px] font-medium text-[var(--text-secondary)] transition-colors hover:border-[var(--accent)] hover:text-[var(--accent)]"
            >
              <ArrowLeft className="h-3 w-3" />
              {tr("返回全局网络", "All Scholars")}
            </button>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2 text-xs text-[var(--text-muted)]">
          {loadingPapers ? (
            <span className="inline-flex items-center gap-1.5 text-[var(--accent)]">
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
              {tr("正在加载全量合著文献...", "Loading full paper set...")}
            </span>
          ) : graph.nodes.length > 0 ? (
            <span className="tabular-nums">
              {isEn ? (
                <>
                  <strong className="text-[var(--text-primary)]">
                    <AnimatedNumber value={graph.stats.totalNodes} />
                  </strong>{" "}
                  authors ·{" "}
                  <strong className="text-[var(--text-primary)]">
                    <AnimatedNumber value={graph.stats.totalEdges} />
                  </strong>{" "}
                  links ·{" "}
                  <strong className="text-[var(--text-primary)]">
                    <AnimatedNumber value={graph.stats.papersConsidered} />
                  </strong>{" "}
                  papers
                </>
              ) : (
                <>
                  <strong className="text-[var(--text-primary)]">
                    <AnimatedNumber value={graph.stats.totalNodes} />
                  </strong>{" "}
                  位作者 ·{" "}
                  <strong className="text-[var(--text-primary)]">
                    <AnimatedNumber value={graph.stats.totalEdges} />
                  </strong>{" "}
                  条合作边 ·{" "}
                  <strong className="text-[var(--text-primary)]">
                    <AnimatedNumber value={graph.stats.papersConsidered} />
                  </strong>{" "}
                  篇合著文献
                </>
              )}
            </span>
          ) : null}
        </div>
      </div>

      {/* Unified Filter & Layout Control Strip */}
      <div className="flex flex-wrap items-center gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2.5">
        {/* Scope Selector (All Tracked Scholars vs Specific Scholar) */}
        <div className="flex items-center gap-1.5">
          <span className="text-[11px] text-[var(--text-muted)]">{tr("范围", "Scope")}</span>
          <select
            aria-label={tr("选择关系网范围", "Select network scope")}
            value={scope}
            onChange={(e) => onScopeChange(e.target.value || "global")}
            className="h-7 max-w-[210px] rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
          >
            <option value="global">
              {tr("全部追踪学者（全局网）", "All Tracked Scholars (Global)")}
            </option>
            {sortedScholarsForScope.map((s) => {
              const cnt = scholarPaperCounts.get(s.id) ?? 0;
              return (
                <option key={s.id} value={s.id}>
                  {s.name} ({cnt})
                </option>
              );
            })}
          </select>
        </div>

        {/* Min Co-authored Papers Threshold */}
        <div className="flex items-center gap-1.5">
          <span className="text-[11px] text-[var(--text-muted)]">
            {tr("最少合著", "Min Papers")}
          </span>
          <div className="flex items-center rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-0.5 text-[11.5px]">
            {MIN_COAUTHOR_PRESETS.map((threshold) => {
              const active = minCoauthored === threshold;
              return (
                <button
                  key={threshold}
                  type="button"
                  data-ripple="true"
                  onClick={() => setMinCoauthored(threshold)}
                  className={`relative rounded-md px-2 py-0.5 font-medium tabular-nums transition-colors ${
                    active
                      ? "text-[var(--text-primary)]"
                      : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  {active && (
                    <ActivePill
                      layoutId="network-min-papers-pill"
                      className="pointer-events-none absolute inset-0 rounded-md bg-[var(--bg-elevated)] shadow-xs"
                    />
                  )}
                  <span className="relative z-10">≥{threshold}</span>
                </button>
              );
            })}
          </div>
        </div>

        {/* Year Range Filter */}
        <div className="flex items-center gap-1">
          <span className="text-[11px] text-[var(--text-muted)]">{tr("年份", "Years")}</span>
          <select
            aria-label={tr("起始年份", "Start year")}
            value={yearFrom ?? ""}
            onChange={(e) => {
              const next = e.target.value ? Number(e.target.value) : null;
              setYearFrom(next);
              if (next !== null && yearTo !== null && next > yearTo) {
                setYearTo(next);
              }
            }}
            className="h-7 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2 text-xs tabular-nums text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
          >
            <option value="">{tr("不限", "Any")}</option>
            {availableYearsDesc.map((y) => (
              <option key={`from-${y}`} value={y}>
                {y}
              </option>
            ))}
          </select>
          <span className="text-[11px] text-[var(--text-muted)]">–</span>
          <select
            aria-label={tr("结束年份", "End year")}
            value={yearTo ?? ""}
            onChange={(e) => {
              const next = e.target.value ? Number(e.target.value) : null;
              setYearTo(next);
              if (next !== null && yearFrom !== null && next < yearFrom) {
                setYearFrom(next);
              }
            }}
            className="h-7 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2 text-xs tabular-nums text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
          >
            <option value="">{tr("不限", "Any")}</option>
            {availableYearsDesc.map((y) => (
              <option key={`to-${y}`} value={y}>
                {y}
              </option>
            ))}
          </select>
        </div>

        {/* Max Nodes Cap */}
        <div className="flex items-center gap-1.5">
          <span className="text-[11px] text-[var(--text-muted)]">{tr("节点上限", "Cap")}</span>
          <div className="flex items-center rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-0.5 text-[11.5px]">
            {MAX_NODE_PRESETS.map((cap) => {
              const active = maxNodes === cap;
              return (
                <button
                  key={cap}
                  type="button"
                  data-ripple="true"
                  onClick={() => setMaxNodes(cap)}
                  className={`relative rounded-md px-2 py-0.5 font-medium tabular-nums transition-colors ${
                    active
                      ? "text-[var(--text-primary)]"
                      : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  {active && (
                    <ActivePill
                      layoutId="network-cap-pill"
                      className="pointer-events-none absolute inset-0 rounded-md bg-[var(--bg-elevated)] shadow-xs"
                    />
                  )}
                  <span className="relative z-10">{cap}</span>
                </button>
              );
            })}
          </div>
        </div>

        {/* Layout Toggle: Force vs Circular */}
        <div className="flex items-center rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-0.5 text-[11.5px]">
          {(
            [
              { key: "force" as ScholarNetworkLayout, label: tr("力导向", "Force"), icon: GitBranch },
              { key: "circular" as ScholarNetworkLayout, label: tr("环形", "Circular"), icon: CircleDot },
            ] as const
          ).map((item) => {
            const active = layout === item.key;
            const Icon = item.icon;
            return (
              <button
                key={item.key}
                type="button"
                data-ripple="true"
                onClick={() => setLayout(item.key)}
                className={`relative inline-flex items-center gap-1 rounded-md px-2.5 py-0.5 font-medium transition-colors ${
                  active
                    ? "text-[var(--text-primary)]"
                    : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                }`}
              >
                {active && (
                  <ActivePill
                    layoutId="network-layout-pill"
                    className="pointer-events-none absolute inset-0 rounded-md bg-[var(--bg-elevated)] shadow-xs"
                  />
                )}
                <Icon className="relative z-10 h-3 w-3" />
                <span className="relative z-10">{item.label}</span>
              </button>
            );
          })}
        </div>

        {/* Author Search / Focus Box */}
        <div ref={searchBoxRef} className="relative ml-auto min-w-[180px] flex-1 sm:max-w-[230px]">
          <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
          <input
            type="text"
            value={authorSearch}
            onFocus={() => setSearchFocused(true)}
            onChange={(e) => {
              setAuthorSearch(e.target.value);
              setSearchFocused(true);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" && searchMatches.length > 0) {
                e.preventDefault();
                focusNodeInChart(searchMatches[0].id);
                setSearchFocused(false);
              } else if (e.key === "Escape") {
                setSearchFocused(false);
              }
            }}
            placeholder={tr("搜索 / 聚焦作者...", "Search / focus author...")}
            className="h-7 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] pr-7 pl-7 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none focus:border-[var(--accent)]"
          />
          {authorSearch && (
            <button
              type="button"
              aria-label={tr("清空搜索", "Clear search")}
              onClick={() => {
                setAuthorSearch("");
                setSearchFocused(false);
              }}
              className="absolute top-1/2 right-1.5 -translate-y-1/2 rounded p-0.5 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
            >
              <X className="h-3 w-3" />
            </button>
          )}

          {searchFocused && authorSearch.trim().length > 0 && (
            <div className="orion-glass-popover absolute top-full right-0 left-0 z-30 mt-1 max-h-60 overflow-y-auto rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] p-1 shadow-lg">
              {searchMatches.length === 0 ? (
                <div className="px-2.5 py-2 text-center text-[11px] text-[var(--text-muted)]">
                  {tr("当前网络内无匹配作者", "No matching authors in current graph")}
                </div>
              ) : (
                searchMatches.map((node) => (
                  <button
                    key={node.id}
                    type="button"
                    onClick={() => {
                      focusNodeInChart(node.id);
                      setSearchFocused(false);
                    }}
                    className="flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left text-xs transition-colors hover:bg-[var(--bg-hover)]"
                  >
                    <span className="flex min-w-0 items-center gap-1.5">
                      <span
                        className={`h-2 w-2 shrink-0 rounded-full ${
                          node.isTracked
                            ? "bg-[var(--accent)]"
                            : node.isBridgeCollaborator
                              ? "bg-[#f97316]"
                              : "bg-teal-500"
                        }`}
                      />
                      <span className="truncate font-medium text-[var(--text-primary)]">
                        {node.name}
                      </span>
                    </span>
                    <span className="shrink-0 text-[10.5px] tabular-nums text-[var(--text-muted)]">
                      {isEn ? `${node.paperCount}p` : `${node.paperCount}篇`}
                    </span>
                  </button>
                ))
              )}
            </div>
          )}
        </div>

        {hasActiveFilters && (
          <button
            type="button"
            onClick={handleResetFilters}
            className="inline-flex h-7 items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2 text-[11px] font-medium text-[var(--text-secondary)] transition-colors hover:border-[var(--accent)] hover:text-[var(--accent)]"
          >
            <RotateCcw className="h-3 w-3" />
            {tr("重置", "Reset")}
          </button>
        )}
      </div>

      {/* Main Split View: Graph Canvas (8 cols) + Interactive Side Inspector (4 cols) */}
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-12">
        {/* Left: Interactive ECharts Network Canvas */}
        <div className="relative flex h-[560px] flex-col overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] xl:col-span-8 lg:h-[620px]">
          {/* Top Legend & Zoom Overlay Bar */}
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-canvas)]/70 px-3.5 py-2 text-[11px]">
            <div className="flex flex-wrap items-center gap-3 text-[var(--text-secondary)]">
              <span className="inline-flex items-center gap-1.5">
                <span className="h-2.5 w-2.5 rounded-full bg-[var(--accent)] ring-2 ring-[var(--accent)]/25" />
                {tr("追踪学者", "Tracked Scholar")}
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span className="h-2.5 w-2.5 rounded-full bg-[#f97316] ring-2 ring-orange-500/25" />
                {tr("跨学者桥梁", "Bridge Collaborator")}
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span className="h-2.5 w-2.5 rounded-full bg-teal-500" />
                {tr("外部合作者", "Collaborator")}
              </span>
              <span className="hidden items-center gap-1.5 sm:inline-flex">
                <span className="h-0.5 w-4 rounded-full bg-[#f97316]" />
                {tr("跨学者直接合著", "Direct Tracked Bridge")}
              </span>
            </div>

            {shouldRenderChart && (
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => handleZoom(1.25)}
                  title={tr("放大", "Zoom in")}
                  className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-1 text-[var(--text-secondary)] transition-colors hover:border-[var(--accent)] hover:text-[var(--text-primary)]"
                >
                  <ZoomIn className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => handleZoom(0.8)}
                  title={tr("缩小", "Zoom out")}
                  className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-1 text-[var(--text-secondary)] transition-colors hover:border-[var(--accent)] hover:text-[var(--text-primary)]"
                >
                  <ZoomOut className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  onClick={handleResetView}
                  title={tr("重置视角", "Reset view")}
                  className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-1 text-[var(--text-secondary)] transition-colors hover:border-[var(--accent)] hover:text-[var(--text-primary)]"
                >
                  <Maximize2 className="h-3.5 w-3.5" />
                </button>
              </div>
            )}
          </div>

          {/* Canvas Body: dedicated empty leaf ECharts container + sibling overlays */}
          <div className="relative flex-1 overflow-hidden">
            {/* Dedicated empty leaf element for ECharts — NEVER holds React children and is NEVER swapped with sibling states */}
            <div
              ref={chartContainerRef}
              aria-hidden={!shouldRenderChart}
              className={`h-full w-full ${shouldRenderChart ? "" : "invisible pointer-events-none"}`}
            />

            {/* Floating Truncation / Hint Pill (Bottom-Left) — sibling overlay */}
            {shouldRenderChart && (
              <div className="pointer-events-none absolute right-3 bottom-2.5 left-3 z-10 flex flex-wrap items-center justify-between gap-2 text-[10.5px]">
                <span className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/85 px-2 py-1 text-[var(--text-muted)] backdrop-blur-xs">
                  {tr(
                    "滚轮缩放 · 拖拽画布/节点 · 点击节点或连线查看详情",
                    "Scroll to zoom · Drag canvas/nodes · Click node or edge to inspect",
                  )}
                </span>

                {graph.stats.truncatedNodeCount > 0 && (
                  <div className="pointer-events-auto inline-flex items-center gap-1.5 rounded-md border border-amber-500/35 bg-[var(--bg-canvas)]/90 px-2 py-1 text-[var(--amber,#f97316)] backdrop-blur-xs">
                    <Layers className="h-3 w-3" />
                    <span className="tabular-nums">
                      {tr(
                        "已聚焦核心 {shown} / {total} 位作者",
                        "Showing top {shown} of {total} authors",
                        {
                          shown: graph.stats.totalNodes,
                          total: graph.stats.totalNodesBeforeCap,
                        },
                      )}
                    </span>
                    {maxNodes < 150 && (
                      <button
                        type="button"
                        onClick={() => setMaxNodes(150)}
                        className="ml-0.5 font-semibold underline underline-offset-2 hover:opacity-80"
                      >
                        {tr("扩展至 150", "Expand to 150")}
                      </button>
                    )}
                  </div>
                )}
              </div>
            )}

            {/* Loading & Empty State Sibling Overlay (never shares DOM ownership with ECharts mount) */}
            {!shouldRenderChart && (
              <div className="absolute inset-0 z-20 flex h-full flex-col items-center justify-center bg-[var(--bg-surface)]">
                {loadingPapers ? (
                  <div className="flex flex-col items-center justify-center gap-2.5 text-xs text-[var(--text-muted)]">
                    <Loader2 className="h-5 w-5 animate-spin text-[var(--accent)]" />
                    <span>{tr("正在构建学术合作关系网...", "Building collaboration network...")}</span>
                  </div>
                ) : graph.emptyReason === "no_scholars" ? (
                  <div className="flex flex-col items-center justify-center px-6 text-center">
                    <div className="mb-3 flex h-11 w-11 items-center justify-center rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-muted)]">
                      <Users className="h-5 w-5" />
                    </div>
                    <p className="text-sm font-semibold text-[var(--text-primary)]">
                      {tr("尚未添加追踪学者", "No tracked scholars yet")}
                    </p>
                    <p className="mt-1 max-w-sm text-xs leading-relaxed text-[var(--text-muted)]">
                      {tr(
                        "添加关注的学者并同步其文献后，将自动基于论文合著关系生成交互式学术关系网。",
                        "Add tracked scholars and sync their publications to automatically map co-authorship networks.",
                      )}
                    </p>
                    <div className="mt-4 flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => onOpenManageModal("ai")}
                        className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent)] px-3.5 py-2 text-xs font-medium text-white hover:opacity-90"
                      >
                        <Sparkles className="h-3.5 w-3.5" />
                        {tr("AI 搜学者", "AI Search Scholars")}
                      </button>
                      <button
                        type="button"
                        onClick={() => onOpenManageModal("standard")}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-2 text-xs font-medium text-[var(--text-primary)] hover:border-[var(--accent)]"
                      >
                        <Plus className="h-3.5 w-3.5" />
                        {tr("手动添加", "Add Manually")}
                      </button>
                    </div>
                  </div>
                ) : graph.emptyReason === "no_papers" || graph.emptyReason === "no_coauthors" ? (
                  <div className="flex flex-col items-center justify-center px-6 text-center">
                    <div className="mb-3 flex h-11 w-11 items-center justify-center rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-muted)]">
                      <Network className="h-5 w-5" />
                    </div>
                    <p className="text-sm font-semibold text-[var(--text-primary)]">
                      {graph.emptyReason === "no_papers"
                        ? egoScholar
                          ? tr("「{name}」暂无收录论文", "No synced papers for {name} yet", {
                              name: egoScholar.name,
                            })
                          : tr("暂无可用于构建关系网的文献", "No synced papers available yet")
                        : tr("暂无合著作者数据", "No co-authorship data available")}
                    </p>
                    <p className="mt-1 max-w-sm text-xs leading-relaxed text-[var(--text-muted)]">
                      {graph.emptyReason === "no_coauthors"
                        ? tr(
                            "当前收录文献仅包含单一作者或缺少作者列表。请先同步 PubMed / OpenAlex 文献以补全合作者信息。",
                            "Synced papers currently have single authors or missing author lists. Sync PubMed / OpenAlex to enrich co-author metadata.",
                          )
                        : tr(
                            "点击同步数据从 PubMed 与 OpenAlex 拉取学者最新合著论文，即可立即生成合作图谱。",
                            "Sync from PubMed and OpenAlex to fetch publications and build the collaboration network.",
                          )}
                    </p>
                    <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
                      <button
                        type="button"
                        disabled={syncing}
                        onClick={onSyncScholars}
                        className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent)] px-3.5 py-2 text-xs font-medium text-white hover:opacity-90 disabled:opacity-50"
                      >
                        <RefreshCw className={`h-3.5 w-3.5 ${syncing ? "animate-spin" : ""}`} />
                        {syncing
                          ? tr("同步中...", "Syncing...")
                          : tr("同步数据 (PubMed + OA)", "Sync (PubMed + OA)")}
                      </button>
                      {egoScholar && (
                        <button
                          type="button"
                          onClick={() => onScopeChange("global")}
                          className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-2 text-xs font-medium text-[var(--text-primary)] hover:border-[var(--accent)]"
                        >
                          <ArrowLeft className="h-3.5 w-3.5" />
                          {tr("查看全局网络", "View Global Network")}
                        </button>
                      )}
                    </div>
                  </div>
                ) : (
                  <div className="flex flex-col items-center justify-center px-6 text-center">
                    <div className="mb-3 flex h-11 w-11 items-center justify-center rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-muted)]">
                      <Filter className="h-5 w-5" />
                    </div>
                    <p className="text-sm font-semibold text-[var(--text-primary)]">
                      {tr("当前筛选条件下无匹配合作关系", "No collaborations match current filters")}
                    </p>
                    <p className="mt-1 max-w-sm text-xs leading-relaxed text-[var(--text-muted)]">
                      {tr(
                        "可降低「最少合著篇数」阈值或放宽年份区间，查看完整合作网络。",
                        "Try lowering the minimum co-authored papers threshold or expanding the year range.",
                      )}
                    </p>
                    <button
                      type="button"
                      onClick={handleResetFilters}
                      className="mt-4 inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent)] px-3.5 py-2 text-xs font-medium text-white hover:opacity-90"
                    >
                      <RotateCcw className="h-3.5 w-3.5" />
                      {tr("重置筛选条件", "Reset Filters")}
                    </button>
                  </div>
                )}
              </div>
            )}
          </div>
        </div>

        {/* Right: Interactive Side Inspector Panel */}
        <aside className="flex h-[560px] flex-col overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] xl:col-span-4 lg:h-[620px]">
          {selectedNode ? (
            <NodeInspectorPanel
              node={selectedNode}
              scope={scope}
              scholarById={scholarById}
              avatarBustMap={avatarBustMap}
              onBack={clearSelection}
              onSelectNode={focusNodeInChart}
              onSelectEdge={focusEdgeInChart}
              onOpenEgoNetwork={(sid) => onScopeChange(sid)}
              onBackToGlobal={() => onScopeChange("global")}
              onFilterScholarPapers={onFilterScholarPapers}
              onTrackCollaborator={onTrackCollaborator}
              onInspectPaper={onInspectPaper}
            />
          ) : selectedEdge ? (
            <EdgeInspectorPanel
              edge={selectedEdge}
              nodeMap={nodeMap}
              onBack={clearSelection}
              onSelectNode={focusNodeInChart}
              onInspectPaper={onInspectPaper}
            />
          ) : (
            <OverviewInspectorPanel
              graph={graph}
              egoScholar={egoScholar}
              avatarBustMap={avatarBustMap}
              onBackToGlobal={() => onScopeChange("global")}
              onSelectNode={focusNodeInChart}
              onSelectEdge={focusEdgeInChart}
            />
          )}
        </aside>
      </div>
    </section>
  );
}

// ============================================================
// Inspector Sub-Panel 1: Default Overview Stats
// ============================================================

interface OverviewInspectorPanelProps {
  graph: ReturnType<typeof buildScholarNetwork>;
  egoScholar: Scholar | null;
  avatarBustMap?: Record<string, number>;
  onBackToGlobal: () => void;
  onSelectNode: (nodeId: string) => void;
  onSelectEdge: (edgeId: string) => void;
}

function OverviewInspectorPanel({
  graph,
  egoScholar,
  avatarBustMap,
  onBackToGlobal,
  onSelectNode,
  onSelectEdge,
}: OverviewInspectorPanelProps) {
  const { isEn, tr } = useI18n();
  const { stats } = graph;

  return (
    <>
      <div className="flex items-center justify-between border-b border-[var(--border-subtle)] bg-[var(--bg-canvas)]/70 px-4 py-3">
        <div>
          <h3 className="text-xs font-semibold text-[var(--text-primary)]">
            {egoScholar
              ? tr("单学者网络概览", "Scholar Ego Overview")
              : tr("全局关系网概览", "Network Overview")}
          </h3>
          <p className="mt-0.5 text-[11px] text-[var(--text-muted)]">
            {tr("点击下方列表或画布元素深入探查", "Click items below or on the canvas to inspect")}
          </p>
        </div>
        {egoScholar && (
          <button
            type="button"
            onClick={onBackToGlobal}
            className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-[11px] font-medium text-[var(--text-secondary)] hover:border-[var(--accent)] hover:text-[var(--accent)]"
          >
            {tr("全局", "Global")}
          </button>
        )}
      </div>

      <div className="flex-1 space-y-4 overflow-y-auto p-4">
        {/* Ego Focal Scholar Banner */}
        {egoScholar && (
          <button
            type="button"
            onClick={() => onSelectNode(`tracked:${egoScholar.id}`)}
            className="flex w-full items-center gap-3 rounded-xl border border-[var(--accent)]/35 bg-[var(--accent-soft)]/50 p-3 text-left transition-colors hover:border-[var(--accent)]"
          >
            <ScholarAvatar
              name={egoScholar.name}
              avatarUrl={egoScholar.avatarUrl}
              cacheBust={avatarBustMap?.[egoScholar.id]}
              size="md"
            />
            <div className="min-w-0 flex-1">
              <div className="truncate text-xs font-semibold text-[var(--text-primary)]">
                {egoScholar.name}
              </div>
              <div className="mt-0.5 truncate text-[11px] text-[var(--text-secondary)]">
                {egoScholar.affiliation || tr("追踪学者", "Tracked Scholar")}
              </div>
            </div>
            <span className="shrink-0 rounded-md bg-[var(--accent)] px-2 py-0.5 text-[10px] font-medium text-white">
              {tr("详情", "Inspect")}
            </span>
          </button>
        )}

        {/* 4 Compact Overview KPI Tiles */}
        <div className="grid grid-cols-2 gap-2">
          <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3">
            <div className="text-lg font-bold tabular-nums text-[var(--accent)]">
              <AnimatedNumber value={stats.trackedScholarsInGraph} />
            </div>
            <div className="mt-0.5 text-[11px] text-[var(--text-muted)]">
              {tr("网络内追踪学者", "Tracked Scholars")}
            </div>
          </div>
          <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3">
            <div className="text-lg font-bold tabular-nums text-[var(--text-primary)]">
              <AnimatedNumber value={stats.externalCollaborators} />
            </div>
            <div className="mt-0.5 text-[11px] text-[var(--text-muted)]">
              {tr("外部合作者", "Collaborators")}
            </div>
          </div>
          <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3">
            <div className="text-lg font-bold tabular-nums text-[var(--text-primary)]">
              <AnimatedNumber value={stats.totalEdges} />
            </div>
            <div className="mt-0.5 text-[11px] text-[var(--text-muted)]">
              {tr("合作关系边", "Co-author Links")}
            </div>
          </div>
          <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3">
            <div className="text-lg font-bold tabular-nums text-[var(--amber,#f97316)]">
              <AnimatedNumber value={stats.totalBridgeSignals} />
            </div>
            <div className="mt-0.5 text-[11px] text-[var(--text-muted)]">
              {tr("跨学者桥梁", "Cross-Tracked Bridges")}
            </div>
            {(stats.directTrackedBridges > 0 || stats.bridgeCollaborators > 0) && (
              <div className="mt-0.5 text-[10px] tabular-nums text-[var(--text-muted)]">
                {tr("直连 {d} · 共享合作者 {b}", "{d} direct · {b} shared", {
                  d: stats.directTrackedBridges,
                  b: stats.bridgeCollaborators,
                })}
              </div>
            )}
          </div>
        </div>

        {/* Top Collaborators / Bridge Authors */}
        <div>
          <div className="mb-2 flex items-center justify-between">
            <h4 className="text-xs font-semibold text-[var(--text-primary)]">
              {tr("核心合作者排行", "Top Collaborators")}
            </h4>
            <span className="text-[10.5px] text-[var(--text-muted)]">
              {tr("点击聚焦", "Click to focus")}
            </span>
          </div>
          {stats.topCollaborators.length === 0 ? (
            <div className="rounded-lg border border-dashed border-[var(--border-subtle)] py-5 text-center text-[11px] text-[var(--text-muted)]">
              {tr("暂无合作者数据", "No collaborators yet")}
            </div>
          ) : (
            <div className="space-y-1.5">
              {stats.topCollaborators.map((item) => (
                <button
                  key={item.nodeId}
                  type="button"
                  onClick={() => onSelectNode(item.nodeId)}
                  className="flex w-full items-center justify-between gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-2 text-left transition-colors hover:border-[var(--accent)] hover:bg-[var(--bg-hover)]"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span
                        className={`h-2 w-2 shrink-0 rounded-full ${
                          item.isTracked
                            ? "bg-[var(--accent)]"
                            : item.isBridgeCollaborator
                              ? "bg-[#f97316]"
                              : "bg-teal-500"
                        }`}
                      />
                      <span className="truncate text-xs font-medium text-[var(--text-primary)]">
                        {item.name}
                      </span>
                      {item.isBridgeCollaborator && (
                        <span className="shrink-0 rounded bg-orange-500/15 px-1.5 py-0.5 text-[9.5px] font-medium text-[var(--amber,#f97316)]">
                          {tr("桥梁 · {n}位", "Bridge · {n}", { n: item.connectedTrackedCount })}
                        </span>
                      )}
                    </div>
                    {item.researchLine && (
                      <div className="mt-0.5 truncate pl-3.5 text-[10.5px] text-[var(--text-muted)]">
                        {item.researchLine}
                      </div>
                    )}
                  </div>
                  <div className="shrink-0 text-right text-[10.5px] tabular-nums text-[var(--text-secondary)]">
                    <div className="font-semibold text-[var(--text-primary)]">
                      {isEn ? `${item.paperCount} papers` : `${item.paperCount} 篇`}
                    </div>
                    <div className="text-[var(--text-muted)]">
                      {isEn ? `${item.degree} links` : `${item.degree} 位合作者`}
                    </div>
                  </div>
                </button>
              ))}
            </div>
          )}
        </div>

        {/* Strongest Co-Author Pairs */}
        <div>
          <div className="mb-2 flex items-center justify-between">
            <h4 className="text-xs font-semibold text-[var(--text-primary)]">
              {tr("最紧密合著对", "Strongest Co-Author Pairs")}
            </h4>
            <span className="text-[10.5px] text-[var(--text-muted)]">
              {tr("点击看论文", "Click for papers")}
            </span>
          </div>
          {stats.strongestPairs.length === 0 ? (
            <div className="rounded-lg border border-dashed border-[var(--border-subtle)] py-5 text-center text-[11px] text-[var(--text-muted)]">
              {tr("暂无合著连线", "No co-authorship links")}
            </div>
          ) : (
            <div className="space-y-1.5">
              {stats.strongestPairs.map((pair) => (
                <button
                  key={pair.edgeId}
                  type="button"
                  onClick={() => onSelectEdge(pair.edgeId)}
                  className="flex w-full items-center justify-between gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-2 text-left transition-colors hover:border-[var(--accent)] hover:bg-[var(--bg-hover)]"
                >
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-xs font-medium text-[var(--text-primary)]">
                      {pair.sourceName} <span className="text-[var(--text-muted)]">↔</span>{" "}
                      {pair.targetName}
                    </div>
                    <div className="mt-0.5 flex items-center gap-1.5 text-[10.5px] text-[var(--text-muted)]">
                      {pair.isDirectTrackedBridge && (
                        <span className="rounded bg-orange-500/15 px-1.5 py-0.5 text-[9.5px] font-medium text-[var(--amber,#f97316)]">
                          {tr("跨学者桥梁", "Tracked Bridge")}
                        </span>
                      )}
                      {pair.latestYear && (
                        <span className="tabular-nums">
                          {tr("最近 {year}", "Latest {year}", { year: pair.latestYear })}
                        </span>
                      )}
                    </div>
                  </div>
                  <span className="shrink-0 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 py-0.5 text-[11px] font-semibold tabular-nums text-[var(--text-primary)]">
                    {isEn ? `${pair.weight}` : `${pair.weight} 篇`}
                  </span>
                </button>
              ))}
            </div>
          )}
        </div>
      </div>
    </>
  );
}

// ============================================================
// Inspector Sub-Panel 2: Selected Node Details
// ============================================================

interface NodeInspectorPanelProps {
  node: ScholarNetworkNode;
  scope: ScholarNetworkScope;
  scholarById: Map<string, Scholar>;
  avatarBustMap?: Record<string, number>;
  onBack: () => void;
  onSelectNode: (nodeId: string) => void;
  onSelectEdge: (edgeId: string) => void;
  onOpenEgoNetwork: (scholarId: string) => void;
  onBackToGlobal: () => void;
  onFilterScholarPapers: (scholarId: string) => void;
  onTrackCollaborator: (authorName: string) => void;
  onInspectPaper: (paperId: string, fallbackRef?: ScholarNetworkPaperRef) => void;
}

function NodeInspectorPanel({
  node,
  scope,
  scholarById,
  avatarBustMap,
  onBack,
  onSelectNode,
  onSelectEdge,
  onOpenEgoNetwork,
  onBackToGlobal,
  onFilterScholarPapers,
  onTrackCollaborator,
  onInspectPaper,
}: NodeInspectorPanelProps) {
  const { isEn, tr } = useI18n();
  const isCurrentEgo = node.scholarId !== null && scope === node.scholarId;

  return (
    <>
      <div className="flex items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-canvas)]/70 px-4 py-2.5">
        <button
          type="button"
          onClick={onBack}
          className="inline-flex items-center gap-1 rounded-md px-1.5 py-1 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
        >
          <ArrowLeft className="h-3.5 w-3.5" />
          {tr("返回总览", "Overview")}
        </button>
        <span
          className={`rounded-md border px-2 py-0.5 text-[10.5px] font-medium ${
            node.isTracked
              ? "border-[var(--accent)]/40 bg-[var(--accent-soft)] text-[var(--accent)]"
              : node.isBridgeCollaborator
                ? "border-orange-500/40 bg-orange-500/12 text-[var(--amber,#f97316)]"
                : "border-teal-500/35 bg-teal-500/10 text-teal-500"
          }`}
        >
          {node.isTracked
            ? tr("已追踪学者", "Tracked Scholar")
            : node.isBridgeCollaborator
              ? tr("跨学者桥梁", "Bridge Collaborator")
              : tr("外部合作者", "External Collaborator")}
        </span>
      </div>

      <div className="flex-1 space-y-4 overflow-y-auto p-4">
        {/* Author Header Card */}
        <div className="flex items-start gap-3">
          <ScholarAvatar
            name={node.name}
            avatarUrl={node.avatarUrl}
            cacheBust={node.scholarId ? avatarBustMap?.[node.scholarId] : undefined}
            size="md"
          />
          <div className="min-w-0 flex-1">
            <h3 className="text-sm font-semibold leading-snug text-[var(--text-primary)]">
              {node.name}
            </h3>
            {node.affiliation && (
              <p className="mt-0.5 flex items-center gap-1 text-[11.5px] text-[var(--text-secondary)]">
                <Building2 className="h-3 w-3 shrink-0 text-[var(--text-muted)]" />
                <span className="truncate">{node.affiliation}</span>
              </p>
            )}
            {node.researchLines.length > 0 && (
              <div className="mt-1.5 flex flex-wrap gap-1">
                {node.researchLines.slice(0, 3).map((line) => (
                  <span
                    key={line}
                    className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[10px] text-[var(--text-secondary)]"
                  >
                    {line}
                  </span>
                ))}
              </div>
            )}
          </div>
        </div>

        {/* Action Buttons */}
        <div className="flex flex-wrap gap-2">
          {node.isTracked && node.scholarId ? (
            <>
              {isCurrentEgo ? (
                <button
                  type="button"
                  onClick={onBackToGlobal}
                  className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] transition-colors hover:border-[var(--accent)]"
                >
                  <ArrowLeft className="h-3.5 w-3.5" />
                  {tr("返回全局网络", "Global Network")}
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => onOpenEgoNetwork(node.scholarId!)}
                  className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-lg bg-[var(--accent)] px-3 py-1.5 text-xs font-semibold text-white transition-opacity hover:opacity-90"
                >
                  <Network className="h-3.5 w-3.5" />
                  {tr("查看 TA 的关系网", "Open Ego Network")}
                </button>
              )}
              <button
                type="button"
                onClick={() => onFilterScholarPapers(node.scholarId!)}
                className="inline-flex items-center justify-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 py-1.5 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:border-[var(--accent)] hover:text-[var(--text-primary)]"
              >
                <BookOpen className="h-3.5 w-3.5" />
                {tr("筛选论文", "Filter Papers")}
              </button>
            </>
          ) : (
            <button
              type="button"
              onClick={() => onTrackCollaborator(node.name)}
              className="inline-flex w-full items-center justify-center gap-1.5 rounded-lg bg-[var(--accent)] px-3.5 py-2 text-xs font-semibold text-white transition-opacity hover:opacity-90"
            >
              <UserPlus className="h-3.5 w-3.5" />
              {tr("追踪该合作者（检索并添加）", "Track Collaborator (Search & Add)")}
            </button>
          )}
        </div>

        {/* Metrics Grid */}
        <div className="grid grid-cols-2 gap-2">
          <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 py-2">
            <div className="text-base font-bold tabular-nums text-[var(--text-primary)]">
              {node.paperCount}
            </div>
            <div className="text-[10.5px] text-[var(--text-muted)]">
              {tr("网络内合著论文", "Network Papers")}
            </div>
          </div>
          <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 py-2">
            <div className="text-base font-bold tabular-nums text-[var(--text-primary)]">
              {node.degree}
            </div>
            <div className="text-[10.5px] text-[var(--text-muted)]">
              {tr("合作者人数", "Collaborators")}
            </div>
          </div>
          <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 py-2">
            <div className="text-base font-bold tabular-nums text-[var(--text-primary)]">
              {node.totalCitations !== null && node.totalCitations > 0
                ? formatNumberCompact(node.totalCitations)
                : node.hIndex !== null && node.hIndex > 0
                  ? `h=${node.hIndex}`
                  : "—"}
            </div>
            <div className="text-[10.5px] text-[var(--text-muted)]">
              {node.totalCitations !== null && node.totalCitations > 0
                ? node.isTracked
                  ? tr("学者总被引", "Total Citations")
                  : tr("论文累计被引", "Paper Citations")
                : node.hIndex !== null && node.hIndex > 0
                  ? "h-index"
                  : tr("被引数据", "Citations")}
            </div>
          </div>
          <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 py-2">
            <div className="text-base font-bold tabular-nums text-[var(--text-primary)]">
              {node.recentYear ?? "—"}
            </div>
            <div className="text-[10.5px] text-[var(--text-muted)]">
              {node.earliestYear && node.recentYear && node.earliestYear !== node.recentYear
                ? tr("活跃 {from}–{to}", "Active {from}–{to}", {
                    from: node.earliestYear,
                    to: node.recentYear,
                  })
                : tr("最近合作年份", "Latest Year")}
            </div>
          </div>
        </div>

        {/* Connected Tracked Scholars (for external bridge collaborators) */}
        {!node.isTracked && node.connectedTrackedScholarIds.length > 0 && (
          <div>
            <h4 className="mb-1.5 text-[11px] font-semibold text-[var(--text-secondary)]">
              {tr("关联的追踪学者", "Connected Tracked Scholars")}
            </h4>
            <div className="flex flex-wrap gap-1.5">
              {node.connectedTrackedScholarIds.map((sid) => {
                const s = scholarById.get(sid);
                if (!s) return null;
                return (
                  <button
                    key={sid}
                    type="button"
                    onClick={() => onSelectNode(`tracked:${sid}`)}
                    className="inline-flex items-center gap-1 rounded-md border border-[var(--accent)]/35 bg-[var(--accent-soft)] px-2 py-0.5 text-[11px] font-medium text-[var(--accent)] hover:bg-[var(--accent)] hover:text-white"
                  >
                    <UserCheck className="h-3 w-3" />
                    {s.name}
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {/* Merged Name Variants */}
        {node.aliases.length > 0 && (
          <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-2 text-[11px] text-[var(--text-muted)]">
            <span className="font-medium text-[var(--text-secondary)]">
              {tr("已归并署名：", "Merged spellings: ")}
            </span>
            {node.aliases.slice(0, 5).join(" · ")}
          </div>
        )}

        {/* Top Co-Authors */}
        <div>
          <h4 className="mb-2 text-xs font-semibold text-[var(--text-primary)]">
            {tr("主要合作者 ({n})", "Top Co-Authors ({n})", { n: node.topCoauthors.length })}
          </h4>
          <div className="space-y-1.5">
            {node.topCoauthors.slice(0, 10).map((nb) => (
              <div
                key={nb.nodeId}
                className="flex items-center justify-between gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1.5 text-xs"
              >
                <button
                  type="button"
                  onClick={() => onSelectNode(nb.nodeId)}
                  className="flex min-w-0 flex-1 items-center gap-1.5 text-left hover:text-[var(--accent)]"
                >
                  <span
                    className={`h-2 w-2 shrink-0 rounded-full ${
                      nb.isTracked
                        ? "bg-[var(--accent)]"
                        : nb.isBridgeCollaborator
                          ? "bg-[#f97316]"
                          : "bg-teal-500"
                    }`}
                  />
                  <span className="truncate font-medium text-[var(--text-primary)] hover:text-[var(--accent)]">
                    {nb.name}
                  </span>
                </button>
                <button
                  type="button"
                  onClick={() => onSelectEdge(nb.edgeId)}
                  title={tr("查看双方合著论文", "Inspect shared papers")}
                  className="shrink-0 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 py-0.5 text-[10.5px] font-medium tabular-nums text-[var(--text-secondary)] transition-colors hover:border-[var(--accent)] hover:text-[var(--accent)]"
                >
                  {isEn ? `${nb.weight} shared` : `合著 ${nb.weight} 篇`}
                </button>
              </div>
            ))}
          </div>
        </div>

        {/* Related Papers */}
        <div>
          <h4 className="mb-2 text-xs font-semibold text-[var(--text-primary)]">
            {tr("相关论文 ({n})", "Related Papers ({n})", { n: node.papers.length })}
          </h4>
          <div className="space-y-2">
            {node.papers.slice(0, 20).map((paper) => (
              <NetworkPaperItem
                key={paper.id}
                paper={paper}
                onInspectPaper={onInspectPaper}
              />
            ))}
          </div>
        </div>
      </div>
    </>
  );
}

// ============================================================
// Inspector Sub-Panel 3: Selected Edge Details (Shared Papers)
// ============================================================

interface EdgeInspectorPanelProps {
  edge: ScholarNetworkEdge;
  nodeMap: Map<string, ScholarNetworkNode>;
  onBack: () => void;
  onSelectNode: (nodeId: string) => void;
  onInspectPaper: (paperId: string, fallbackRef?: ScholarNetworkPaperRef) => void;
}

function EdgeInspectorPanel({
  edge,
  nodeMap,
  onBack,
  onSelectNode,
  onInspectPaper,
}: EdgeInspectorPanelProps) {
  const { isEn, tr } = useI18n();
  const sourceNode = nodeMap.get(edge.source);
  const targetNode = nodeMap.get(edge.target);

  return (
    <>
      <div className="flex items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-canvas)]/70 px-4 py-2.5">
        <button
          type="button"
          onClick={onBack}
          className="inline-flex items-center gap-1 rounded-md px-1.5 py-1 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
        >
          <ArrowLeft className="h-3.5 w-3.5" />
          {tr("返回总览", "Overview")}
        </button>
        {edge.isDirectTrackedBridge ? (
          <span className="rounded-md border border-orange-500/40 bg-orange-500/12 px-2 py-0.5 text-[10.5px] font-medium text-[var(--amber,#f97316)]">
            {tr("跨追踪学者桥梁", "Direct Tracked Bridge")}
          </span>
        ) : edge.isBridge ? (
          <span className="rounded-md border border-orange-500/35 bg-orange-500/10 px-2 py-0.5 text-[10.5px] font-medium text-[var(--amber,#f97316)]">
            {tr("桥梁合作连线", "Bridge Link")}
          </span>
        ) : (
          <span className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 py-0.5 text-[10.5px] text-[var(--text-muted)]">
            {tr("合著关系", "Co-Authorship")}
          </span>
        )}
      </div>

      <div className="flex-1 space-y-4 overflow-y-auto p-4">
        {/* Pair Header */}
        <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3.5">
          <div className="flex flex-wrap items-center gap-1.5 text-xs font-semibold">
            <button
              type="button"
              onClick={() => onSelectNode(edge.source)}
              className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-[var(--text-primary)] transition-colors hover:border-[var(--accent)] hover:text-[var(--accent)]"
            >
              <span
                className={`h-2 w-2 rounded-full ${
                  sourceNode?.isTracked
                    ? "bg-[var(--accent)]"
                    : sourceNode?.isBridgeCollaborator
                      ? "bg-[#f97316]"
                      : "bg-teal-500"
                }`}
              />
              {edge.sourceName}
            </button>
            <span className="text-[var(--text-muted)]">↔</span>
            <button
              type="button"
              onClick={() => onSelectNode(edge.target)}
              className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-[var(--text-primary)] transition-colors hover:border-[var(--accent)] hover:text-[var(--accent)]"
            >
              <span
                className={`h-2 w-2 rounded-full ${
                  targetNode?.isTracked
                    ? "bg-[var(--accent)]"
                    : targetNode?.isBridgeCollaborator
                      ? "bg-[#f97316]"
                      : "bg-teal-500"
                }`}
              />
              {edge.targetName}
            </button>
          </div>
          <div className="mt-2.5 flex flex-wrap items-center gap-3 text-[11px] text-[var(--text-muted)]">
            <span className="tabular-nums">
              {isEn ? (
                <>
                  <strong className="text-[var(--text-primary)]">{edge.weight}</strong>{" "}
                  {edge.weight === 1 ? "shared paper" : "shared papers"}
                </>
              ) : (
                <>
                  共同发表 <strong className="text-[var(--text-primary)]">{edge.weight}</strong> 篇论文
                </>
              )}
            </span>
            {edge.earliestYear && edge.latestYear && (
              <span className="tabular-nums">
                {edge.earliestYear === edge.latestYear
                  ? `${edge.latestYear}`
                  : `${edge.earliestYear}–${edge.latestYear}`}
              </span>
            )}
          </div>
        </div>

        {/* Shared Papers List */}
        <div>
          <h4 className="mb-2 text-xs font-semibold text-[var(--text-primary)]">
            {tr("共同合著论文 ({n})", "Shared Co-Authored Papers ({n})", {
              n: edge.papers.length,
            })}
          </h4>
          <div className="space-y-2">
            {edge.papers.map((paper) => (
              <NetworkPaperItem
                key={paper.id}
                paper={paper}
                onInspectPaper={onInspectPaper}
              />
            ))}
          </div>
        </div>
      </div>
    </>
  );
}

// ============================================================
// Shared Compact Paper Card for Inspector Lists
// ============================================================

function NetworkPaperItem({
  paper,
  onInspectPaper,
}: {
  paper: ScholarNetworkPaperRef;
  onInspectPaper: (paperId: string, fallbackRef?: ScholarNetworkPaperRef) => void;
}) {
  const { isEn, tr } = useI18n();
  const openUrl = getPaperOpenUrl(paper);

  return (
    <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-2.5 transition-colors hover:border-[var(--border-strong)]">
      <div className="flex items-start justify-between gap-2">
        <button
          type="button"
          onClick={() => onInspectPaper(paper.id, paper)}
          className="line-clamp-2 text-left text-xs font-medium leading-snug text-[var(--text-primary)] transition-colors hover:text-[var(--accent)]"
        >
          {paper.title}
        </button>
        {openUrl && (
          <button
            type="button"
            onClick={() => void openExternalUrl(openUrl)}
            title={tr("打开原文 / DOI", "Open DOI / URL")}
            className="shrink-0 rounded p-1 text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--accent)]"
          >
            <ExternalLink className="h-3.5 w-3.5" />
          </button>
        )}
      </div>

      <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-[10.5px] text-[var(--text-muted)]">
        {paper.year && (
          <span className="rounded bg-[var(--bg-elevated)] px-1.5 py-0.5 font-medium tabular-nums text-[var(--text-secondary)]">
            {paper.year}
          </span>
        )}
        {paper.venue && (
          <span className="max-w-[175px] truncate text-[var(--text-secondary)]" title={paper.venue}>
            {paper.venue}
          </span>
        )}
        {paper.citationCount !== null && paper.citationCount > 0 && (
          <span className="rounded bg-[var(--bg-elevated)] px-1.5 py-0.5 tabular-nums text-[var(--text-secondary)]">
            {isEn
              ? `${formatNumberCompact(paper.citationCount)} cites`
              : `被引 ${formatNumberCompact(paper.citationCount)}`}
          </span>
        )}
      </div>

      {paper.journalMetrics && (
        <JournalBadges
          venue={paper.venue}
          metrics={{
            canonicalName: paper.journalMetrics.canonicalName ?? paper.venue,
            issn: "",
            casZone: paper.journalMetrics.casZone ?? null,
            casTop: Boolean(paper.journalMetrics.casTop),
            casCategory: "",
            impactFactor: paper.journalMetrics.impactFactor ?? null,
            jcrQuartile: paper.journalMetrics.jcrQuartile ?? "",
            twoYrCitedness: null,
            source: "cas_jcr_bundled",
            edition: "",
          }}
          variant="card"
          className="mt-1.5"
        />
      )}

      <div className="mt-1.5 flex items-center justify-between gap-2 text-[10.5px]">
        <span className="truncate text-[var(--text-muted)]">
          {paper.authors.slice(0, 4).join(", ")}
          {paper.authors.length > 4 ? " et al." : ""}
        </span>
        <button
          type="button"
          onClick={() => onInspectPaper(paper.id, paper)}
          className="inline-flex shrink-0 items-center gap-0.5 font-medium text-[var(--accent)] hover:underline"
        >
          <Eye className="h-3 w-3" />
          {tr("详情", "Details")}
        </button>
      </div>
    </div>
  );
}
