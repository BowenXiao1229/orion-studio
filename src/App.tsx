import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type { AiProviderStatus, AppSettings, NavTab } from "./types/orion";
import type { OmicWorkProject } from "./types/omicwork";
import {
  aiGetStatus,
  isTauriRuntime,
  listenOrionNavigate,
  settingsGetAll,
  topicList,
  zoteroGetStatus,
} from "./lib/tauri";
import {
  listenOmicWorkUpdated,
  omicworkGetDbRevision,
  omicworkListProjects,
  omicworkMcpGetStatus,
} from "./lib/omicworkApi";
import { attachAutoSyncEventBridge } from "./lib/sync";
import { ThemeProvider, useTheme } from "./components/ThemeContext";
import { ToastProvider } from "./components/ToastContext";
import { Layout, type AppMode } from "./components/Layout";
import { OmicWorkSidebar } from "./components/omicwork/OmicWorkSidebar";
import { GlobalClickRipple, MotionConfig, PageTransition } from "./components/Motion";
import { GlobalContextMenu } from "./components/GlobalContextMenu";
import { QuickIdeaModal, type QuickIdeaDraft } from "./components/QuickIdeaModal";
import { ResearchLinesDrawer } from "./components/ResearchLinesDrawer";
import { OnboardingWizard } from "./components/OnboardingWizard";
import { evaluateNavigationGuards } from "./components/accounting/navigationGuard";
import type { PageNavContext, SettingsCategoryId } from "./components/SharedUi";
import DashboardPage from "./pages/DashboardPage";
import ScholarsPage from "./pages/ScholarsPage";
import IdeasPage from "./pages/IdeasPage";
import TimelinePage from "./pages/TimelinePage";
import ZoteroReaderPage from "./pages/ZoteroReaderPage";
import LabCenterPage from "./pages/LabCenterPage";
import AccountingPage from "./pages/AccountingPage";
import SettingsPage from "./pages/SettingsPage";
import OmicWorkPage, {
  type OmicWorkOutlineJumpRequest,
  type OmicWorkResultsOutline,
} from "./pages/OmicWorkPage";

const APP_MODE_STORAGE_KEY = "orion.app.mode.v1";
const OMICWORK_SESSION_STORAGE_KEY = "orion.omicwork.session.v1";
const OMICWORK_POLL_INTERVAL_MS = 3000;

function loadSavedAppMode(): AppMode {
  try {
    const raw = window.localStorage.getItem(APP_MODE_STORAGE_KEY);
    return raw === "omicwork" ? "omicwork" : "orionwork";
  } catch {
    return "orionwork";
  }
}

function loadSavedOmicSessionId(): string | null {
  try {
    const raw = window.localStorage.getItem(OMICWORK_SESSION_STORAGE_KEY);
    return raw && raw.trim() ? raw.trim() : null;
  } catch {
    return null;
  }
}

const VALID_TABS: ReadonlySet<string> = new Set<NavTab>([
  "dashboard",
  "scholars",
  "ideas",
  "timeline",
  "zotero",
  "lab",
  "accounting",
  "settings",
]);

