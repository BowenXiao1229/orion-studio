import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { getVersion } from "@tauri-apps/api/app";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  ArrowUpCircle,
  BookOpen,
  CalendarRange,
  ChevronDown,
  ChevronRight,
  Compass,
  Download,
  ExternalLink,
  FlaskConical,
  GitBranch,
  GripVertical,
  Home,
  Keyboard,
  Languages,
  Lightbulb,
  Loader2,
  Minus,
  Moon,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  Radar,
  Receipt,
  RefreshCw,
  RotateCcw,
  Settings,
  Square,
  Sun,
  Wand2,
  X,
} from "lucide-react";
import type {
  AiProviderStatus,
  GithubUpdateInfo,
  NavTab,
  UpdateProgressEvent,
} from "../types/orion";
import {
  appCancelUpdate,
  appCheckGithubUpdate,
  appStartUpdate,
  isTauriRuntime,
  listenAppUpdateProgress,
  openExternalUrl,
  openPath,
  settingsUpdate,
} from "../lib/tauri";
import { useTheme } from "./ThemeContext";
import { useI18n } from "./I18nContext";
import { useToast } from "./ToastContext";
import { AppUpdateModal } from "./AppUpdateModal";
import { OrionLogo } from "./OrionLogo";
import { OmicWorkLogo } from "./omicwork/OmicWorkLogo";
import { Badge, cn, getErrorMessage } from "./SharedUi";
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
  "accounting",
];

export const NAV_ORDER_STORAGE_KEY = "orion.nav.order.v1";
export const SIDEBAR_WIDTH_STORAGE_KEY = "orion.sidebar.width.v1";
export const DEFAULT_SIDEBAR_WIDTH = 240;
export const MIN_SIDEBAR_WIDTH = 180;
export const MAX_SIDEBAR_WIDTH = 420;
const COLLAPSED_SIDEBAR_WIDTH = 56;

interface NavItemConfig {
  id: PrimaryNavTab;
  labelZh: string;
  labelEn: string;
  icon: React.ComponentType<{ className?: string }>;
}

const PRIMARY_NAV_MAP: Record<PrimaryNavTab, NavItemConfig> = {
  dashboard: { id: "dashboard", labelZh: "总看板", labelEn: "Dashboard", icon: Home },
  scholars: { id: "scholars", labelZh: "学者追踪", labelEn: "Scholars", icon: Radar },
  ideas: { id: "ideas", labelZh: "Idea 灵感", labelEn: "Ideas", icon: Lightbulb },
  timeline: { id: "timeline", labelZh: "时间轴", labelEn: "Timeline", icon: CalendarRange },
  zotero: { id: "zotero", labelZh: "Zotero 伴读", labelEn: "Zotero Reader", icon: BookOpen },
  lab: { id: "lab", labelZh: "实验中心", labelEn: "Lab Center", icon: FlaskConical },
  accounting: { id: "accounting", labelZh: "实验记账", labelEn: "Expenses", icon: Receipt },
};

