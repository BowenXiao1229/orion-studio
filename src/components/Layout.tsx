import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { getVersion } from "@tauri-apps/api/app";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  BookOpen,
  CalendarRange,
  ChevronDown,
  Compass,
  ExternalLink,
  FlaskConical,
  GripVertical,
  Home,
  Keyboard,
  Lightbulb,
  Minus,
  Moon,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  Radar,
  RotateCcw,
  Settings,
  Square,
  Sun,
  Wand2,
  X,
} from "lucide-react";
import type { AiProviderStatus, NavTab } from "../types/orion";
import { isTauriRuntime, openExternalUrl, settingsUpdate } from "../lib/tauri";
import { useTheme } from "./ThemeContext";
import { OrionLogo } from "./OrionLogo";
import { Badge, cn } from "./SharedUi";
import {
  AnimatePresence,
  AnimatedNumber,
  MotionPopover,
  PulseDot,
  Reorder,
  SPRING_DRAWER,
  SPRING_PILL,
  SPRING_SNAPPY,
  motion,
} from "./Motion";

export type PrimaryNavTab = Exclude<NavTab, "settings">;

export const DEFAULT_NAV_ORDER: PrimaryNavTab[] = [
  "dashboard",
  "scholars",
  "ideas",
  "timeline",
  "zotero",
  "lab",
];

export const NAV_ORDER_STORAGE_KEY = "orion.nav.order.v1";

interface NavItemConfig {
  id: PrimaryNavTab;
  label: string;
  shortLabel: string;
  icon: React.ComponentType<{ className?: string }>;
}

const PRIMARY_NAV_MAP: Record<PrimaryNavTab, NavItemConfig> = {
  dashboard: { id: "dashboard", label: "总看板", shortLabel: "总看板", icon: Home },
  scholars: { id: "scholars", label: "学者追踪", shortLabel: "学者追踪", icon: Radar },
  ideas: { id: "ideas", label: "Idea 灵感", shortLabel: "Idea", icon: Lightbulb },
  timeline: { id: "timeline", label: "时间轴", shortLabel: "时间轴", icon: CalendarRange },
  zotero: { id: "zotero", label: "Zotero 伴读", shortLabel: "Zotero", icon: BookOpen },
  lab: { id: "lab", label: "实验中心", shortLabel: "实验中心", icon: FlaskConical },
};

const TAB_LABELS: Record<NavTab, string> = {
  dashboard: "总看板",
  scholars: "学者追踪",
  ideas: "Idea 灵感",
  timeline: "时间轴",
  zotero: "Zotero 伴读",
  lab: "实验中心",
  settings: "设置",
};

export function normalizeNavOrder(raw?: string[] | null): PrimaryNavTab[] {
  const validSet = new Set<string>(DEFAULT_NAV_ORDER);
  const out: PrimaryNavTab[] = [];
  if (Array.isArray(raw)) {
    for (const id of raw) {
      if (typeof id === "string" && validSet.has(id) && !out.includes(id as PrimaryNavTab)) {
        out.push(id as PrimaryNavTab);
      }
    }
  }
  for (const fallback of DEFAULT_NAV_ORDER) {
    if (!out.includes(fallback)) out.push(fallback);
  }
  return out;
}

function loadCachedNavOrder(): PrimaryNavTab[] {
  try {
    const raw = window.localStorage.getItem(NAV_ORDER_STORAGE_KEY);
    if (!raw) return DEFAULT_NAV_ORDER;
    return normalizeNavOrder(JSON.parse(raw) as string[]);
  } catch {
    return DEFAULT_NAV_ORDER;
  }
}

interface LayoutProps {
  activeTab: NavTab;
  onSelectTab: (tab: NavTab) => void;
  onOpenQuickIdea: () => void;
  onOpenResearchLines: () => void;
  researchLineCount?: number;
  pendingWritesCount?: number;
  zoteroTotalItems?: number;
  userName?: string;
  aiStatus?: AiProviderStatus | null;
  activeModel?: string;
  savedNavOrder?: string[];
  children: React.ReactNode;
}

type TitleMenuKey = "about" | "view" | "window" | null;

