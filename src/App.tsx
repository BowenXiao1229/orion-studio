import { useCallback, useEffect, useState } from "react";
import { AnimatePresence, MotionConfig } from "motion/react";
import type { AiProviderStatus, AppSettings, NavTab } from "./types/orion";
import {
  aiGetStatus,
  isTauriRuntime,
  listenOrionNavigate,
  settingsGetAll,
  zoteroGetStatus,
} from "./lib/tauri";
import { ThemeProvider } from "./components/ThemeContext";
import { ToastProvider } from "./components/ToastContext";
import { Layout } from "./components/Layout";
import { GlobalClickRipple, PageTransition } from "./components/Motion";
import { QuickIdeaModal } from "./components/QuickIdeaModal";
import { OnboardingWizard } from "./components/OnboardingWizard";
import type { PageNavContext } from "./components/SharedUi";
import DashboardPage from "./pages/DashboardPage";
import ScholarsPage from "./pages/ScholarsPage";
import IdeasPage from "./pages/IdeasPage";
import TimelinePage from "./pages/TimelinePage";
import ZoteroReaderPage from "./pages/ZoteroReaderPage";
import LabCenterPage from "./pages/LabCenterPage";
import SettingsPage from "./pages/SettingsPage";

const VALID_TABS: ReadonlySet<string> = new Set<NavTab>([
  "dashboard",
  "scholars",
  "ideas",
  "timeline",
  "zotero",
  "lab",
  "settings",
]);

function OrionAppShell() {
  const [activeTab, setActiveTab] = useState<NavTab>("dashboard");
  const [navContext, setNavContext] = useState<PageNavContext | undefined>(undefined);
  const [quickIdeaOpen, setQuickIdeaOpen] = useState(false);
  const [pendingWritesCount, setPendingWritesCount] = useState(0);

  // Global User Profile, Dual AI Status & First-Run Onboarding
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [aiStatus, setAiStatus] = useState<AiProviderStatus | null>(null);
  const [onboardingOpen, setOnboardingOpen] = useState(false);

  const handleNavigate = useCallback((tab: NavTab, ctx?: PageNavContext) => {
    setNavContext(ctx);
    setActiveTab(tab);
  }, []);

  const refreshPendingWrites = useCallback(() => {
    if (!isTauriRuntime()) return;
    zoteroGetStatus()
      .then((st) => setPendingWritesCount(st.pendingWritesCount))
      .catch(() => {
        // Ignore transient status lookup failures
      });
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
    refreshProfileAndAi(true);

    const onZoteroChanged = () => refreshPendingWrites();
    const onSettingsChanged = () => refreshProfileAndAi(false);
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

    window.addEventListener("orion:zotero-updated", onZoteroChanged);
    window.addEventListener("orion:settings-updated", onSettingsChanged);
    window.addEventListener("orion:ai-updated", onAiChanged);
    window.addEventListener("orion:open-onboarding", onOpenOnboarding);
    return () => {
      window.removeEventListener("orion:zotero-updated", onZoteroChanged);
      window.removeEventListener("orion:settings-updated", onSettingsChanged);
      window.removeEventListener("orion:ai-updated", onAiChanged);
      window.removeEventListener("orion:open-onboarding", onOpenOnboarding);
    };
  }, [refreshPendingWrites, refreshProfileAndAi]);

  // Listen for system tray navigation event ("orion:navigate", e.g., tray "设置" -> "settings")
  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | null = null;
    void listenOrionNavigate((targetTab) => {
      if (VALID_TABS.has(targetTab)) {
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
  }, [handleNavigate]);

  // Global Ctrl+I / Cmd+I shortcut to capture an Idea from any page
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "i") {
        e.preventDefault();
        setQuickIdeaOpen(true);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  // Refresh pending writes badge when navigating between tabs
  useEffect(() => {
    refreshPendingWrites();
  }, [activeTab, refreshPendingWrites]);

  return (
    <Layout
      activeTab={activeTab}
      onSelectTab={(tab) => handleNavigate(tab, undefined)}
      onOpenQuickIdea={() => setQuickIdeaOpen(true)}
      pendingWritesCount={pendingWritesCount}
      userName={settings?.userName}
      aiStatus={aiStatus}
      activeModel={
        aiStatus?.activeModel ||
        (settings?.aiProviderMode === "custom_api"
          ? settings?.customApiModel
          : settings?.codexModel)
      }
    >
      <AnimatePresence mode="wait" initial={false}>
        <PageTransition
          key={activeTab}
          fullHeight={activeTab === "zotero" || activeTab === "lab" || activeTab === "scholars"}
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
          {activeTab === "settings" && (
            <SettingsPage onNavigate={handleNavigate} navContext={navContext} />
          )}
        </PageTransition>
      </AnimatePresence>

      <QuickIdeaModal open={quickIdeaOpen} onClose={() => setQuickIdeaOpen(false)} />

      <OnboardingWizard
        open={onboardingOpen}
        initialSettings={settings}
        onClose={() => setOnboardingOpen(false)}
        onCompleted={(updated) => {
          setSettings(updated);
          setOnboardingOpen(false);
          refreshProfileAndAi(false);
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
          <OrionAppShell />
        </ToastProvider>
      </ThemeProvider>
    </MotionConfig>
  );
}