const TAB_LABELS: Record<NavTab, readonly [string, string]> = {
  dashboard: ["总看板", "Dashboard"],
  scholars: ["学者追踪", "Scholars"],
  ideas: ["Idea 灵感", "Ideas"],
  timeline: ["时间轴", "Timeline"],
  zotero: ["Zotero 伴读", "Zotero Reader"],
  lab: ["实验中心", "Lab Center"],
  accounting: ["实验记账", "Expenses"],
  settings: ["设置", "Settings"],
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

function clampSidebarWidth(raw: number): number {
  if (!Number.isFinite(raw)) return DEFAULT_SIDEBAR_WIDTH;
  return Math.min(MAX_SIDEBAR_WIDTH, Math.max(MIN_SIDEBAR_WIDTH, Math.round(raw)));
}

function loadCachedSidebarWidth(): number {
  try {
    const raw = window.localStorage.getItem(SIDEBAR_WIDTH_STORAGE_KEY);
    if (!raw) return DEFAULT_SIDEBAR_WIDTH;
    return clampSidebarWidth(Number(raw));
  } catch {
    return DEFAULT_SIDEBAR_WIDTH;
  }
}

function persistSidebarWidth(width: number): void {
  try {
    window.localStorage.setItem(SIDEBAR_WIDTH_STORAGE_KEY, String(clampSidebarWidth(width)));
  } catch {
    // Ignore storage quota issues
  }
}

export type AppMode = "orionwork" | "omicwork";

interface LayoutProps {
  appMode: AppMode;
  onChangeAppMode: (mode: AppMode) => void;
  omicworkAttentionCount?: number;
  omicworkSidebar?: React.ReactNode | ((expanded: boolean) => React.ReactNode);
  omicworkSubtitle?: string;
  activeTab: NavTab;
  onSelectTab: (tab: NavTab) => void;
  onOpenQuickIdea: () => void;
  onOpenResearchLines: () => void;
  onOpenSettingsAi?: () => void;
  researchLineCount?: number;
  pendingWritesCount?: number;
  zoteroTotalItems?: number;
  userName?: string;
  aiStatus?: AiProviderStatus | null;
  activeModel?: string;
  savedNavOrder?: string[];
  children: React.ReactNode;
}

type TitleMenuKey = "about" | "view" | "window" | "update" | null;

const UPDATE_CHECK_INITIAL_DELAY_MS = 3000;
const UPDATE_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;

interface TitleMenuItemProps {
  icon?: React.ReactNode;
  label: React.ReactNode;
  trailing?: React.ReactNode;
  onClick: () => void;
  disabled?: boolean;
  title?: string;
}

function TitleMenuItem({
  icon,
  label,
  trailing,
  onClick,
  disabled = false,
  title,
}: TitleMenuItemProps) {
  return (
    <button
      type="button"
      role="menuitem"
      data-no-ripple="true"
      disabled={disabled}
      title={title}
      onClick={onClick}
      className="group flex h-8 w-full cursor-pointer items-center gap-2.5 rounded-lg px-2.5 text-left text-[12.5px] font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--glass-hover)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--accent-border)] disabled:cursor-not-allowed disabled:opacity-55"
    >
      {icon !== undefined && (
        <span
          className="flex h-4 w-4 shrink-0 items-center justify-center text-[var(--text-secondary)] transition-colors group-hover:text-[var(--text-primary)]"
          aria-hidden="true"
        >
          {icon}
        </span>
      )}
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {trailing && (
        <span className="ml-2 flex shrink-0 items-center gap-1 text-[11px] font-normal">
          {trailing}
        </span>
      )}
    </button>
  );
}

function TitleMenuDivider() {
  return (
    <div
      role="separator"
      className="my-1.5 border-t"
      style={{ borderColor: "var(--border-subtle)" }}
    />
  );
}

export function Layout({
  appMode,
  onChangeAppMode,
  omicworkAttentionCount = 0,
  omicworkSidebar,
  omicworkSubtitle,
  activeTab,
  onSelectTab,
  onOpenQuickIdea,
  onOpenResearchLines,
  onOpenSettingsAi,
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
  const { tr, locale, setLanguagePref, fmtDate } = useI18n();
  const toast = useToast();
  const [expanded, setExpanded] = useState(true);
  const [sidebarWidth, setSidebarWidth] = useState<number>(() => loadCachedSidebarWidth());
  const [isResizingSidebar, setIsResizingSidebar] = useState(false);
  const [navOrder, setNavOrder] = useState<PrimaryNavTab[]>(() => loadCachedNavOrder());
  const [draggingId, setDraggingId] = useState<PrimaryNavTab | null>(null);
  const [isMaximized, setIsMaximized] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [openMenu, setOpenMenu] = useState<TitleMenuKey>(null);
  const [appVersion, setAppVersion] = useState("1.8.3");
  const isMac = useMemo(() => {
    if (typeof document !== "undefined" && document.documentElement.dataset.platform) {
      return document.documentElement.dataset.platform === "macos";
    }
    if (typeof navigator === "undefined") return false;
    const uaPlatform = (
      navigator as Navigator & { userAgentData?: { platform?: string } }
    ).userAgentData?.platform;
    return /mac/i.test(uaPlatform || navigator.platform || navigator.userAgent);
  }, []);
  const [updateInfo, setUpdateInfo] = useState<GithubUpdateInfo | null>(null);
  const [dismissedUpdateVersion, setDismissedUpdateVersion] = useState<string | null>(null);
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [updateProgress, setUpdateProgress] = useState<UpdateProgressEvent | null>(null);
  const [updateModalOpen, setUpdateModalOpen] = useState(false);
  const [updateMinimized, setUpdateMinimized] = useState(false);

  const dragGuardRef = useRef(false);
  const persistTimerRef = useRef<number | null>(null);
  const titleBarMenuRef = useRef<HTMLDivElement | null>(null);
  const updateMenuRef = useRef<HTMLDivElement | null>(null);
  const sidebarWidthRef = useRef(sidebarWidth);
  sidebarWidthRef.current = sidebarWidth;
  const resizeCleanupRef = useRef<(() => void) | null>(null);

  const stopSidebarResize = useCallback(() => {
    resizeCleanupRef.current?.();
    resizeCleanupRef.current = null;
  }, []);

  useEffect(() => stopSidebarResize, [stopSidebarResize]);

  useEffect(() => {
    if (!expanded) stopSidebarResize();
  }, [expanded, stopSidebarResize]);

  const handleSidebarResizeStart = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (!expanded || e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      stopSidebarResize();

      const startX = e.clientX;
      const startWidth = sidebarWidthRef.current;
      const prevCursor = document.body.style.cursor;
      const prevUserSelect = document.body.style.userSelect;

      setIsResizingSidebar(true);
      document.body.style.cursor = "col-resize";
      document.body.style.userSelect = "none";

      const applyClientX = (clientX: number) => {
        const next = clampSidebarWidth(startWidth + (clientX - startX));
        sidebarWidthRef.current = next;
        setSidebarWidth(next);
      };

      const onPointerMove = (ev: PointerEvent) => applyClientX(ev.clientX);
      const onMouseMove = (ev: MouseEvent) => applyClientX(ev.clientX);

      const finish = () => {
        window.removeEventListener("pointermove", onPointerMove);
        window.removeEventListener("mousemove", onMouseMove);
        window.removeEventListener("pointerup", finish);
        window.removeEventListener("pointercancel", finish);
        window.removeEventListener("mouseup", finish);
        window.removeEventListener("blur", finish);
        document.body.style.cursor = prevCursor;
        document.body.style.userSelect = prevUserSelect;
        setIsResizingSidebar(false);
        persistSidebarWidth(sidebarWidthRef.current);
        resizeCleanupRef.current = null;
      };

      resizeCleanupRef.current = finish;
      window.addEventListener("pointermove", onPointerMove);
      window.addEventListener("mousemove", onMouseMove);
      window.addEventListener("pointerup", finish);
      window.addEventListener("pointercancel", finish);
      window.addEventListener("mouseup", finish);
      window.addEventListener("blur", finish);
    },
    [expanded, stopSidebarResize],
  );

  const handleResetSidebarWidth = useCallback(() => {
    stopSidebarResize();
    sidebarWidthRef.current = DEFAULT_SIDEBAR_WIDTH;
    setSidebarWidth(DEFAULT_SIDEBAR_WIDTH);
    persistSidebarWidth(DEFAULT_SIDEBAR_WIDTH);
  }, [stopSidebarResize]);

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

  // Open-Source Edition: silently check GitHub Releases 3s after boot and every 6h
  useEffect(() => {
    if (!isTauriRuntime()) return;
    let disposed = false;

    const runSilentCheck = () => {
      void appCheckGithubUpdate(false)
        .then((info) => {
          if (disposed) return;
          if (info.hasUpdate) {
            setUpdateInfo(info);
          }
        })
        .catch(() => {
          // Silently ignore offline / transient network errors during background checks
        });
    };

    const initialTimer = window.setTimeout(runSilentCheck, UPDATE_CHECK_INITIAL_DELAY_MS);
    const intervalId = window.setInterval(runSilentCheck, UPDATE_CHECK_INTERVAL_MS);

    return () => {
      disposed = true;
      window.clearTimeout(initialTimer);
      window.clearInterval(intervalId);
    };
  }, []);

  useEffect(() => {
    if (!isTauriRuntime()) return;
    let disposed = false;
    let unlisten: (() => void) | null = null;

    void listenAppUpdateProgress((ev) => {
      if (disposed) return;
      if (ev.phase === "cancelled") {
        setUpdateModalOpen(false);
        setUpdateMinimized(false);
        setUpdateProgress(null);
        toast.info(tr("已取消更新下载", "Update download cancelled"));
        return;
      }

      setUpdateProgress(ev);
      if (
        ev.phase === "verifying" ||
        ev.phase === "installing" ||
        ev.phase === "restarting" ||
        ev.phase === "error" ||
        ev.phase === "manual_required"
      ) {
        setOpenMenu(null);
        setUpdateMinimized(false);
        setUpdateModalOpen(true);
      }
    }).then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    });

    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [toast, tr]);

  const isUpdating = Boolean(
    updateProgress &&
      (updateProgress.phase === "downloading" ||
        updateProgress.phase === "verifying" ||
        updateProgress.phase === "installing" ||
        updateProgress.phase === "restarting"),
  );

  const handleStartDirectUpdate = useCallback(() => {
    if (!updateInfo) return;
    setOpenMenu(null);
    if (!updateInfo.canDirectInstall) {
      void openExternalUrl(updateInfo.releaseUrl || updateInfo.downloadUrl);
      return;
    }

    setUpdateProgress({
      phase: "downloading",
      currentVersion: updateInfo.currentVersion || appVersion,
      targetVersion: updateInfo.latestVersion,
      assetName: updateInfo.assetName,
      downloadedBytes: 0,
      totalBytes: updateInfo.assetSize,
      percent: 0,
      speedBytesPerSec: 0,
      message: tr("正在连接 GitHub Release 下载源…", "Connecting to GitHub Release…"),
      localPath: null,
    });
    setUpdateMinimized(false);
    setUpdateModalOpen(true);

    void appStartUpdate({
      targetVersion: updateInfo.latestVersion,
      downloadUrl: updateInfo.downloadUrl,
      assetName: updateInfo.assetName,
      expectedSize: updateInfo.assetSize,
      expectedSha256: updateInfo.assetSha256 ?? null,
    }).catch((err) => {
      const msg = getErrorMessage(err);
      setUpdateProgress((prev) => ({
        phase: "error",
        currentVersion: prev?.currentVersion || updateInfo.currentVersion || appVersion,
        targetVersion: prev?.targetVersion || updateInfo.latestVersion,
        assetName: prev?.assetName || updateInfo.assetName,
        downloadedBytes: prev?.downloadedBytes ?? 0,
        totalBytes: prev?.totalBytes ?? updateInfo.assetSize,
        percent: prev?.percent ?? 0,
        speedBytesPerSec: 0,
        message: msg,
        localPath: prev?.localPath ?? null,
      }));
      setUpdateMinimized(false);
      setUpdateModalOpen(true);
    });
  }, [appVersion, tr, updateInfo]);

  const handleCancelDirectUpdate = useCallback(() => {
    void appCancelUpdate()
      .then((hadActive) => {
        if (!hadActive) {
          setUpdateModalOpen(false);
          setUpdateMinimized(false);
          setUpdateProgress(null);
        }
      })
      .catch(() => {
        setUpdateModalOpen(false);
        setUpdateMinimized(false);
        setUpdateProgress(null);
      });
  }, []);

  const handleManualCheckUpdate = useCallback(async () => {
    if (isUpdating) {
      setOpenMenu(null);
      setUpdateMinimized(false);
      setUpdateModalOpen(true);
      return;
    }
    if (!isTauriRuntime() || checkingUpdate) return;
    setCheckingUpdate(true);
    try {
      const info = await appCheckGithubUpdate(true);
      setUpdateInfo(info);
      if (info.hasUpdate) {
        setDismissedUpdateVersion(null);
        setOpenMenu("update");
      } else {
        setOpenMenu(null);
        toast.success(
          tr("当前已是最新版本 v{version}", "You're up to date (v{version})", {
            version: info.currentVersion || appVersion,
          }),
        );
      }
    } catch {
      toast.warning(
        tr(
          "检查更新失败，请检查网络连接后重试",
          "Unable to check for updates. Please verify your network connection.",
        ),
      );
    } finally {
      setCheckingUpdate(false);
    }
  }, [appVersion, checkingUpdate, isUpdating, toast, tr]);

  const manualCheckUpdateRef = useRef(handleManualCheckUpdate);
  manualCheckUpdateRef.current = handleManualCheckUpdate;

  // Native macOS Menu Bar events handled by Layout
  useEffect(() => {
    if (!isTauriRuntime()) return;
    let disposed = false;
    const unlisteners: UnlistenFn[] = [];

    const register = (promise: Promise<UnlistenFn>) => {
      void promise
        .then((fn) => {
          if (disposed) fn();
          else unlisteners.push(fn);
        })
        .catch(() => {});
    };

    register(
      listen("orion:toggle-sidebar", () => {
        setExpanded((v) => !v);
      }),
    );
    register(
      listen("orion:check-update", () => {
        void manualCheckUpdateRef.current();
      }),
    );
    register(
      listen("orion:open-about", () => {
        setOpenMenu((m) => (m === "about" ? null : "about"));
      }),
    );

    return () => {
      disposed = true;
      for (const fn of unlisteners) {
        fn();
      }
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

    const syncWindowState = () => {
      void win
        .isMaximized()
        .then((max) => {
          if (!disposed) setIsMaximized(max);
        })
        .catch(() => {});

      if (isMac) {
        void win
          .isFullscreen()
          .then((fs) => {
            if (!disposed) setIsFullscreen(fs);
          })
          .catch(() => {});
      }
    };

    syncWindowState();

    void win
      .onResized(() => {
        syncWindowState();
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
  }, [isMac]);

  useEffect(() => {
    if (!openMenu) return;
    const onMouseDown = (e: MouseEvent) => {
      const target = e.target as Node;
      const insideLeft = titleBarMenuRef.current?.contains(target) ?? false;
      const insideUpdate = updateMenuRef.current?.contains(target) ?? false;
      if (!insideLeft && !insideUpdate) {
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

  const handleQuickToggleLanguage = () => {
    void setLanguagePref(locale === "en" ? "zh-CN" : "en");
    setOpenMenu(null);
  };

  const handleOpenAiSettings = useCallback(() => {
    setOpenMenu(null);
    if (onOpenSettingsAi) {
      onOpenSettingsAi();
    } else {
      onSelectTab("settings");
    }
  }, [onOpenSettingsAi, onSelectTab]);

  const isOrderCustom = useMemo(
    () => navOrder.some((id, idx) => DEFAULT_NAV_ORDER[idx] !== id),
    [navOrder],
  );

  const isFullHeightTab =
    appMode === "omicwork" ||
    activeTab === "zotero" ||
    activeTab === "lab" ||
    activeTab === "scholars";
  const effectiveSidebarWidth = expanded ? sidebarWidth : COLLAPSED_SIDEBAR_WIDTH;
  const titlebarBreadcrumb =
    appMode === "omicwork"
      ? omicworkSubtitle?.trim() || "OmicWork"
      : tr(TAB_LABELS[activeTab][0], TAB_LABELS[activeTab][1]);
  const resolvedModel = activeModel?.trim() || aiStatus?.activeModel || "";
  const aiReady = Boolean(aiStatus?.ready);
  const aiProviderLabel =
    aiStatus?.activeProvider === "custom_api"
      ? tr("自定义 API", "Custom API")
      : aiStatus?.activeProvider === "antigravity_cli"
        ? "Gemini"
        : "Codex";

  return (
    <div
      className="orion-shell-root flex h-full w-full flex-col overflow-hidden"
      style={{ backgroundColor: "var(--bg-canvas)", color: "var(--text-primary)" }}
    >
      {/* Immersive Title Bar (38px Unified Overlay on macOS; 34px Custom Frameless on Windows) */}
      <header
        data-tauri-drag-region={isMac ? "" : undefined}
        onDoubleClick={
          isMac
            ? (e) => {
                if (e.target === e.currentTarget) handleWinToggleMaximize();
              }
            : undefined
        }
        className={cn(
          "orion-titlebar no-print relative z-40 flex shrink-0 items-center justify-between select-none",
          isMac ? "h-[38px]" : "h-[34px]",
        )}
        style={{
          backgroundColor: "var(--titlebar-bg, var(--rail-bg))",
          borderBottom: "var(--chrome-border-w, 1px) solid var(--titlebar-border, var(--border-subtle))",
        }}
      >
        <div
          ref={titleBarMenuRef}
          data-tauri-drag-region={isMac ? "" : undefined}
          onDoubleClick={
            isMac
              ? (e) => {
                  if (e.target === e.currentTarget) handleWinToggleMaximize();
                }
              : undefined
          }
          className={cn(
            "relative flex h-full items-center",
            isMac
              ? cn(
                  "gap-1 transition-[padding-left] duration-200",
                  isFullscreen ? "pl-3" : "pl-[78px]",
                )
              : "gap-0.5 pl-2",
          )}
        >
          {/* Clickable Brand -> Version / About Popover */}
          <div className="relative">
            <button
              type="button"
              data-no-ripple="true"
              onClick={() => setOpenMenu((m) => (m === "about" ? null : "about"))}
              className={cn(
                "orion-toolbar-btn flex h-[26px] cursor-pointer items-center gap-1.5 rounded-md px-2 text-[12px] font-semibold tracking-tight transition-colors",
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
              className="orion-glass-popover absolute top-[calc(100%+6px)] left-0 z-50 w-[304px] rounded-xl p-3"
            >
              <div className="flex items-center gap-2.5 px-1">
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
                className="mt-2.5 space-y-1 rounded-lg border px-2.5 py-2 text-[11.5px]"
                style={{
                  backgroundColor: "var(--glass-inset-bg)",
                  borderColor: "var(--glass-inset-border)",
                }}
              >
                <button
                  type="button"
                  data-no-ripple="true"
                  onClick={handleOpenAiSettings}
                  title={tr("点击前往设置 · AI 引擎", "Click to configure AI Engine")}
                  className="group -mx-1.5 flex w-[calc(100%+0.75rem)] cursor-pointer items-center justify-between gap-2 rounded-md px-1.5 py-1 text-left transition-colors hover:bg-[var(--glass-hover)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--accent-border)]"
                >
                  <span style={{ color: "var(--text-muted)" }}>AI ({aiProviderLabel})</span>
                  <span className="inline-flex min-w-0 items-center gap-1.5 font-mono text-[11px]">
                    <PulseDot
                      size={6}
                      active={aiReady}
                      color={aiReady ? "var(--emerald)" : "var(--amber)"}
                    />
                    <span className="truncate" style={{ color: "var(--text-primary)" }}>
                      {resolvedModel ||
                        (aiReady ? tr("已就绪", "Ready") : tr("待配置", "Not configured"))}
                    </span>
                    <ChevronRight
                      className="h-3 w-3 shrink-0 opacity-45 transition-transform duration-150 group-hover:translate-x-0.5 group-hover:opacity-85"
                      style={{ color: "var(--text-muted)" }}
                    />
                  </span>
                </button>
                <div className="flex items-center justify-between gap-2 py-0.5">
                  <span style={{ color: "var(--text-muted)" }}>Zotero</span>
                  <span
                    className="tabular-nums text-[11px]"
                    style={{ color: "var(--text-primary)" }}
                  >
                    {typeof zoteroTotalItems === "number"
                      ? tr("{count} 篇", "{count} items", { count: zoteroTotalItems })
                      : tr("本地", "Local")}
                    {pendingWritesCount > 0
                      ? tr(" · {count} 待回写", " · {count} queued", { count: pendingWritesCount })
                      : ""}
                  </span>
                </div>
                <div className="flex items-center justify-between gap-2 py-0.5">
                  <span style={{ color: "var(--text-muted)" }}>
                    {tr("研究线", "Research Lines")}
                  </span>
                  <span
                    className="tabular-nums text-[11px]"
                    style={{ color: "var(--text-primary)" }}
                  >
                    {tr("{count} 条", "{count}", { count: researchLineCount })}
                  </span>
                </div>
              </div>

              <div role="menu" aria-label="Orion Studio" className="mt-2.5 flex flex-col">
                {/* Workspace Management */}
                <div className="space-y-0.5">
                  <TitleMenuItem
                    icon={<Compass className="h-3.5 w-3.5" style={{ color: "var(--accent)" }} />}
                    label={tr("管理研究线", "Manage Research Lines")}
                    trailing={
                      <span
                        className="inline-flex h-[18px] min-w-[20px] items-center justify-center rounded-md border px-1.5 font-mono text-[10.5px] font-medium tabular-nums"
                        style={{
                          backgroundColor: "var(--glass-inset-bg)",
                          borderColor: "var(--glass-inset-border)",
                          color: "var(--text-secondary)",
                        }}
                      >
                        {researchLineCount}
                      </span>
                    }
                    onClick={() => {
                      setOpenMenu(null);
                      onOpenResearchLines();
                    }}
                  />
                  {isMac && appMode === "orionwork" && isOrderCustom && (
                    <TitleMenuItem
                      icon={<RotateCcw className="h-3.5 w-3.5" />}
                      label={tr("重置导航顺序", "Reset Navigation Order")}
                      onClick={handleResetNavOrder}
                    />
                  )}
                </div>

                <TitleMenuDivider />

                {/* Appearance & Language */}
                <div className="space-y-0.5">
                  <TitleMenuItem
                    icon={
                      resolvedTheme === "dark" ? (
                        <Sun className="h-3.5 w-3.5" />
                      ) : (
                        <Moon className="h-3.5 w-3.5" />
                      )
                    }
                    label={
                      resolvedTheme === "dark"
                        ? tr("切换浅色外观", "Switch to Light Mode")
                        : tr("切换深色外观", "Switch to Dark Mode")
                    }
                    onClick={() => {
                      setOpenMenu(null);
                      toggleTheme();
                    }}
                  />
                  <TitleMenuItem
                    icon={<Languages className="h-3.5 w-3.5" />}
                    label={tr("界面语言", "Language")}
                    trailing={
                      <span
                        className="inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10.5px] font-medium"
                        style={{
                          backgroundColor: "var(--glass-inset-bg)",
                          borderColor: "var(--glass-inset-border)",
                          color: "var(--text-secondary)",
                        }}
                      >
                        <span style={{ color: "var(--text-primary)" }}>
                          {locale === "en" ? "EN" : "中文"}
                        </span>
                        <span className="opacity-45">→</span>
                        <span>{locale === "en" ? "中文" : "EN"}</span>
                      </span>
                    }
                    onClick={handleQuickToggleLanguage}
                  />
                </div>

                <TitleMenuDivider />

                {/* Onboarding & Help */}
                <div className="space-y-0.5">
                  <TitleMenuItem
                    icon={<Wand2 className="h-3.5 w-3.5" />}
                    label={tr("重新运行初始引导", "Re-run Setup Wizard")}
                    onClick={() => {
                      setOpenMenu(null);
                      window.dispatchEvent(new Event("orion:open-onboarding"));
                    }}
                  />
                  <TitleMenuItem
                    icon={
                      <RefreshCw
                        className={cn("h-3.5 w-3.5", checkingUpdate && "animate-spin")}
                        style={{ color: updateInfo?.hasUpdate ? "var(--accent)" : undefined }}
                      />
                    }
                    label={
                      isUpdating
                        ? tr("查看更新进度…", "View Update Progress…")
                        : checkingUpdate
                          ? tr("正在检查更新…", "Checking for Updates…")
                          : tr("检查更新", "Check for Updates")
                    }
                    trailing={
                      updateInfo?.hasUpdate && !checkingUpdate ? (
                        <Badge variant="accent" size="xs" className="font-mono">
                          v{updateInfo.latestVersion}
                        </Badge>
                      ) : undefined
                    }
                    disabled={checkingUpdate}
                    onClick={() => void handleManualCheckUpdate()}
                  />
                  <TitleMenuItem
                    icon={<GitBranch className="h-3.5 w-3.5" />}
                    label={tr("GitHub 项目主页", "GitHub Repository")}
                    trailing={
                      <ExternalLink
                        className="h-3 w-3 opacity-55 transition-opacity group-hover:opacity-90"
                        style={{ color: "var(--text-muted)" }}
                      />
                    }
                    onClick={() => {
                      setOpenMenu(null);
                      void openExternalUrl("https://github.com/BowenXiao1229/orion-studio");
                    }}
                  />
                </div>
              </div>

              <div
                className="mt-2.5 flex items-center justify-between border-t px-1 pt-2 text-[10.5px]"
                style={{
                  borderColor: "var(--border-subtle)",
                  color: "var(--text-muted)",
                }}
              >
                <span className="inline-flex items-center gap-1">
                  <Keyboard className="h-3 w-3" />
                  {isMac
                    ? tr("⌘I 快记 Idea", "⌘I Quick Idea")
                    : tr("Ctrl+I 快记 Idea", "Ctrl+I Quick Idea")}
                </span>
                <span className="font-mono">Tauri v2 · SQLite</span>
              </div>
            </MotionPopover>
          </div>

          {/* Horizontal Segmented Pill Mode Switcher: [ OrionWork | OmicWork ] */}
          <div
            role="tablist"
            aria-label={tr("工作模式切换", "Workspace mode switcher")}
            className={cn(
              "relative mx-1 inline-flex h-[26px] shrink-0 items-center p-[2px]",
              isMac ? "rounded-full" : "rounded-lg",
            )}
            style={{
              backgroundColor: "var(--mac-segment-bg, var(--bg-surface))",
              border:
                "var(--chrome-border-w, 1px) solid var(--mac-control-border, var(--border-subtle))",
            }}
          >
            {(
              [
                {
                  id: "orionwork" as const,
                  label: "OrionWork",
                  title: tr(
                    "切换到 OrionWork（文献 · 学者 · 实验 · 记账）",
                    "Switch to OrionWork (Literature · Scholars · Lab · Accounting)",
                  ),
                },
                {
                  id: "omicwork" as const,
                  label: "OmicWork",
                  title:
                    omicworkAttentionCount > 0
                      ? tr(
                          "切换到 OmicWork 生信分析工作台（{count} 项待处理）",
                          "Switch to OmicWork Bioinfo Workbench ({count} pending)",
                          { count: omicworkAttentionCount },
                        )
                      : tr(
                          "切换到 OmicWork 生信分析工作台",
                          "Switch to OmicWork Bioinfo Workbench",
                        ),
                },
              ] as const
            ).map((seg) => {
              const active = appMode === seg.id;
              const showAttentionDot =
                seg.id === "omicwork" && appMode !== "omicwork" && omicworkAttentionCount > 0;
              return (
                <button
                  key={seg.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  data-no-ripple="true"
                  title={seg.title}
                  onClick={() => {
                    setOpenMenu(null);
                    onChangeAppMode(seg.id);
                  }}
                  className={cn(
                    "relative inline-flex h-[20px] cursor-pointer items-center gap-1.5 px-2 text-[11px] font-medium tracking-tight transition-colors select-none",
                    isMac ? "rounded-full" : "rounded-[6px]",
                    !active && "hover:text-[var(--text-primary)]",
                  )}
                  style={{
                    color: active ? "var(--accent)" : "var(--text-secondary)",
                  }}
                >
                  {active && (
                    <motion.span
                      layoutId="orion-app-mode-pill"
                      transition={SPRING_PILL}
                      className={cn(
                        "pointer-events-none absolute inset-0 border",
                        isMac ? "rounded-full" : "rounded-[6px]",
                      )}
                      style={{
                        backgroundColor: "var(--accent-soft)",
                        borderColor: "var(--accent-border)",
                      }}
                    />
                  )}
                  {seg.id === "orionwork" ? (
                    <OrionLogo size={13} variant="mark" className="relative z-10 shrink-0" />
                  ) : (
                    <OmicWorkLogo
                      size={14}
                      variant={active ? "color" : "mono"}
                      className="relative z-10 shrink-0"
                    />
                  )}
                  <span className="relative z-10 whitespace-nowrap">{seg.label}</span>
                  {showAttentionDot && (
                    <span
                      className="relative z-10 inline-block h-1.5 w-1.5 shrink-0 rounded-full"
                      style={{ backgroundColor: "var(--amber)" }}
                      aria-label={tr("{count} 项待处理", "{count} pending", {
                        count: omicworkAttentionCount,
                      })}
                    />
                  )}
                </button>
              );
            })}
          </div>

          {/* Sidebar Expand / Collapse */}
          <button
            type="button"
            data-no-ripple="true"
            onClick={() => setExpanded((v) => !v)}
            title={expanded ? tr("收起侧栏", "Collapse sidebar") : tr("展开侧栏", "Expand sidebar")}
            className="orion-toolbar-icon-btn flex h-[26px] w-[26px] cursor-pointer items-center justify-center rounded-md transition-colors hover:bg-[var(--bg-hover)]"
            style={{ color: "var(--text-secondary)" }}
          >
            {expanded ? (
              <PanelLeftClose className="h-3.5 w-3.5" />
            ) : (
              <PanelLeftOpen className="h-3.5 w-3.5" />
            )}
          </button>

          {/* Compact View & Window Menus (Windows/Linux inline menus; macOS uses native system Menu Bar) */}
          {!isMac && (
            <>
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
                  {tr("视图", "View")}
                </button>
                <MotionPopover
                  open={openMenu === "view"}
                  origin="top"
                  className="orion-glass-popover absolute top-[calc(100%+6px)] left-0 z-50 w-56 rounded-xl p-1.5"
                >
                  <div role="menu" aria-label={tr("视图", "View")} className="space-y-0.5">
                    <TitleMenuItem
                      icon={
                        expanded ? (
                          <PanelLeftClose className="h-3.5 w-3.5" />
                        ) : (
                          <PanelLeftOpen className="h-3.5 w-3.5" />
                        )
                      }
                      label={
                        expanded
                          ? tr("收起左侧栏", "Collapse Sidebar")
                          : tr("展开左侧栏", "Expand Sidebar")
                      }
                      onClick={() => {
                        setExpanded((v) => !v);
                        setOpenMenu(null);
                      }}
                    />
                    <TitleMenuItem
                      icon={
                        resolvedTheme === "dark" ? (
                          <Sun className="h-3.5 w-3.5" />
                        ) : (
                          <Moon className="h-3.5 w-3.5" />
                        )
                      }
                      label={
                        resolvedTheme === "dark"
                          ? tr("浅色外观", "Light Mode")
                          : tr("深色外观", "Dark Mode")
                      }
                      onClick={() => {
                        toggleTheme();
                        setOpenMenu(null);
                      }}
                    />
                    <TitleMenuItem
                      icon={<Languages className="h-3.5 w-3.5" />}
                      label={tr("界面语言", "Language")}
                      trailing={
                        <span
                          className="inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10.5px] font-medium"
                          style={{
                            backgroundColor: "var(--glass-inset-bg)",
                            borderColor: "var(--glass-inset-border)",
                            color: "var(--text-secondary)",
                          }}
                        >
                          <span style={{ color: "var(--text-primary)" }}>
                            {locale === "en" ? "EN" : "中文"}
                          </span>
                          <span className="opacity-45">→</span>
                          <span>{locale === "en" ? "中文" : "EN"}</span>
                        </span>
                      }
                      onClick={handleQuickToggleLanguage}
                    />
                    <TitleMenuDivider />
                    <TitleMenuItem
                      icon={<Compass className="h-3.5 w-3.5" style={{ color: "var(--accent)" }} />}
                      label={tr("研究线管理", "Research Lines")}
                      onClick={() => {
                        setOpenMenu(null);
                        onOpenResearchLines();
                      }}
                    />
                    {appMode === "orionwork" && isOrderCustom && (
                      <TitleMenuItem
                        icon={<RotateCcw className="h-3.5 w-3.5" />}
                        label={tr("重置导航顺序", "Reset Navigation Order")}
                        onClick={handleResetNavOrder}
                      />
                    )}
                  </div>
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
                  {tr("窗口", "Window")}
                </button>
                <MotionPopover
                  open={openMenu === "window"}
                  origin="top"
                  className="orion-glass-popover absolute top-[calc(100%+6px)] left-0 z-50 w-44 rounded-xl p-1.5"
                >
                  <div role="menu" aria-label={tr("窗口", "Window")} className="space-y-0.5">
                    <TitleMenuItem
                      icon={<Minus className="h-3.5 w-3.5" />}
                      label={tr("最小化", "Minimize")}
                      onClick={handleWinMinimize}
                    />
                    <TitleMenuItem
                      icon={<Square className="h-3 w-3" />}
                      label={isMaximized ? tr("还原窗口", "Restore Window") : tr("最大化", "Maximize")}
                      onClick={handleWinToggleMaximize}
                    />
                    <TitleMenuDivider />
                    <TitleMenuItem
                      icon={<X className="h-3.5 w-3.5" />}
                      label={tr("关闭窗口", "Close Window")}
                      onClick={handleWinClose}
                    />
                  </div>
                </MotionPopover>
              </div>
            </>
          )}

          <span
            className="mx-1.5 h-3.5 w-[1px]"
            style={{ backgroundColor: "var(--border-subtle)" }}
            aria-hidden="true"
          />

          <span
            data-tauri-drag-region=""
            onDoubleClick={isMac ? handleWinToggleMaximize : undefined}
            className="max-w-[240px] truncate text-[11.5px] font-medium"
            style={{ color: "var(--text-muted)" }}
            title={titlebarBreadcrumb}
          >
            {titlebarBreadcrumb}
          </span>
        </div>

        {/* Center Flexible Drag Region */}
        <div
          data-tauri-drag-region=""
          onDoubleClick={handleWinToggleMaximize}
          className="h-full min-w-[40px] flex-1"
        />

        {/* Right: Model Pill + GitHub Update Pill + Platform Window Controls */}
        <div
          data-tauri-drag-region={isMac ? "" : undefined}
          onDoubleClick={
            isMac
              ? (e) => {
                  if (e.target === e.currentTarget) handleWinToggleMaximize();
                }
              : undefined
          }
          className={cn("flex h-full items-center", isMac && "gap-2 pr-3")}
        >
          {resolvedModel && (
            <button
              type="button"
              data-no-ripple="true"
              onClick={handleOpenAiSettings}
              aria-label={tr(
                "前往 AI 引擎设置（当前模型：{model}）",
                "Open AI Engine settings (current model: {model})",
                { model: resolvedModel },
              )}
              title={
                aiStatus?.summary
                  ? `${aiStatus.summary} · ${tr("点击前往 AI 引擎设置", "Click to configure AI Engine")}`
                  : tr("点击前往 AI 引擎设置（{model}）", "Configure AI Engine ({model})", {
                      model: resolvedModel,
                    })
              }
              className={cn(
                "orion-toolbar-pill hidden h-[22px] cursor-pointer items-center gap-1.5 rounded-md border px-2 font-mono text-[10.5px] transition-colors hover:border-[var(--border-strong)] sm:inline-flex",
                !isMac && "mr-2",
              )}
              style={{
                backgroundColor: "var(--mac-control-bg, var(--bg-surface))",
                borderColor: "var(--mac-control-border, var(--border-subtle))",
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

          {/* GitHub Update Status-Bar Button & Details Popover */}
          <div ref={updateMenuRef} className="relative flex h-full items-center">
            <AnimatePresence>
              {updateMinimized && updateProgress?.phase === "downloading" ? (
                <motion.button
                  key="update-downloading-pill"
                  type="button"
                  data-no-ripple="true"
                  initial={{ opacity: 0, scale: 0.92, y: -2 }}
                  animate={{ opacity: 1, scale: 1, y: 0 }}
                  exit={{ opacity: 0, scale: 0.92 }}
                  transition={SPRING_SNAPPY}
                  onClick={() => {
                    setOpenMenu(null);
                    setUpdateMinimized(false);
                    setUpdateModalOpen(true);
                  }}
                  title={tr("点击展开更新进度", "Click to expand update progress")}
                  className={cn(
                    "orion-toolbar-pill relative inline-flex h-[22px] cursor-pointer items-center gap-1.5 overflow-hidden rounded-md border px-2 text-[10.5px] font-medium transition-colors hover:brightness-110",
                    !isMac && "mr-2",
                  )}
                  style={{
                    backgroundColor: "var(--accent-soft)",
                    borderColor: "var(--accent-border)",
                    color: "var(--accent)",
                  }}
                >
                  <span
                    className="pointer-events-none absolute inset-y-0 left-0 opacity-25 transition-[width] duration-150"
                    style={{
                      width: `${Math.max(4, Math.min(100, Math.round(updateProgress.percent)))}%`,
                      backgroundColor: "var(--accent)",
                    }}
                  />
                  <Loader2 className="relative z-10 h-3 w-3 shrink-0 animate-spin" />
                  <span className="relative z-10 tabular-nums whitespace-nowrap">
                    {updateProgress.totalBytes > 0
                      ? tr("更新中 {pct}%", "Updating {pct}%", {
                          pct: Math.round(updateProgress.percent),
                        })
                      : tr("正在下载更新…", "Updating…")}
                  </span>
                </motion.button>
              ) : (
                updateInfo?.hasUpdate &&
                dismissedUpdateVersion !== updateInfo.latestVersion && (
                  <motion.button
                    key={updateInfo.latestVersion}
                    type="button"
                    data-no-ripple="true"
                    initial={{ opacity: 0, scale: 0.9, y: -2 }}
                    animate={{ opacity: 1, scale: 1, y: 0 }}
                    exit={{ opacity: 0, scale: 0.9 }}
                    transition={SPRING_SNAPPY}
                    onClick={() => {
                      if (isUpdating) {
                        setOpenMenu(null);
                        setUpdateMinimized(false);
                        setUpdateModalOpen(true);
                      } else {
                        setOpenMenu((m) => (m === "update" ? null : "update"));
                      }
                    }}
                    title={tr(
                      "发现新版本 v{version}，点击查看更新详情",
                      "New version v{version} available — click for details",
                      { version: updateInfo.latestVersion },
                    )}
                    className={cn(
                      "orion-toolbar-pill inline-flex h-[22px] cursor-pointer items-center gap-1.5 rounded-md border px-2 text-[10.5px] font-medium transition-colors hover:brightness-110",
                      !isMac && "mr-2",
                    )}
                    style={{
                      backgroundColor: "var(--accent-soft)",
                      borderColor: "var(--accent-border)",
                      color: "var(--accent)",
                    }}
                  >
                    <PulseDot size={5} active color="var(--accent)" />
                    <ArrowUpCircle className="h-3 w-3 shrink-0" />
                    <span className="whitespace-nowrap">
                      {tr("新版 v{version}", "Update v{version}", {
                        version: updateInfo.latestVersion,
                      })}
                    </span>
                  </motion.button>
                )
              )}
            </AnimatePresence>

            <MotionPopover
              open={openMenu === "update" && Boolean(updateInfo?.hasUpdate)}
              origin="top"
              className={cn(
                "orion-glass-popover absolute top-[calc(100%+6px)] z-50 w-[340px] rounded-xl p-3.5",
                isMac ? "right-0" : "right-2",
              )}
            >
              {updateInfo && (
                <>
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <ArrowUpCircle
                          className="h-4 w-4 shrink-0"
                          style={{ color: "var(--accent)" }}
                        />
                        <span
                          className="text-[13px] font-semibold tracking-tight"
                          style={{ color: "var(--text-primary)" }}
                        >
                          {tr("发现新版本", "Update Available")}
                        </span>
                      </div>
                      <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px]">
                        <span
                          className="rounded px-1.5 py-0.5 font-mono"
                          style={{
                            backgroundColor: "var(--glass-inset-bg)",
                            color: "var(--text-secondary)",
                            border: "1px solid var(--glass-inset-border)",
                          }}
                        >
                          v{updateInfo.currentVersion || appVersion} → v{updateInfo.latestVersion}
                        </span>
                        {updateInfo.publishedAt && (
                          <span style={{ color: "var(--text-muted)" }}>
                            {fmtDate(updateInfo.publishedAt)}
                          </span>
                        )}
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => setOpenMenu(null)}
                      aria-label={tr("关闭", "Close")}
                      className="flex h-6 w-6 cursor-pointer items-center justify-center rounded-md transition-colors hover:bg-[var(--bg-hover)]"
                      style={{ color: "var(--text-muted)" }}
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </div>

                  {updateInfo.releaseName && (
                    <div
                      className="mt-2.5 truncate text-[12px] font-medium"
                      style={{ color: "var(--text-primary)" }}
                    >
                      {updateInfo.releaseName}
                    </div>
                  )}

                  <div
                    className="mt-2 max-h-[210px] overflow-y-auto rounded-lg border px-2.5 py-2 text-[11.5px] leading-relaxed whitespace-pre-wrap select-text"
                    style={{
                      backgroundColor: "var(--glass-inset-bg)",
                      borderColor: "var(--glass-inset-border)",
                      color: "var(--text-secondary)",
                    }}
                  >
                    {updateInfo.releaseNotes ||
                      tr(
                        "此版本包含问题修复与体验改进。",
                        "This release includes bug fixes and improvements.",
                      )}
                  </div>

                  {!updateInfo.canDirectInstall && (
                    <div
                      className="mt-2 rounded-lg border px-2.5 py-1.5 text-[11px]"
                      style={{
                        backgroundColor: "var(--amber-soft)",
                        borderColor: "var(--amber-border)",
                        color: "var(--amber)",
                      }}
                    >
                      {tr(
                        "当前平台安装包正在构建或尚未上传，可点击下方按钮前往 Release 页面查看。",
                        "Installer for this platform is not attached yet — visit the Release page to check.",
                      )}
                    </div>
                  )}

                  <div className="mt-3 flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={handleStartDirectUpdate}
                      className="inline-flex flex-1 cursor-pointer items-center justify-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[11.5px] font-medium transition-opacity hover:opacity-90"
                      style={{
                        backgroundColor: "var(--accent)",
                        color: "#ffffff",
                      }}
                    >
                      {updateInfo.canDirectInstall ? (
                        <Download className="h-3.5 w-3.5 shrink-0" />
                      ) : (
                        <ExternalLink className="h-3.5 w-3.5 shrink-0" />
                      )}
                      {updateInfo.canDirectInstall
                        ? tr("立即更新", "Update Now")
                        : tr("前往下载页", "Open Release Page")}
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setOpenMenu(null);
                        void openExternalUrl(updateInfo.releaseUrl);
                      }}
                      className="inline-flex cursor-pointer items-center gap-1 rounded-lg border px-2.5 py-1.5 text-[11.5px] font-medium transition-colors hover:bg-[var(--bg-hover)]"
                      style={{
                        borderColor: "var(--border-subtle)",
                        color: "var(--text-primary)",
                      }}
                    >
                      <ExternalLink className="h-3.5 w-3.5 shrink-0" />
                      {tr("查看 Release", "View Release")}
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setDismissedUpdateVersion(updateInfo.latestVersion);
                        setOpenMenu(null);
                      }}
                      className="orion-btn-ghost px-2 py-1.5 text-[11.5px]"
                    >
                      {tr("稍后", "Dismiss")}
                    </button>
                  </div>
                </>
              )}
            </MotionPopover>
          </div>

          {!isMac && (
            <>
              <button
                type="button"
                data-no-ripple="true"
                onClick={handleWinMinimize}
                aria-label={tr("最小化", "Minimize")}
                title={tr("最小化", "Minimize")}
                className="flex h-full w-11 cursor-pointer items-center justify-center transition-colors hover:bg-[var(--bg-hover)]"
                style={{ color: "var(--text-secondary)" }}
              >
                <Minus className="h-3.5 w-3.5" />
              </button>

              <button
                type="button"
                data-no-ripple="true"
                onClick={handleWinToggleMaximize}
                aria-label={isMaximized ? tr("还原", "Restore") : tr("最大化", "Maximize")}
                title={isMaximized ? tr("还原", "Restore") : tr("最大化", "Maximize")}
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
                aria-label={tr("关闭", "Close")}
                title={tr("关闭", "Close")}
                className="flex h-full w-11 cursor-pointer items-center justify-center transition-colors hover:bg-[#e81123] hover:text-white"
                style={{ color: "var(--text-secondary)" }}
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </>
          )}
        </div>
      </header>

      {/* Shell Body: Left Draggable Sidebar + Main Content */}
      <div className="orion-shell-body flex min-h-0 flex-1 overflow-hidden">
        <motion.aside
          initial={false}
          animate={{ width: effectiveSidebarWidth }}
          transition={isResizingSidebar ? { duration: 0 } : SPRING_DRAWER}
          className="orion-sidebar no-print relative z-20 flex h-full shrink-0 flex-col justify-between select-none"
          style={{
            backgroundColor: "var(--sidebar-bg, var(--rail-bg))",
            borderRight: "var(--chrome-border-w, 1px) solid var(--sidebar-border, var(--border-subtle))",
          }}
        >
          {appMode === "omicwork" && omicworkSidebar ? (
            <div className={cn("flex h-full min-h-0 w-full flex-col", expanded && "overflow-hidden")}>
              {typeof omicworkSidebar === "function" ? omicworkSidebar(expanded) : omicworkSidebar}
            </div>
          ) : (
            <>
              {/* Draggable Primary Navigation Items (Req 2) */}
              <nav className="flex min-w-0 flex-col px-2 py-2.5" aria-label={tr("主导航", "Primary navigation")}>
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
                const label = tr(item.labelZh, item.labelEn);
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
                      title={
                        expanded
                          ? tr("拖动可调整顺序", "Drag to reorder")
                          : tr("{label}（拖动可排序）", "{label} (drag to reorder)", { label })
                      }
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
                            className="orion-sidebar-active-pill pointer-events-none absolute inset-0 rounded-lg"
                            style={{ backgroundColor: "var(--accent-soft)" }}
                          />
                          <motion.span
                            layoutId="orion-sidebar-bar"
                            transition={SPRING_PILL}
                            className="orion-sidebar-active-bar pointer-events-none absolute top-2 bottom-2 -left-2 w-[3px] rounded-r-full"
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
                            title={tr("{count} 条待同步回写", "{count} pending Zotero writes", {
                              count: pendingWritesCount,
                            })}
                          />
                        )}
                      </span>

                      {expanded ? (
                        <span className="relative z-10 flex min-w-0 flex-1 items-center justify-between gap-1 text-[13px] font-medium">
                          <span className="truncate">{label}</span>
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
                            className="orion-rail-tooltip absolute left-[calc(100%+10px)] z-40 rounded-md px-2.5 py-1 text-[12px] font-medium whitespace-nowrap"
                          >
                            {label}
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
            className="orion-sidebar-footer flex min-w-0 flex-col gap-1 px-2 py-2.5"
            style={{
              borderTop: "var(--chrome-border-w, 1px) solid var(--sidebar-border, var(--border-subtle))",
            }}
          >
            {/* Research Lines Trigger (Req 3) */}
            <button
              type="button"
              data-orion-nav="true"
              onClick={onOpenResearchLines}
              title={expanded ? undefined : tr("研究线管理", "Research Lines")}
              className={cn(
                "orion-nav-item group relative flex h-9 w-full min-w-0 items-center rounded-lg transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--accent)]",
                expanded ? "gap-2.5 px-2.5" : "justify-center",
              )}
              style={{ color: "var(--text-secondary)" }}
            >
              <Compass className="h-[17px] w-[17px] shrink-0" />
              {expanded ? (
                <span className="flex min-w-0 flex-1 items-center justify-between gap-1.5 text-[12.5px] font-medium">
                  <span className="truncate">{tr("研究线", "Research Lines")}</span>
                  <span
                    className="shrink-0 tabular-nums rounded-md px-1.5 py-0.5 text-[10.5px]"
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
                  className="orion-rail-tooltip absolute left-[calc(100%+10px)] z-40 rounded-md px-2.5 py-1 text-[12px] font-medium whitespace-nowrap"
                >
                  {tr("研究线 ({count})", "Research Lines ({count})", {
                    count: researchLineCount,
                  })}
                </span>
              )}
            </button>

            {/* Quick Idea Button */}
            <button
              type="button"
              data-orion-nav="true"
              onClick={onOpenQuickIdea}
              title={
                expanded
                  ? undefined
                  : isMac
                    ? tr("快速记 Idea (⌘I)", "Quick Idea (⌘I)")
                    : tr("快速记 Idea (Ctrl+I)", "Quick Idea (Ctrl+I)")
              }
              className={cn(
                "orion-nav-item group relative flex h-9 w-full min-w-0 items-center rounded-lg transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--accent)]",
                expanded ? "gap-2.5 px-2.5" : "justify-center",
              )}
              style={{ color: "var(--text-secondary)" }}
            >
              <Plus className="h-[18px] w-[18px] shrink-0" />
              {expanded ? (
                <span className="flex min-w-0 flex-1 items-center justify-between gap-1.5 text-[12.5px] font-medium">
                  <span className="truncate">{tr("快速记 Idea", "Quick Idea")}</span>
                  <kbd
                    className="shrink-0 rounded border px-1 py-0.5 font-mono text-[10px]"
                    style={{
                      borderColor: "var(--border-subtle)",
                      color: "var(--text-muted)",
                    }}
                  >
                    {isMac ? "⌘I" : "^I"}
                  </kbd>
                </span>
              ) : (
                <span
                  className="orion-rail-tooltip absolute left-[calc(100%+10px)] z-40 rounded-md px-2.5 py-1 text-[12px] font-medium whitespace-nowrap"
                >
                  {isMac
                    ? tr("快速记 Idea (⌘I)", "Quick Idea (⌘I)")
                    : tr("快速记 Idea (Ctrl+I)", "Quick Idea (Ctrl+I)")}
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
                    ? tr("切换浅色", "Switch to Light")
                    : tr("切换深色", "Switch to Dark")
              }
              className={cn(
                "orion-nav-item group relative flex h-9 w-full min-w-0 items-center rounded-lg transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]",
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
                <span className="min-w-0 flex-1 truncate text-left text-[12.5px] font-medium">
                  {resolvedTheme === "dark"
                    ? tr("浅色模式", "Light Mode")
                    : tr("深色模式", "Dark Mode")}
                </span>
              ) : (
                <span
                  className="orion-rail-tooltip absolute left-[calc(100%+10px)] z-40 rounded-md px-2.5 py-1 text-[12px] font-medium whitespace-nowrap"
                >
                  {resolvedTheme === "dark"
                    ? tr("切换浅色", "Switch to Light")
                    : tr("切换深色", "Switch to Dark")}
                </span>
              )}
            </button>

            {/* Settings */}
            <button
              type="button"
              data-orion-nav="true"
              onClick={() => onSelectTab("settings")}
              title={expanded ? undefined : tr("设置", "Settings")}
              className={cn(
                "orion-nav-item group relative flex h-9 w-full min-w-0 items-center rounded-lg transition-colors",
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
                    className="orion-sidebar-active-pill pointer-events-none absolute inset-0 rounded-lg"
                    style={{ backgroundColor: "var(--accent-soft)" }}
                  />
                  <motion.span
                    layoutId="orion-sidebar-bar"
                    transition={SPRING_PILL}
                    className="orion-sidebar-active-bar pointer-events-none absolute top-2 bottom-2 -left-2 w-[3px] rounded-r-full"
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
                <span className="relative z-10 min-w-0 flex-1 truncate text-left text-[12.5px] font-medium">
                  {tr("设置", "Settings")}
                </span>
              ) : (
                <span
                  className="orion-rail-tooltip absolute left-[calc(100%+10px)] z-40 rounded-md px-2.5 py-1 text-[12px] font-medium whitespace-nowrap"
                >
                  {tr("设置", "Settings")}
                </span>
              )}
            </button>
          </div>
            </>
          )}

          {/* Sleek Right-Edge Drag-Resize Handle (Unified Across OrionWork & OmicWork) */}
          {expanded && (
            <div
              role="separator"
              aria-orientation="vertical"
              aria-label={tr(
                "拖动调整侧边栏宽度（双击重置）",
                "Drag to resize sidebar (double-click to reset)",
              )}
              aria-valuemin={MIN_SIDEBAR_WIDTH}
              aria-valuemax={MAX_SIDEBAR_WIDTH}
              aria-valuenow={sidebarWidth}
              tabIndex={0}
              data-no-ripple="true"
              onPointerDown={handleSidebarResizeStart}
              onDoubleClick={handleResetSidebarWidth}
              onKeyDown={(e) => {
                if (e.key === "ArrowLeft") {
                  e.preventDefault();
                  const next = clampSidebarWidth(sidebarWidthRef.current - 12);
                  sidebarWidthRef.current = next;
                  setSidebarWidth(next);
                  persistSidebarWidth(next);
                } else if (e.key === "ArrowRight") {
                  e.preventDefault();
                  const next = clampSidebarWidth(sidebarWidthRef.current + 12);
                  sidebarWidthRef.current = next;
                  setSidebarWidth(next);
                  persistSidebarWidth(next);
                } else if (e.key === "Home" || e.key === "0") {
                  e.preventDefault();
                  handleResetSidebarWidth();
                }
              }}
              title={tr("拖动调整侧边栏宽度 · 双击重置默认", "Drag to resize sidebar · Double-click to reset")}
              className="group/resize absolute top-0 -right-[3px] bottom-0 z-30 w-[6px] cursor-col-resize touch-none select-none focus:outline-none"
            >
              <span
                className={cn(
                  "pointer-events-none absolute top-0 right-[2px] bottom-0 w-[2px] transition-opacity duration-150",
                  isResizingSidebar
                    ? "opacity-90"
                    : "opacity-0 group-hover/resize:opacity-75 group-focus-visible/resize:opacity-85",
                )}
                style={{ backgroundColor: "var(--accent)" }}
              />
            </div>
          )}
        </motion.aside>

        {/* Main Content Area */}
        <div className="relative h-full min-w-0 flex-1">
          <main
            className={cn(
              "h-full w-full min-w-0",
              isFullHeightTab ? "overflow-hidden" : "overflow-y-auto",
            )}
          >
            {children}
          </main>
          <div
            id="orion-main-modal-root"
            className="pointer-events-none absolute inset-0 z-[15]"
          />
        </div>
      </div>

      <AppUpdateModal
        open={updateModalOpen}
        progress={updateProgress}
        updateInfo={updateInfo}
        appVersion={appVersion}
        onMinimize={() => {
          setUpdateMinimized(true);
          setUpdateModalOpen(false);
        }}
        onCancel={handleCancelDirectUpdate}
        onRetry={handleStartDirectUpdate}
        onFallbackBrowserDownload={() => {
          setUpdateModalOpen(false);
          setUpdateMinimized(false);
          if (updateInfo) {
            void openExternalUrl(updateInfo.downloadUrl || updateInfo.releaseUrl);
          }
        }}
        onRevealLocalFile={(path) => {
          void openPath(path, true);
        }}
        onClose={() => {
          setUpdateModalOpen(false);
          setUpdateMinimized(false);
          setUpdateProgress(null);
        }}
      />
    </div>
  );
}