export function Layout({
  activeTab,
  onSelectTab,
  onOpenQuickIdea,
  onOpenResearchLines,
  researchLineCount = 0,
  pendingWritesCount = 0,
  zoteroTotalItems,
  userName,
  aiStatus,
  activeModel,
  savedNavOrder,
  children,
}: LayoutProps) {
  const { resolvedTheme, toggleTheme } = useTheme();
  const [expanded, setExpanded] = useState(false);
  const [navOrder, setNavOrder] = useState<PrimaryNavTab[]>(() => loadCachedNavOrder());
  const [draggingId, setDraggingId] = useState<PrimaryNavTab | null>(null);
  const [isMaximized, setIsMaximized] = useState(false);
  const [openMenu, setOpenMenu] = useState<TitleMenuKey>(null);
  const [appVersion, setAppVersion] = useState("1.5.1");

  const dragGuardRef = useRef(false);
  const persistTimerRef = useRef<number | null>(null);
  const titleBarMenuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!isTauriRuntime()) return;
    let disposed = false;
    void getVersion()
      .then((ver) => {
        if (!disposed && ver.trim()) setAppVersion(ver.trim());
      })
      .catch(() => {});
    return () => {
      disposed = true;
    };
  }, []);

  useEffect(() => {
    if (!draggingId) return;
    const clearDrag = () => {
      setDraggingId(null);
      window.setTimeout(() => {
        dragGuardRef.current = false;
      }, 140);
    };
    window.addEventListener("blur", clearDrag);
    return () => {
      window.removeEventListener("blur", clearDrag);
    };
  }, [draggingId]);

  useEffect(() => {
    if (savedNavOrder && savedNavOrder.length > 0) {
      const normalized = normalizeNavOrder(savedNavOrder);
      setNavOrder(normalized);
      try {
        window.localStorage.setItem(NAV_ORDER_STORAGE_KEY, JSON.stringify(normalized));
      } catch {
        // Ignore storage quota issues
      }
    }
  }, [savedNavOrder]);

  const persistNavOrder = useCallback((next: PrimaryNavTab[]) => {
    try {
      window.localStorage.setItem(NAV_ORDER_STORAGE_KEY, JSON.stringify(next));
    } catch {
      // Ignore storage errors
    }
    if (!isTauriRuntime()) return;
    if (persistTimerRef.current !== null) {
      window.clearTimeout(persistTimerRef.current);
    }
    persistTimerRef.current = window.setTimeout(() => {
      persistTimerRef.current = null;
      void settingsUpdate({ nav_order: JSON.stringify(next) }).catch(() => {});
    }, 280);
  }, []);

  const handleResetNavOrder = useCallback(() => {
    setNavOrder(DEFAULT_NAV_ORDER);
    persistNavOrder(DEFAULT_NAV_ORDER);
    setOpenMenu(null);
  }, [persistNavOrder]);

  useEffect(() => {
    const onReset = () => handleResetNavOrder();
    window.addEventListener("orion:nav-order-reset", onReset);
    return () => {
      window.removeEventListener("orion:nav-order-reset", onReset);
      if (persistTimerRef.current !== null) {
        window.clearTimeout(persistTimerRef.current);
      }
    };
  }, [handleResetNavOrder]);

  useEffect(() => {
    if (!isTauriRuntime()) return;
    let disposed = false;
    let unlisten: (() => void) | null = null;
    const win = getCurrentWindow();

    void win
      .isMaximized()
      .then((max) => {
        if (!disposed) setIsMaximized(max);
      })
      .catch(() => {});

    void win
      .onResized(() => {
        void win
          .isMaximized()
          .then((max) => {
            if (!disposed) setIsMaximized(max);
          })
          .catch(() => {});
      })
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch(() => {});

    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  useEffect(() => {
    if (!openMenu) return;
    const onMouseDown = (e: MouseEvent) => {
      if (titleBarMenuRef.current && !titleBarMenuRef.current.contains(e.target as Node)) {
        setOpenMenu(null);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpenMenu(null);
    };
    window.addEventListener("mousedown", onMouseDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("mousedown", onMouseDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [openMenu]);

  const handleReorder = (next: PrimaryNavTab[]) => {
    setNavOrder(next);
    persistNavOrder(next);
  };

  const handleWinMinimize = () => {
    setOpenMenu(null);
    if (isTauriRuntime()) void getCurrentWindow().minimize();
  };

  const handleWinToggleMaximize = () => {
    setOpenMenu(null);
    if (!isTauriRuntime()) return;
    const win = getCurrentWindow();
    void win
      .toggleMaximize()
      .then(() => win.isMaximized())
      .then((max) => setIsMaximized(max))
      .catch(() => {});
  };

  const handleWinClose = () => {
    setOpenMenu(null);
    if (isTauriRuntime()) {
      void getCurrentWindow().close();
    }
  };

  const isOrderCustom = useMemo(
    () => navOrder.some((id, idx) => DEFAULT_NAV_ORDER[idx] !== id),
    [navOrder],
  );

  const isFullHeightTab =
    activeTab === "zotero" || activeTab === "lab" || activeTab === "scholars";
  const resolvedModel = activeModel?.trim() || aiStatus?.activeModel || "";
  const aiReady = Boolean(aiStatus?.ready);
  const aiProviderLabel =
    aiStatus?.activeProvider === "custom_api" ? "自定义 API" : "Codex";

  return (
    <div
      className="flex h-full w-full flex-col overflow-hidden"
      style={{ backgroundColor: "var(--bg-canvas)", color: "var(--text-primary)" }}
    >
      {/* Immersive Custom Frameless Title Bar (Req 14, 34px) */}
      <header
        className="no-print relative z-40 flex h-[34px] shrink-0 items-center justify-between select-none"
        style={{
          backgroundColor: "var(--rail-bg)",
          borderBottom: "1px solid var(--border-subtle)",
        }}
      >
        <div ref={titleBarMenuRef} className="relative flex h-full items-center gap-0.5 pl-2">
          {/* Clickable Brand -> Version / About Popover */}
          <div className="relative">
            <button
              type="button"
              data-no-ripple="true"
              onClick={() => setOpenMenu((m) => (m === "about" ? null : "about"))}
              className={cn(
                "flex h-[26px] cursor-pointer items-center gap-1.5 rounded-md px-2 text-[12px] font-semibold tracking-tight transition-colors",
                openMenu === "about"
                  ? "bg-[var(--bg-hover)] text-[var(--text-primary)]"
                  : "text-[var(--text-primary)] hover:bg-[var(--bg-hover)]",
              )}
            >
              <OrionLogo size={17} variant="tile" className="shrink-0" />
              <span>Orion Studio</span>
              <ChevronDown
                className={cn(
                  "h-3 w-3 opacity-55 transition-transform duration-150",
                  openMenu === "about" && "rotate-180",
                )}
              />
            </button>

            <MotionPopover
              open={openMenu === "about"}
              origin="top"
              className="orion-glass-popover absolute top-[calc(100%+6px)] left-0 z-50 w-[296px] rounded-xl p-3.5"
            >
              <div className="flex items-center gap-2.5">
                <OrionLogo size={32} variant="tile" className="shrink-0" />
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5">
                    <span
                      className="text-[13.5px] font-semibold tracking-tight"
                      style={{ color: "var(--text-primary)" }}
                    >
                      Orion Studio
                    </span>
                    <Badge variant="accent" size="xs" className="font-mono">
                      v{appVersion}
                    </Badge>
                    <Badge variant="emerald" size="xs">
                      Open Source
                    </Badge>
                  </div>
                  {userName?.trim() && (
                    <div
                      className="mt-0.5 truncate text-[11px]"
                      style={{ color: "var(--text-muted)" }}
                    >
                      {userName.trim()}
                    </div>
                  )}
                </div>
              </div>

              <div
                className="mt-3 space-y-1.5 rounded-lg border px-2.5 py-2 text-[11.5px]"
                style={{
                  backgroundColor: "var(--bg-surface)",
                  borderColor: "var(--border-subtle)",
                }}
              >
                <div className="flex items-center justify-between gap-2">
                  <span style={{ color: "var(--text-muted)" }}>AI ({aiProviderLabel})</span>
                  <span className="inline-flex min-w-0 items-center gap-1.5 font-mono text-[11px]">
                    <PulseDot
                      size={6}
                      active={aiReady}
                      color={aiReady ? "var(--emerald)" : "var(--amber)"}
                    />
                    <span className="truncate" style={{ color: "var(--text-primary)" }}>
                      {resolvedModel || (aiReady ? "已就绪" : "待配置")}
                    </span>
                  </span>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span style={{ color: "var(--text-muted)" }}>Zotero</span>
                  <span
                    className="tabular-nums text-[11px]"
                    style={{ color: "var(--text-primary)" }}
                  >
                    {typeof zoteroTotalItems === "number" ? `${zoteroTotalItems} 篇` : "本地"}
                    {pendingWritesCount > 0 ? ` · ${pendingWritesCount} 待回写` : ""}
                  </span>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span style={{ color: "var(--text-muted)" }}>研究线</span>
                  <span
                    className="tabular-nums text-[11px]"
                    style={{ color: "var(--text-primary)" }}
                  >
                    {researchLineCount} 条
                  </span>
                </div>
              </div>

              <div className="mt-2.5 space-y-0.5">
                <button
                  type="button"
                  onClick={() => {
                    setOpenMenu(null);
                    onOpenResearchLines();
                  }}
                  className="orion-btn-ghost w-full justify-between px-2.5 py-1.5 text-[12px]"
                >
                  <span className="inline-flex items-center gap-2">
                    <Compass className="h-3.5 w-3.5" style={{ color: "var(--accent)" }} />
                    管理研究线
                  </span>
                  <span className="tabular-nums text-[11px] opacity-70">{researchLineCount}</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setOpenMenu(null);
                    toggleTheme();
                  }}
                  className="orion-btn-ghost w-full justify-start px-2.5 py-1.5 text-[12px]"
                >
                  {resolvedTheme === "dark" ? (
                    <Sun className="h-3.5 w-3.5" />
                  ) : (
                    <Moon className="h-3.5 w-3.5" />
                  )}
                  {resolvedTheme === "dark" ? "切换浅色外观" : "切换深色外观"}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setOpenMenu(null);
                    window.dispatchEvent(new Event("orion:open-onboarding"));
                  }}
                  className="orion-btn-ghost w-full justify-start px-2.5 py-1.5 text-[12px]"
                >
                  <Wand2 className="h-3.5 w-3.5" />
                  重新运行初始引导
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setOpenMenu(null);
                    void openExternalUrl("https://github.com/NewYunming/orion-studio");
                  }}
                  className="orion-btn-ghost w-full justify-start px-2.5 py-1.5 text-[12px]"
                >
                  <ExternalLink className="h-3.5 w-3.5" />
                  GitHub 项目主页
                </button>
              </div>

              <div
                className="mt-2.5 flex items-center justify-between border-t pt-2 text-[10.5px]"
                style={{
                  borderColor: "var(--border-subtle)",
                  color: "var(--text-muted)",
                }}
              >
                <span className="inline-flex items-center gap-1">
                  <Keyboard className="h-3 w-3" />
                  Ctrl+I 快记 Idea
                </span>
                <span className="font-mono">Tauri v2 · SQLite</span>
              </div>
            </MotionPopover>
          </div>

          {/* Sidebar Expand / Collapse */}
          <button
            type="button"
            data-no-ripple="true"
            onClick={() => setExpanded((v) => !v)}
            title={expanded ? "收起侧栏" : "展开侧栏"}
            className="flex h-[26px] w-[26px] cursor-pointer items-center justify-center rounded-md transition-colors hover:bg-[var(--bg-hover)]"
            style={{ color: "var(--text-secondary)" }}
          >
            {expanded ? (
              <PanelLeftClose className="h-3.5 w-3.5" />
            ) : (
              <PanelLeftOpen className="h-3.5 w-3.5" />
            )}
          </button>

          {/* Compact View Menu */}
          <div className="relative">
            <button
              type="button"
              data-no-ripple="true"
              onClick={() => setOpenMenu((m) => (m === "view" ? null : "view"))}
              className={cn(
                "flex h-[26px] cursor-pointer items-center rounded-md px-2 text-[11.5px] transition-colors",
                openMenu === "view"
                  ? "bg-[var(--bg-hover)] text-[var(--text-primary)]"
                  : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]",
              )}
            >
              视图
            </button>
            <MotionPopover
              open={openMenu === "view"}
              origin="top"
              className="orion-glass-popover absolute top-[calc(100%+6px)] left-0 z-50 w-44 rounded-xl p-1.5"
            >
              <button
                type="button"
                onClick={() => {
                  setExpanded((v) => !v);
                  setOpenMenu(null);
                }}
                className="orion-btn-ghost w-full justify-start px-2.5 py-1.5 text-[12px]"
              >
                {expanded ? "收起左侧栏" : "展开左侧栏"}
              </button>
              <button
                type="button"
                onClick={() => {
                  toggleTheme();
                  setOpenMenu(null);
                }}
                className="orion-btn-ghost w-full justify-start px-2.5 py-1.5 text-[12px]"
              >
                {resolvedTheme === "dark" ? "浅色外观" : "深色外观"}
              </button>
              <button
                type="button"
                onClick={() => {
                  setOpenMenu(null);
                  onOpenResearchLines();
                }}
                className="orion-btn-ghost w-full justify-start px-2.5 py-1.5 text-[12px]"
              >
                研究线管理
              </button>
              {isOrderCustom && (
                <button
                  type="button"
                  onClick={handleResetNavOrder}
                  className="orion-btn-ghost w-full justify-start px-2.5 py-1.5 text-[12px]"
                >
                  <RotateCcw className="h-3 w-3" />
                  重置导航顺序
                </button>
              )}
            </MotionPopover>
          </div>

          {/* Compact Window Menu */}
          <div className="relative">
            <button
              type="button"
              data-no-ripple="true"
              onClick={() => setOpenMenu((m) => (m === "window" ? null : "window"))}
              className={cn(
                "flex h-[26px] cursor-pointer items-center rounded-md px-2 text-[11.5px] transition-colors",
                openMenu === "window"
                  ? "bg-[var(--bg-hover)] text-[var(--text-primary)]"
                  : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]",
              )}
            >
              窗口
            </button>
            <MotionPopover
              open={openMenu === "window"}
              origin="top"
              className="orion-glass-popover absolute top-[calc(100%+6px)] left-0 z-50 w-36 rounded-xl p-1.5"
            >
              <button
                type="button"
                onClick={handleWinMinimize}
                className="orion-btn-ghost w-full justify-start px-2.5 py-1.5 text-[12px]"
              >
                最小化
              </button>
              <button
                type="button"
                onClick={handleWinToggleMaximize}
                className="orion-btn-ghost w-full justify-start px-2.5 py-1.5 text-[12px]"
              >
                {isMaximized ? "还原窗口" : "最大化"}
              </button>
              <button
                type="button"
                onClick={handleWinClose}
                className="orion-btn-ghost w-full justify-start px-2.5 py-1.5 text-[12px]"
              >
                关闭窗口
              </button>
            </MotionPopover>
          </div>

          <span
            className="mx-1.5 h-3.5 w-[1px]"
            style={{ backgroundColor: "var(--border-subtle)" }}
            aria-hidden="true"
          />

          <span
            data-tauri-drag-region=""
            className="truncate text-[11.5px] font-medium"
            style={{ color: "var(--text-muted)" }}
          >
            {TAB_LABELS[activeTab]}
          </span>
        </div>

        {/* Center Flexible Drag Region */}
        <div
          data-tauri-drag-region=""
          onDoubleClick={handleWinToggleMaximize}
          className="h-full min-w-[40px] flex-1"
        />

        {/* Right: Subtle Model Pill + Native-Feel Window Controls */}
        <div className="flex h-full items-center">
          {resolvedModel && (
            <button
              type="button"
              data-no-ripple="true"
              onClick={() => onSelectTab("settings")}
              title={aiStatus?.summary || resolvedModel}
              className="mr-2 hidden h-[22px] cursor-pointer items-center gap-1.5 rounded-md border px-2 font-mono text-[10.5px] transition-colors hover:border-[var(--border-strong)] sm:inline-flex"
              style={{
                backgroundColor: "var(--bg-surface)",
                borderColor: "var(--border-subtle)",
                color: "var(--text-secondary)",
              }}
            >
              <PulseDot
                size={6}
                active={aiReady}
                color={aiReady ? "var(--emerald)" : "var(--amber)"}
              />
              <span className="max-w-[130px] truncate">{resolvedModel}</span>
            </button>
          )}

          <button
            type="button"
            data-no-ripple="true"
            onClick={handleWinMinimize}
            aria-label="最小化"
            className="flex h-full w-11 cursor-pointer items-center justify-center transition-colors hover:bg-[var(--bg-hover)]"
            style={{ color: "var(--text-secondary)" }}
          >
            <Minus className="h-3.5 w-3.5" />
          </button>

          <button
            type="button"
            data-no-ripple="true"
            onClick={handleWinToggleMaximize}
            aria-label={isMaximized ? "还原" : "最大化"}
            className="flex h-full w-11 cursor-pointer items-center justify-center transition-colors hover:bg-[var(--bg-hover)]"
            style={{ color: "var(--text-secondary)" }}
          >
            {isMaximized ? (
              <svg width="11" height="11" viewBox="0 0 11 11" fill="none" aria-hidden="true">
                <path
                  d="M3 1.5H9.5V8M1.5 3H8V9.5H1.5V3Z"
                  stroke="currentColor"
                  strokeWidth="1.15"
                  strokeLinejoin="round"
                />
              </svg>
            ) : (
              <Square className="h-3 w-3" />
            )}
          </button>

          <button
            type="button"
            data-no-ripple="true"
            onClick={handleWinClose}
            aria-label="关闭"
            className="flex h-full w-11 cursor-pointer items-center justify-center transition-colors hover:bg-[#e81123] hover:text-white"
            style={{ color: "var(--text-secondary)" }}
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      </header>

      {/* Shell Body: Left Draggable Sidebar + Main Content */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        <motion.aside
          initial={false}
          animate={{ width: expanded ? 196 : 56 }}
          transition={SPRING_DRAWER}
          className="no-print relative z-20 flex h-full shrink-0 flex-col justify-between select-none"
          style={{
            backgroundColor: "var(--rail-bg)",
            borderRight: "1px solid var(--border-subtle)",
          }}
        >
          {/* Draggable Primary Navigation Items (Req 2) */}
          <nav className="flex flex-col px-2 py-2.5" aria-label="主导航">
            <Reorder.Group
              as="div"
              axis="y"
              values={navOrder}
              onReorder={handleReorder}
              className="flex flex-col gap-1"
            >
              {navOrder.map((navId) => {
                const item = PRIMARY_NAV_MAP[navId];
                if (!item) return null;
                const Icon = item.icon;
                const active = activeTab === item.id;
                const showPendingDot = item.id === "zotero" && pendingWritesCount > 0;
                const isDragging = draggingId === item.id;

                return (
                  <Reorder.Item
                    key={item.id}
                    value={item.id}
                    as="div"
                    dragElastic={0.12}
                    transition={SPRING_SNAPPY}
                    onDragStart={() => {
                      dragGuardRef.current = true;
                      setDraggingId(item.id);
                    }}
                    onDragEnd={() => {
                      setDraggingId(null);
                      if (
                        document.activeElement instanceof HTMLElement &&
                        document.activeElement.closest(".orion-reorder-item")
                      ) {
                        document.activeElement.blur();
                      }
                      window.setTimeout(() => {
                        dragGuardRef.current = false;
                      }, 140);
                    }}
                    whileDrag={{ scale: 1.035 }}
                    className="orion-reorder-item relative rounded-lg"
                  >
                    <button
                      type="button"
                      data-orion-nav="true"
                      data-dragging={isDragging ? "true" : undefined}
                      onClick={() => {
                        if (dragGuardRef.current) return;
                        onSelectTab(item.id);
                      }}
                      title={expanded ? "拖动可调整顺序" : `${item.label}（拖动可排序）`}
                      className={cn(
                        "orion-nav-item group relative flex h-10 w-full items-center rounded-lg transition-colors",
                        expanded ? "gap-2.5 px-2.5" : "justify-center px-0",
                        !active && !isDragging && "hover:bg-[var(--bg-hover)]",
                      )}
                      style={{
                        color: active ? "var(--accent)" : "var(--text-secondary)",
                      }}
                    >
                      {active && (
                        <>
                          <motion.div
                            layoutId="orion-sidebar-active"
                            transition={SPRING_PILL}
                            className="pointer-events-none absolute inset-0 rounded-lg"
                            style={{ backgroundColor: "var(--accent-soft)" }}
                          />
                          <motion.span
                            layoutId="orion-sidebar-bar"
                            transition={SPRING_PILL}
                            className="pointer-events-none absolute top-2 bottom-2 -left-2 w-[3px] rounded-r-full"
                            style={{ backgroundColor: "var(--accent)" }}
                          />
                        </>
                      )}

                      <span className="relative z-10 flex shrink-0 items-center justify-center">
                        <Icon className="h-[18px] w-[18px]" />
                        {showPendingDot && (
                          <span
                            className="absolute -top-1 -right-1 h-2 w-2 rounded-full"
                            style={{ backgroundColor: "var(--amber)" }}
                            title={`${pendingWritesCount} 条待同步回写`}
                          />
                        )}
                      </span>

                      {expanded ? (
                        <span className="relative z-10 flex min-w-0 flex-1 items-center justify-between gap-1 text-[13px] font-medium">
                          <span className="truncate">{item.label}</span>
                          <span className="flex shrink-0 items-center gap-1">
                            {showPendingDot && (
                              <span
                                className="tabular-nums rounded-full px-1.5 py-0.5 text-[10px] font-semibold"
                                style={{
                                  backgroundColor: "var(--amber-soft)",
                                  color: "var(--amber)",
                                }}
                              >
                                <AnimatedNumber value={pendingWritesCount} />
                              </span>
                            )}
                            <GripVertical
                              className={cn(
                                "h-3.5 w-3.5 transition-opacity",
                                isDragging
                                  ? "opacity-75"
                                  : "opacity-0 group-hover:opacity-45",
                              )}
                            />
                          </span>
                        </span>
                      ) : (
                        !isDragging && (
                          <span
                            className="orion-rail-tooltip absolute left-[calc(100%+10px)] z-40 rounded-md px-2.5 py-1 text-[12px] font-medium whitespace-nowrap shadow-lg"
                            style={{
                              backgroundColor: "var(--bg-elevated)",
                              color: "var(--text-primary)",
                              border: "1px solid var(--border-strong)",
                            }}
                          >
                            {item.label}
                            {showPendingDot ? ` (${pendingWritesCount})` : ""}
                          </span>
                        )
                      )}
                    </button>
                  </Reorder.Item>
                );
              })}
            </Reorder.Group>
          </nav>

          {/* Bottom Pinned Utility Controls */}
          <div
            className="flex flex-col gap-1 px-2 py-2.5"
            style={{ borderTop: "1px solid var(--border-subtle)" }}
          >
            {/* Research Lines Trigger (Req 3) */}
            <button
              type="button"
              data-orion-nav="true"
              onClick={onOpenResearchLines}
              title={expanded ? undefined : "研究线管理"}
              className={cn(
                "orion-nav-item group relative flex h-9 items-center rounded-lg transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--accent)]",
                expanded ? "gap-2.5 px-2.5" : "justify-center",
              )}
              style={{ color: "var(--text-secondary)" }}
            >
              <Compass className="h-[17px] w-[17px] shrink-0" />
              {expanded ? (
                <span className="flex flex-1 items-center justify-between text-[12.5px] font-medium">
                  <span>研究线</span>
                  <span
                    className="tabular-nums rounded-md px-1.5 py-0.5 text-[10.5px]"
                    style={{
                      backgroundColor: "var(--bg-elevated)",
                      color: "var(--text-muted)",
                    }}
                  >
                    <AnimatedNumber value={researchLineCount} />
                  </span>
                </span>
              ) : (
                <span
                  className="orion-rail-tooltip absolute left-[calc(100%+10px)] z-40 rounded-md px-2.5 py-1 text-[12px] font-medium whitespace-nowrap shadow-lg"
                  style={{
                    backgroundColor: "var(--bg-elevated)",
                    color: "var(--text-primary)",
                    border: "1px solid var(--border-strong)",
                  }}
                >
                  研究线 ({researchLineCount})
                </span>
              )}
            </button>

            {/* Quick Idea Button */}
            <button
              type="button"
              data-orion-nav="true"
              onClick={onOpenQuickIdea}
              title={expanded ? undefined : "快速记 Idea (Ctrl+I)"}
              className={cn(
                "orion-nav-item group relative flex h-9 items-center rounded-lg transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--accent)]",
                expanded ? "gap-2.5 px-2.5" : "justify-center",
              )}
              style={{ color: "var(--text-secondary)" }}
            >
              <Plus className="h-[18px] w-[18px] shrink-0" />
              {expanded ? (
                <span className="flex flex-1 items-center justify-between text-[12.5px] font-medium">
                  <span>快速记 Idea</span>
                  <kbd
                    className="rounded border px-1 py-0.5 font-mono text-[10px]"
                    style={{
                      borderColor: "var(--border-subtle)",
                      color: "var(--text-muted)",
                    }}
                  >
                    ^I
                  </kbd>
                </span>
              ) : (
                <span
                  className="orion-rail-tooltip absolute left-[calc(100%+10px)] z-40 rounded-md px-2.5 py-1 text-[12px] font-medium whitespace-nowrap shadow-lg"
                  style={{
                    backgroundColor: "var(--bg-elevated)",
                    color: "var(--text-primary)",
                    border: "1px solid var(--border-strong)",
                  }}
                >
                  快速记 Idea (Ctrl+I)
                </span>
              )}
            </button>

            {/* Theme Toggle */}
            <button
              type="button"
              data-orion-nav="true"
              onClick={toggleTheme}
              title={
                expanded
                  ? undefined
                  : resolvedTheme === "dark"
                    ? "切换浅色"
                    : "切换深色"
              }
              className={cn(
                "orion-nav-item group relative flex h-9 items-center rounded-lg transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]",
                expanded ? "gap-2.5 px-2.5" : "justify-center",
              )}
              style={{ color: "var(--text-secondary)" }}
            >
              <span className="relative flex h-[17px] w-[17px] shrink-0 items-center justify-center">
                <AnimatePresence mode="wait" initial={false}>
                  {resolvedTheme === "dark" ? (
                    <motion.span
                      key="sun"
                      initial={{ rotate: -65, scale: 0.5, opacity: 0 }}
                      animate={{ rotate: 0, scale: 1, opacity: 1 }}
                      exit={{ rotate: 65, scale: 0.5, opacity: 0 }}
                      transition={SPRING_SNAPPY}
                      className="flex items-center justify-center"
                    >
                      <Sun className="h-[17px] w-[17px]" />
                    </motion.span>
                  ) : (
                    <motion.span
                      key="moon"
                      initial={{ rotate: 65, scale: 0.5, opacity: 0 }}
                      animate={{ rotate: 0, scale: 1, opacity: 1 }}
                      exit={{ rotate: -65, scale: 0.5, opacity: 0 }}
                      transition={SPRING_SNAPPY}
                      className="flex items-center justify-center"
                    >
                      <Moon className="h-[17px] w-[17px]" />
                    </motion.span>
                  )}
                </AnimatePresence>
              </span>
              {expanded ? (
                <span className="truncate text-[12.5px] font-medium">
                  {resolvedTheme === "dark" ? "浅色模式" : "深色模式"}
                </span>
              ) : (
                <span
                  className="orion-rail-tooltip absolute left-[calc(100%+10px)] z-40 rounded-md px-2.5 py-1 text-[12px] font-medium whitespace-nowrap shadow-lg"
                  style={{
                    backgroundColor: "var(--bg-elevated)",
                    color: "var(--text-primary)",
                    border: "1px solid var(--border-strong)",
                  }}
                >
                  {resolvedTheme === "dark" ? "切换浅色" : "切换深色"}
                </span>
              )}
            </button>

            {/* Settings */}
            <button
              type="button"
              data-orion-nav="true"
              onClick={() => onSelectTab("settings")}
              title={expanded ? undefined : "设置"}
              className={cn(
                "orion-nav-item group relative flex h-9 items-center rounded-lg transition-colors",
                expanded ? "gap-2.5 px-2.5" : "justify-center",
                activeTab !== "settings" && "hover:bg-[var(--bg-hover)]",
              )}
              style={{
                color: activeTab === "settings" ? "var(--accent)" : "var(--text-secondary)",
              }}
            >
              {activeTab === "settings" && (
                <>
                  <motion.div
                    layoutId="orion-sidebar-active"
                    transition={SPRING_PILL}
                    className="pointer-events-none absolute inset-0 rounded-lg"
                    style={{ backgroundColor: "var(--accent-soft)" }}
                  />
                  <motion.span
                    layoutId="orion-sidebar-bar"
                    transition={SPRING_PILL}
                    className="pointer-events-none absolute top-2 bottom-2 -left-2 w-[3px] rounded-r-full"
                    style={{ backgroundColor: "var(--accent)" }}
                  />
                </>
              )}
              <span className="relative z-10 flex shrink-0 items-center justify-center">
                <Settings className="h-[17px] w-[17px]" />
                {!expanded && aiStatus && (
                  <span
                    className="absolute -top-0.5 -right-0.5 h-1.5 w-1.5 rounded-full"
                    style={{ backgroundColor: aiReady ? "var(--emerald)" : "var(--amber)" }}
                  />
                )}
              </span>
              {expanded ? (
                <span className="relative z-10 truncate text-[12.5px] font-medium">设置</span>
              ) : (
                <span
                  className="orion-rail-tooltip absolute left-[calc(100%+10px)] z-40 rounded-md px-2.5 py-1 text-[12px] font-medium whitespace-nowrap shadow-lg"
                  style={{
                    backgroundColor: "var(--bg-elevated)",
                    color: "var(--text-primary)",
                    border: "1px solid var(--border-strong)",
                  }}
                >
                  设置
                </span>
              )}
            </button>
          </div>
        </motion.aside>

        {/* Main Content Area */}
        <main
          className={cn(
            "min-w-0 flex-1",
            isFullHeightTab ? "h-full overflow-hidden" : "h-full overflow-y-auto",
          )}
        >
          {children}
        </main>
      </div>
    </div>
  );
}