function OrionAppShell() {
  const { resolvedTheme, toggleTheme } = useTheme();
  const toggleThemeRef = useRef(toggleTheme);
  toggleThemeRef.current = toggleTheme;

  const [appMode, setAppMode] = useState<AppMode>(() => loadSavedAppMode());
  const [activeTab, setActiveTab] = useState<NavTab>("dashboard");
  const [navContext, setNavContext] = useState<PageNavContext | undefined>(undefined);
  const [quickIdeaOpen, setQuickIdeaOpen] = useState(false);
  const [quickIdeaDraft, setQuickIdeaDraft] = useState<QuickIdeaDraft | null>(null);
  const [researchLinesOpen, setResearchLinesOpen] = useState(false);
  const [researchLineCount, setResearchLineCount] = useState(0);
  const [pendingWritesCount, setPendingWritesCount] = useState(0);
  const [zoteroTotalItems, setZoteroTotalItems] = useState<number | undefined>(undefined);

  // OmicWork Dual-Mode State (local-only SQLite + live MCP sync)
  const [omicworkProjects, setOmicworkProjects] = useState<OmicWorkProject[]>([]);
  const [omicworkLoading, setOmicworkLoading] = useState(false);
  const [selectedOmicSessionId, setSelectedOmicSessionId] = useState<string | null>(() =>
    loadSavedOmicSessionId(),
  );
  const [mcpRunning, setMcpRunning] = useState(false);
  const [mcpPort, setMcpPort] = useState(47891);
  const [omicworkResultsOutline, setOmicworkResultsOutline] =
    useState<OmicWorkResultsOutline | null>(null);
  const [omicworkOutlineJump, setOmicworkOutlineJump] =
    useState<OmicWorkOutlineJumpRequest | null>(null);
  const omicworkOutlineJumpNonceRef = useRef(0);

  // Global User Profile, Dual AI Status & First-Run Onboarding
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [aiStatus, setAiStatus] = useState<AiProviderStatus | null>(null);
  const [onboardingOpen, setOnboardingOpen] = useState(false);

  const appModeRef = useRef<AppMode>(appMode);
  appModeRef.current = appMode;
  const activeTabRef = useRef<NavTab>(activeTab);
  activeTabRef.current = activeTab;
  const selectedOmicSessionIdRef = useRef<string | null>(selectedOmicSessionId);
  selectedOmicSessionIdRef.current = selectedOmicSessionId;
  const knownOmicSessionIdsRef = useRef<Set<string> | null>(null);
  const omicworkDbRevRef = useRef<number | null>(null);
  const navGuardSeqRef = useRef(0);

  const persistAppMode = useCallback((mode: AppMode) => {
    setAppMode(mode);
    try {
      window.localStorage.setItem(APP_MODE_STORAGE_KEY, mode);
    } catch {
      // Ignore storage quota issues
    }
  }, []);

  const handleSelectOmicSession = useCallback((sessionId: string | null) => {
    setSelectedOmicSessionId(sessionId);
    setOmicworkOutlineJump(null);
    if (!sessionId) {
      setOmicworkResultsOutline(null);
    }
    try {
      if (sessionId) {
        window.localStorage.setItem(OMICWORK_SESSION_STORAGE_KEY, sessionId);
      } else {
        window.localStorage.removeItem(OMICWORK_SESSION_STORAGE_KEY);
      }
    } catch {
      // Ignore storage quota issues
    }
  }, []);

  const refreshOmicWorkMcpStatus = useCallback(() => {
    if (!isTauriRuntime()) return;
    void omicworkMcpGetStatus()
      .then((st) => {
        setMcpRunning(st.httpRunning);
        setMcpPort(st.httpPort || 47891);
      })
      .catch(() => {});
  }, []);

  const refreshOmicWorkProjects = useCallback(
    (options?: { silent?: boolean; candidateSessionId?: string | null }) => {
      if (!isTauriRuntime()) return;
      if (!options?.silent) setOmicworkLoading(true);
      void omicworkListProjects({ includeSessions: true })
        .then((projects) => {
          setOmicworkProjects(projects);
          const allSessionIds = new Set<string>();
          let newestArrivedId: string | null = null;
          let newestArrivedTs = -1;
          const prevKnown = knownOmicSessionIdsRef.current;

          for (const project of projects) {
            for (const sess of project.sessions) {
              allSessionIds.add(sess.id);
              if (prevKnown && !prevKnown.has(sess.id)) {
                const ts = Date.parse(sess.updatedAt) || 0;
                if (newestArrivedId === null || ts > newestArrivedTs) {
                  newestArrivedTs = ts;
                  newestArrivedId = sess.id;
                }
              }
            }
          }
          knownOmicSessionIdsRef.current = allSessionIds;

          const currentId = selectedOmicSessionIdRef.current;
          if (currentId && !allSessionIds.has(currentId)) {
            handleSelectOmicSession(null);
          } else if (!currentId && appModeRef.current === "omicwork") {
            const candidate = options?.candidateSessionId;
            if (candidate && allSessionIds.has(candidate)) {
              handleSelectOmicSession(candidate);
            } else if (newestArrivedId) {
              handleSelectOmicSession(newestArrivedId);
            }
          }
        })
        .catch(() => {})
        .finally(() => {
          if (!options?.silent) setOmicworkLoading(false);
        });
    },
    [handleSelectOmicSession],
  );

  const handleChangeAppMode = useCallback(
    (mode: AppMode) => {
      if (mode === appModeRef.current) return;
      persistAppMode(mode);
      if (mode === "omicwork") {
        refreshOmicWorkProjects({ silent: true });
        refreshOmicWorkMcpStatus();
      } else {
        setOmicworkResultsOutline(null);
        setOmicworkOutlineJump(null);
      }
    },
    [persistAppMode, refreshOmicWorkProjects, refreshOmicWorkMcpStatus],
  );

  const handleNavigate = useCallback((tab: NavTab, ctx?: PageNavContext) => {
    const currentTab = activeTabRef.current;
    if (tab === currentTab && ctx === undefined) return;
    const guardResult = evaluateNavigationGuards({ tab, ctx }, currentTab);
    if (guardResult === true) {
      navGuardSeqRef.current += 1;
      setNavContext(ctx);
      setActiveTab(tab);
      return;
    }
    if (guardResult === false) return;
    const seq = ++navGuardSeqRef.current;
    void guardResult
      .then((allowed) => {
        if (allowed && navGuardSeqRef.current === seq) {
          setNavContext(ctx);
          setActiveTab(tab);
        }
      })
      .catch(() => {});
  }, []);

  const handleResultsOutlineChange = useCallback(
    (outline: OmicWorkResultsOutline | null) => {
      setOmicworkResultsOutline(outline);
      if (!outline) {
        setOmicworkOutlineJump(null);
      }
    },
    [],
  );

  const handleOpenSettingsCategory = useCallback(
    (category: SettingsCategoryId) => {
      if (appModeRef.current !== "orionwork") {
        persistAppMode("orionwork");
      }
      handleNavigate("settings", { settingsCategory: category });
    },
    [persistAppMode, handleNavigate],
  );

  const handleOpenSettingsMcp = useCallback(() => {
    handleOpenSettingsCategory("mcp");
  }, [handleOpenSettingsCategory]);

  const handleOpenSettingsAi = useCallback(() => {
    handleOpenSettingsCategory("ai");
  }, [handleOpenSettingsCategory]);

  const refreshPendingWrites = useCallback(() => {
    if (!isTauriRuntime()) return;
    zoteroGetStatus()
      .then((st) => {
        setPendingWritesCount(st.pendingWritesCount);
        setZoteroTotalItems(st.dbExists ? st.totalItems : undefined);
      })
      .catch(() => {});
  }, []);

  const refreshResearchLineCount = useCallback(() => {
    if (!isTauriRuntime()) return;
    topicList()
      .then((list) => setResearchLineCount(list.filter((t) => t.active).length))
      .catch(() => {});
  }, []);

  const refreshProfileAndAi = useCallback((checkOnboarding = false) => {
    if (!isTauriRuntime()) return;
    settingsGetAll()
      .then((s) => {
        setSettings(s);
        if (checkOnboarding && !s.onboardingCompleted) {
          setOnboardingOpen(true);
        }
      })
      .catch(() => {});

    aiGetStatus()
      .then((st) => setAiStatus(st))
      .catch(() => {});
  }, []);

  useEffect(() => {
    refreshPendingWrites();
    refreshResearchLineCount();
    refreshProfileAndAi(true);
    refreshOmicWorkProjects();
    refreshOmicWorkMcpStatus();
    const detachAutoSyncBridge = attachAutoSyncEventBridge();

    const onZoteroChanged = () => refreshPendingWrites();
    const onSettingsChanged = () => refreshProfileAndAi(false);
    const onOmicWorkMcpUpdated = () => {
      refreshOmicWorkMcpStatus();
      refreshOmicWorkProjects({ silent: true });
    };
    const onAiChanged = () => {
      if (!isTauriRuntime()) return;
      settingsGetAll()
        .then((s) => setSettings(s))
        .catch(() => {});
      aiGetStatus()
        .then((st) => setAiStatus(st))
        .catch(() => {});
    };
    const onOpenOnboarding = () => {
      refreshProfileAndAi(false);
      setOnboardingOpen(true);
    };
    const onOpenResearchLines = () => setResearchLinesOpen(true);
    const onResearchLinesUpdated = () => refreshResearchLineCount();
    const onSyncCompleted = () => {
      refreshPendingWrites();
      refreshResearchLineCount();
      refreshProfileAndAi(false);
    };
    const onOpenQuickIdea = (e: Event) => {
      const customEv = e as CustomEvent<QuickIdeaDraft | undefined>;
      setQuickIdeaDraft(customEv.detail ?? null);
      setQuickIdeaOpen(true);
    };

    window.addEventListener("orion:zotero-updated", onZoteroChanged);
    window.addEventListener("orion:settings-updated", onSettingsChanged);
    window.addEventListener("orion:settings-changed", onSettingsChanged);
    window.addEventListener("orion:omicwork-mcp-updated", onOmicWorkMcpUpdated);
    window.addEventListener("orion:ai-updated", onAiChanged);
    window.addEventListener("orion:open-onboarding", onOpenOnboarding);
    window.addEventListener("orion:open-research-lines", onOpenResearchLines);
    window.addEventListener("orion:research-lines-updated", onResearchLinesUpdated);
    window.addEventListener("orion:sync-completed", onSyncCompleted);
    window.addEventListener("orion:open-quick-idea", onOpenQuickIdea);
    return () => {
      detachAutoSyncBridge();
      window.removeEventListener("orion:zotero-updated", onZoteroChanged);
      window.removeEventListener("orion:settings-updated", onSettingsChanged);
      window.removeEventListener("orion:settings-changed", onSettingsChanged);
      window.removeEventListener("orion:omicwork-mcp-updated", onOmicWorkMcpUpdated);
      window.removeEventListener("orion:ai-updated", onAiChanged);
      window.removeEventListener("orion:open-onboarding", onOpenOnboarding);
      window.removeEventListener("orion:open-research-lines", onOpenResearchLines);
      window.removeEventListener("orion:research-lines-updated", onResearchLinesUpdated);
      window.removeEventListener("orion:sync-completed", onSyncCompleted);
      window.removeEventListener("orion:open-quick-idea", onOpenQuickIdea);
    };
  }, [
    refreshPendingWrites,
    refreshResearchLineCount,
    refreshProfileAndAi,
    refreshOmicWorkProjects,
    refreshOmicWorkMcpStatus,
  ]);

  // Live OmicWork updates pushed by HTTP MCP or stdio orion-mcp bridge
  useEffect(() => {
    if (!isTauriRuntime()) return;
    let disposed = false;
    let unlisten: (() => void) | null = null;
    void listenOmicWorkUpdated((ev) => {
      if (disposed) return;
      refreshOmicWorkProjects({
        silent: true,
        candidateSessionId: ev.sessionId ?? null,
      });
    }).then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [refreshOmicWorkProjects]);

  // Lightweight 3s fallback DB revision poll ONLY while in OmicWork mode and window is visible
  useEffect(() => {
    if (appMode !== "omicwork" || !isTauriRuntime()) return;
    let disposed = false;

    const checkRevision = (isInitial: boolean) => {
      if (disposed) return;
      if (!isInitial && document.visibilityState !== "visible") return;
      void omicworkGetDbRevision()
        .then((rev) => {
          if (disposed) return;
          if (omicworkDbRevRef.current === null) {
            omicworkDbRevRef.current = rev;
            return;
          }
          if (rev !== omicworkDbRevRef.current) {
            omicworkDbRevRef.current = rev;
            refreshOmicWorkProjects({ silent: true });
            window.dispatchEvent(
              new CustomEvent("orion:omicwork-revision-changed", { detail: { revision: rev } }),
            );
          }
        })
        .catch(() => {});
    };

    checkRevision(true);
    const timerId = window.setInterval(() => checkRevision(false), OMICWORK_POLL_INTERVAL_MS);
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        checkRevision(false);
      }
    };
    document.addEventListener("visibilitychange", onVisibilityChange);

    return () => {
      disposed = true;
      window.clearInterval(timerId);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [appMode, refreshOmicWorkProjects]);

  // Sync native macOS window appearance (titlebar, traffic light backdrop, menus) with resolved theme
  useEffect(() => {
    if (!isTauriRuntime()) return;
    void invoke("macos_set_window_theme", { theme: resolvedTheme }).catch(() => {
      // Safe no-op on non-macOS platforms or when command is unavailable
    });
  }, [resolvedTheme]);

  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | null = null;
    void listenOrionNavigate((targetTab) => {
      if (VALID_TABS.has(targetTab)) {
        persistAppMode("orionwork");
        handleNavigate(targetTab as NavTab, undefined);
      }
    }).then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [handleNavigate, persistAppMode]);

  // Native macOS Menu Bar & Status Bar event bridge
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
      listen("orion:quick-idea", () => {
        setQuickIdeaDraft(null);
        setQuickIdeaOpen(true);
      }),
    );
    register(
      listen("orion:toggle-theme", () => {
        toggleThemeRef.current();
      }),
    );
    register(
      listen("orion:open-research-lines", () => {
        setResearchLinesOpen(true);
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
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "i") {
        e.preventDefault();
        setQuickIdeaDraft(null);
        setQuickIdeaOpen(true);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  useEffect(() => {
    refreshPendingWrites();
  }, [activeTab, refreshPendingWrites]);

  const omicworkAttentionCount = useMemo(() => {
    let total = 0;
    for (const project of omicworkProjects) {
      for (const sess of project.sessions) {
        total += (sess.pendingDecisions ?? 0) + (sess.needsChangesDecisions ?? 0);
      }
    }
    return total;
  }, [omicworkProjects]);

  const omicworkSubtitle = useMemo(() => {
    if (!selectedOmicSessionId) return "OmicWork";
    for (const project of omicworkProjects) {
      const sess = project.sessions.find((s) => s.id === selectedOmicSessionId);
      if (sess) {
        const label = sess.title?.trim() || sess.goalTitle?.trim() || sess.id;
        return `${project.name} / ${label}`;
      }
    }
    return "OmicWork";
  }, [omicworkProjects, selectedOmicSessionId]);

  const isFullHeightView =
    activeTab === "zotero" || activeTab === "lab" || activeTab === "scholars";

  return (
    <Layout
      appMode={appMode}
      onChangeAppMode={handleChangeAppMode}
      omicworkAttentionCount={omicworkAttentionCount}
      omicworkSubtitle={omicworkSubtitle}
      omicworkSidebar={(expanded) => (
        <OmicWorkSidebar
          expanded={expanded}
          projects={omicworkProjects}
          loading={omicworkLoading}
          selectedSessionId={selectedOmicSessionId}
          mcpRunning={mcpRunning}
          mcpPort={mcpPort}
          onSelectSession={(sessionId) => handleSelectOmicSession(sessionId)}
          onRefresh={() => {
            refreshOmicWorkProjects();
            refreshOmicWorkMcpStatus();
          }}
          onOpenSettingsMcp={handleOpenSettingsMcp}
          onProjectsChanged={() => refreshOmicWorkProjects({ silent: true })}
          resultsOutline={appMode === "omicwork" ? omicworkResultsOutline : null}
          onJumpToMilestone={(milestoneId) => {
            omicworkOutlineJumpNonceRef.current = Math.max(
              Date.now(),
              omicworkOutlineJumpNonceRef.current + 1,
            );
            setOmicworkOutlineJump({
              targetType: "milestone",
              milestoneId,
              nonce: omicworkOutlineJumpNonceRef.current,
            });
          }}
          onJumpToFiles={() => {
            omicworkOutlineJumpNonceRef.current = Math.max(
              Date.now(),
              omicworkOutlineJumpNonceRef.current + 1,
            );
            setOmicworkOutlineJump({
              targetType: "files",
              nonce: omicworkOutlineJumpNonceRef.current,
            });
          }}
        />
      )}
      activeTab={activeTab}
      onSelectTab={(tab) => {
        if (appModeRef.current !== "orionwork") {
          persistAppMode("orionwork");
        }
        handleNavigate(tab, undefined);
      }}
      onOpenQuickIdea={() => {
        setQuickIdeaDraft(null);
        setQuickIdeaOpen(true);
      }}
      onOpenResearchLines={() => setResearchLinesOpen(true)}
      onOpenSettingsAi={handleOpenSettingsAi}
      researchLineCount={researchLineCount}
      pendingWritesCount={pendingWritesCount}
      zoteroTotalItems={zoteroTotalItems}
      userName={settings?.userName}
      aiStatus={aiStatus}
      activeModel={
        aiStatus?.activeModel ||
        (settings?.aiProviderMode === "custom_api"
          ? settings?.customApiModel
          : settings?.aiProviderMode === "antigravity_cli"
            ? settings?.agyModel
            : settings?.codexModel)
      }
      savedNavOrder={settings?.navOrder}
    >
      {appMode === "omicwork" ? (
        <PageTransition pageKey="omicwork" className="h-full w-full">
          <OmicWorkPage
            projects={omicworkProjects}
            selectedSessionId={selectedOmicSessionId}
            mcpRunning={mcpRunning}
            mcpPort={mcpPort}
            onSelectSession={handleSelectOmicSession}
            onProjectsChanged={() => refreshOmicWorkProjects({ silent: true })}
            onOpenSettingsMcp={handleOpenSettingsMcp}
            outlineJumpRequest={omicworkOutlineJump}
            onResultsOutlineChange={handleResultsOutlineChange}
          />
        </PageTransition>
      ) : (
        <PageTransition
          pageKey={activeTab}
          className={isFullHeightView ? "h-full w-full" : "w-full"}
        >
          {activeTab === "dashboard" && (
            <DashboardPage onNavigate={handleNavigate} navContext={navContext} />
          )}
          {activeTab === "scholars" && (
            <ScholarsPage onNavigate={handleNavigate} navContext={navContext} />
          )}
          {activeTab === "ideas" && (
            <IdeasPage onNavigate={handleNavigate} navContext={navContext} />
          )}
          {activeTab === "timeline" && (
            <TimelinePage onNavigate={handleNavigate} navContext={navContext} />
          )}
          {activeTab === "zotero" && (
            <ZoteroReaderPage onNavigate={handleNavigate} navContext={navContext} />
          )}
          {activeTab === "lab" && (
            <LabCenterPage onNavigate={handleNavigate} navContext={navContext} />
          )}
          {activeTab === "accounting" && (
            <AccountingPage onNavigate={handleNavigate} navContext={navContext} />
          )}
          {activeTab === "settings" && (
            <SettingsPage onNavigate={handleNavigate} navContext={navContext} />
          )}
        </PageTransition>
      )}

      <QuickIdeaModal
        open={quickIdeaOpen}
        initialDraft={quickIdeaDraft}
        onClose={() => {
          setQuickIdeaOpen(false);
          setQuickIdeaDraft(null);
        }}
      />

      <ResearchLinesDrawer
        open={researchLinesOpen}
        onClose={() => setResearchLinesOpen(false)}
      />

      <OnboardingWizard
        open={onboardingOpen}
        initialSettings={settings}
        onClose={() => {
          setOnboardingOpen(false);
          refreshResearchLineCount();
        }}
        onCompleted={(updated) => {
          setSettings(updated);
          setOnboardingOpen(false);
          refreshProfileAndAi(false);
          refreshResearchLineCount();
        }}
      />
    </Layout>
  );
}

export default function App() {
  return (
    <MotionConfig reducedMotion="user">
      <ThemeProvider>
        <ToastProvider>
          <GlobalClickRipple />
          <GlobalContextMenu />
          <OrionAppShell />
        </ToastProvider>
      </ThemeProvider>
    </MotionConfig>
  );
}
