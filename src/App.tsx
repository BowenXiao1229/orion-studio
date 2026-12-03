import { useCallback, useEffect, useState } from "react";
import type { AiProviderStatus, AppSettings, NavTab } from "./types/orion";
import {
  aiGetStatus,
  isTauriRuntime,
  listenOrionNavigate,
  settingsGetAll,
  topicList,
  zoteroGetStatus,
} from "./lib/tauri";
import { runStartupGoogleDriveAutoSync } from "./lib/gdrive";
import { ThemeProvider } from "./components/ThemeContext";
import { ToastProvider } from "./components/ToastContext";
import { Layout } from "./components/Layout";
import { GlobalClickRipple, MotionConfig, PageTransition } from "./components/Motion";
import { QuickIdeaModal, type QuickIdeaDraft } from "./components/QuickIdeaModal";
import { ResearchLinesDrawer } from "./components/ResearchLinesDrawer";
import { OnboardingWizard } from "./components/OnboardingWizard";
import type { PageNavContext } from "./components/SharedUi";
import DashboardPage from "./pages/DashboardPage";
import ScholarsPage from "./pages/ScholarsPage";
import IdeasPage from "./pages/IdeasPage";
import TimelinePage from "./pages/TimelinePage";
import ZoteroReaderPage from "./pages/ZoteroReaderPage";
import LabCenterPage from "./pages/LabCenterPage";
import AccountingPage from "./pages/AccountingPage";
import SettingsPage from "./pages/SettingsPage";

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
  const [activeTab, setActiveTab] = useState<NavTab>("dashboard");
  const [navContext, setNavContext] = useState<PageNavContext | undefined>(undefined);
  const [quickIdeaOpen, setQuickIdeaOpen] = useState(false);
  const [quickIdeaDraft, setQuickIdeaDraft] = useState<QuickIdeaDraft | null>(null);
  const [researchLinesOpen, setResearchLinesOpen] = useState(false);
  const [researchLineCount, setResearchLineCount] = useState(0);
  const [pendingWritesCount, setPendingWritesCount] = useState(0);
  const [zoteroTotalItems, setZoteroTotalItems] = useState<number | undefined>(undefined);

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
    void runStartupGoogleDriveAutoSync();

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
    const onOpenResearchLines = () => setResearchLinesOpen(true);
    const onResearchLinesUpdated = () => refreshResearchLineCount();
    const onOpenQuickIdea = (e: Event) => {
      const customEv = e as CustomEvent<QuickIdeaDraft | undefined>;
      setQuickIdeaDraft(customEv.detail ?? null);
      setQuickIdeaOpen(true);
    };

    window.addEventListener("orion:zotero-updated", onZoteroChanged);
    window.addEventListener("orion:settings-updated", onSettingsChanged);
    window.addEventListener("orion:settings-changed", onSettingsChanged);
    window.addEventListener("orion:ai-updated", onAiChanged);
    window.addEventListener("orion:open-onboarding", onOpenOnboarding);
    window.addEventListener("orion:open-research-lines", onOpenResearchLines);
    window.addEventListener("orion:research-lines-updated", onResearchLinesUpdated);
    window.addEventListener("orion:open-quick-idea", onOpenQuickIdea);
    return () => {
      window.removeEventListener("orion:zotero-updated", onZoteroChanged);
      window.removeEventListener("orion:settings-updated", onSettingsChanged);
      window.removeEventListener("orion:settings-changed", onSettingsChanged);
      window.removeEventListener("orion:ai-updated", onAiChanged);
      window.removeEventListener("orion:open-onboarding", onOpenOnboarding);
      window.removeEventListener("orion:open-research-lines", onOpenResearchLines);
      window.removeEventListener("orion:research-lines-updated", onResearchLinesUpdated);
      window.removeEventListener("orion:open-quick-idea", onOpenQuickIdea);
    };
  }, [refreshPendingWrites, refreshResearchLineCount, refreshProfileAndAi]);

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

  const isFullHeightView =
    activeTab === "zotero" || activeTab === "lab" || activeTab === "scholars";

  return (
    <Layout
      activeTab={activeTab}
      onSelectTab={(tab) => handleNavigate(tab, undefined)}
      onOpenQuickIdea={() => {
        setQuickIdeaDraft(null);
        setQuickIdeaOpen(true);
      }}
      onOpenResearchLines={() => setResearchLinesOpen(true)}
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
          <OrionAppShell />
        </ToastProvider>
      </ThemeProvider>
    </MotionConfig>
  );
}
