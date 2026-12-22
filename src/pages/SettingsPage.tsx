import React, { useCallback, useEffect, useRef, useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import {
  AlertCircle,
  AppWindow,
  BookOpen,
  CheckCircle2,
  Contrast,
  FolderOpen,
  FolderSync,
  GitBranch,
  Globe,
  KeyRound,
  Languages,
  LayoutGrid,
  Loader2,
  Monitor,
  Moon,
  Plug,
  Plus,
  Power,
  RefreshCw,
  RotateCcw,
  Save,
  SlidersHorizontal,
  Sparkles,
  Sun,
  Tag,
  Terminal,
  Trash2,
  UploadCloud,
  User,
  Wand2,
  X,
} from "lucide-react";
import type {
  AgyStatus,
  AiProviderMode,
  AiProviderStatus,
  AppSettings,
  CodexStatus,
  LanguagePref,
  ReasoningEffort,
  ResearchTopic,
  ZoteroFlushResult,
  ZoteroPendingWrite,
  ZoteroStatus,
} from "../types/orion";
import {
  agyGetStatus,
  agyLaunchLogin,
  aiGetStatus,
  appQuit,
  isTauriRuntime,
  pickDirectory,
  pickFile,
  settingsGetAll,
  settingsUpdate,
  topicList,
  zoteroDeletePendingWrite,
  zoteroFlushPendingWrites,
  zoteroGetStatus,
  zoteroListPendingWrites,
} from "../lib/tauri";
import {
  Badge,
  type PageNavContext,
  type PageProps,
  type SettingsCategoryId,
  cn,
  getErrorMessage,
} from "../components/SharedUi";
import { AiModelSelector } from "../components/AiModelSelector";
import { CodexLoginPanel } from "../components/CodexLoginPanel";
import { CustomApiConfigPanel } from "../components/CustomApiConfigPanel";
import { DataMaintenancePanel } from "../components/settings/DataMaintenancePanel";
import { FolderSyncPanel } from "../components/settings/FolderSyncPanel";
import { McpServerPanel } from "../components/settings/McpServerPanel";
import { omicworkMcpGetStatus } from "../lib/omicworkApi";
import {
  SETTINGS_INPUT_CLASS,
  SETTINGS_INPUT_MONO_CLASS,
  SettingsButton,
  SettingsCard,
  SettingsField,
  SettingsNotice,
  SettingsRow,
  SettingsStatTile,
  SettingsToggle,
} from "../components/settings/SettingsPrimitives";
import {
  ActivePill,
  AnimatedNumber,
  MotionCollapse,
  ORION_EASE_OUT_EXPO,
  ORION_SPRING_PILL,
} from "../components/Motion";
import {
  useTheme,
  type ContrastPreference,
  type ThemePreference,
} from "../components/ThemeContext";
import { useToast } from "../components/ToastContext";
import { resolveLocale, useI18n } from "../components/I18nContext";

const EFFORT_OPTIONS: Array<{
  value: ReasoningEffort;
  descZh: string;
  descEn: string;
}> = [
  { value: "low", descZh: "快速响应", descEn: "Fast response" },
  { value: "medium", descZh: "默认均衡", descEn: "Balanced (Recommended)" },
  { value: "high", descZh: "深度推理", descEn: "Deep reasoning" },
  { value: "xhigh", descZh: "复杂分析", descEn: "Complex analysis" },
];

const WRITE_MODE_LABEL: Record<ZoteroStatus["writeMode"], readonly [string, string]> = {
  direct_sqlite: ["直写本地 SQLite", "Direct local SQLite"],
  web_api: ["Web API v3 实时同步", "Web API v3 live sync"],
  queued: ["离线回写队列", "Write-back queue"],
};

const BLOCKED_REASON_LABEL: Record<string, readonly [string, string]> = {
  zotero_running: [
    "Zotero 正在运行，请先退出后再同步。",
    "Zotero is running. Quit Zotero before syncing.",
  ],
  sqlite_locked: [
    "Zotero 数据库被锁定，请关闭 Zotero 后重试。",
    "Zotero database is locked. Close Zotero and retry.",
  ],
  db_missing: [
    "未找到 zotero.sqlite，请检查目录设置。",
    "zotero.sqlite not found. Check your folder setting.",
  ],
};

interface CategoryNavItem {
  id: SettingsCategoryId;
  labelZh: string;
  labelEn: string;
  icon: React.ComponentType<{ className?: string }>;
}

const PRIMARY_CATEGORIES: CategoryNavItem[] = [
  { id: "general", labelZh: "通用与外观", labelEn: "General", icon: SlidersHorizontal },
  { id: "ai", labelZh: "AI 引擎", labelEn: "AI Engine", icon: Sparkles },
  { id: "academic", labelZh: "学术检索", labelEn: "Academic", icon: Tag },
  { id: "zotero", labelZh: "Zotero 集成", labelEn: "Zotero", icon: BookOpen },
  { id: "sync", labelZh: "跨设备同步", labelEn: "Sync", icon: FolderSync },
  { id: "mcp", labelZh: "MCP / OmicWork", labelEn: "MCP / OmicWork", icon: Plug },
  { id: "system", labelZh: "系统与数据", labelEn: "System & Data", icon: AppWindow },
];

function formatBlockedFlushReason(
  res: ZoteroFlushResult,
  tr: (zh: string, en: string) => string,
): string {
  const firstErr = res.errors?.[0]?.trim();
  if (firstErr) return firstErr;
  if (res.blockedReason && BLOCKED_REASON_LABEL[res.blockedReason]) {
    const pair = BLOCKED_REASON_LABEL[res.blockedReason];
    return tr(pair[0], pair[1]);
  }
  return (
    res.blockedReason ||
    tr(
      "Zotero 正在运行，请先关闭后再同步。",
      "Zotero is running. Close Zotero before syncing.",
    )
  );
}

function normalizeAiProviderMode(raw?: string | null): AiProviderMode {
  const v = (raw ?? "").trim().toLowerCase();
  if (v === "custom_api") return "custom_api";
  if (v === "antigravity_cli" || v === "agy" || v === "gemini_cli") {
    return "antigravity_cli";
  }
  return "codex_cli";
}

type SettingsSectionId = Exclude<SettingsCategoryId, "all">;

const handledSettingsNavContexts = new WeakSet<PageNavContext>();

export default function SettingsPage({ navContext }: PageProps) {
  const { theme, setTheme, contrast, setContrast } = useTheme();
  const { tr, languagePref, systemLocale, setLanguagePref, fmtDateTime } = useI18n();
  const toast = useToast();

  const [activeCategory, setActiveCategory] = useState<SettingsCategoryId>(
    navContext?.settingsCategory ?? "general",
  );
  const [focusRequestNonce, setFocusRequestNonce] = useState(0);
  const [highlightedSection, setHighlightedSection] = useState<SettingsSectionId | null>(null);
  const sectionRefs = useRef<Partial<Record<SettingsSectionId, HTMLDivElement | null>>>({});
  const pendingFocusTargetRef = useRef<SettingsSectionId | null>(null);

  useEffect(() => {
    if (!navContext?.settingsCategory) return;
    const target = navContext.settingsCategory;
    setActiveCategory(target);

    if (!handledSettingsNavContexts.has(navContext)) {
      handledSettingsNavContexts.add(navContext);
      if (target !== "all") {
        pendingFocusTargetRef.current = target;
        setFocusRequestNonce((n) => n + 1);
      }
    }
  }, [navContext]);

  useEffect(() => {
    const target = pendingFocusTargetRef.current;
    if (!target) return;
    if (activeCategory !== "all" && activeCategory !== target) return;

    let cancelled = false;
    let pollRafId: number | null = null;
    let flashRafId: number | null = null;
    let flashClearTimer: number | null = null;
    const startedAt = typeof performance !== "undefined" ? performance.now() : Date.now();

    const prefersReduced =
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;

    const tryFocusTarget = () => {
      if (cancelled) return;
      const el = sectionRefs.current[target];
      if (el && el.isConnected) {
        pendingFocusTargetRef.current = null;
        el.scrollIntoView({
          behavior: prefersReduced ? "auto" : "smooth",
          block: "start",
        });
        el.focus({ preventScroll: true });

        if (!prefersReduced) {
          setHighlightedSection(null);
          flashRafId = window.requestAnimationFrame(() => {
            if (!cancelled) {
              setHighlightedSection(target);
            }
          });
          flashClearTimer = window.setTimeout(() => {
            if (!cancelled) {
              setHighlightedSection((prev) => (prev === target ? null : prev));
            }
          }, 1600);
        }
        return;
      }

      const elapsed = (typeof performance !== "undefined" ? performance.now() : Date.now()) - startedAt;
      if (elapsed < 600) {
        pollRafId = window.requestAnimationFrame(tryFocusTarget);
      } else {
        pendingFocusTargetRef.current = null;
      }
    };

    pollRafId = window.requestAnimationFrame(tryFocusTarget);

    return () => {
      cancelled = true;
      if (pollRafId !== null) window.cancelAnimationFrame(pollRafId);
      if (flashRafId !== null) window.cancelAnimationFrame(flashRafId);
      if (flashClearTimer !== null) window.clearTimeout(flashClearTimer);
      setHighlightedSection((prev) => (prev === target ? null : prev));
    };
  }, [focusRequestNonce, activeCategory]);

  const [loading, setLoading] = useState(true);
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [zoteroStatus, setZoteroStatus] = useState<ZoteroStatus | null>(null);
  const [aiStatus, setAiStatus] = useState<AiProviderStatus | null>(null);
  const [codexStatus, setCodexStatus] = useState<CodexStatus | null>(null);
  const [agyStatus, setAgyStatus] = useState<AgyStatus | null>(null);
  const [pendingWrites, setPendingWrites] = useState<ZoteroPendingWrite[]>([]);
  const [researchTopics, setResearchTopics] = useState<ResearchTopic[]>([]);
  const [mcpRunning, setMcpRunning] = useState<boolean | null>(null);

  // Personal Profile & Desktop Tray drafts
  const [userName, setUserName] = useState("");
  const [userAffiliation, setUserAffiliation] = useState("");
  const [savingProfile, setSavingProfile] = useState(false);

  const [closeToTray, setCloseToTray] = useState(true);
  const [savingTray, setSavingTray] = useState(false);

  const [autoStart, setAutoStart] = useState(false);
  const [savingAutoStart, setSavingAutoStart] = useState(false);

  // Multi AI Provider drafts (Codex CLI / Antigravity CLI Gemini / Custom API)
  const [aiProviderMode, setAiProviderMode] = useState<AiProviderMode>("codex_cli");

  // Codex CLI (GPT) drafts
  const [codexPath, setCodexPath] = useState("");
  const [codexModel, setCodexModel] = useState("");
  const [codexEffort, setCodexEffort] = useState<ReasoningEffort>("medium");
  const [codexUseMcp, setCodexUseMcp] = useState(false);

  // Antigravity CLI (Google Login · Gemini) drafts
  const [agyPath, setAgyPath] = useState("");
  const [agyModel, setAgyModel] = useState("");
  const [checkingAgy, setCheckingAgy] = useState(false);
  const [launchingAgyLogin, setLaunchingAgyLogin] = useState(false);

  // Custom OpenAI-Compatible API drafts
  const [customApiBaseUrl, setCustomApiBaseUrl] = useState("");
  const [customApiKeyInput, setCustomApiKeyInput] = useState("");
  const [customApiModel, setCustomApiModel] = useState("");
  const [customApiSavedModels, setCustomApiSavedModels] = useState<string[]>([]);

  const [savingAi, setSavingAi] = useState(false);
  const [checkingAi, setCheckingAi] = useState(false);

  // Zotero drafts
  const [zoteroDir, setZoteroDir] = useState("");
  const [zoteroWebApiEnabled, setZoteroWebApiEnabled] = useState(false);
  const [zoteroUserId, setZoteroUserId] = useState("");
  const [zoteroApiKeyInput, setZoteroApiKeyInput] = useState("");
  const [savingZotero, setSavingZotero] = useState(false);

  // Research topics & academic search drafts
  const [keywords, setKeywords] = useState<string[]>([]);
  const [keywordDraft, setKeywordDraft] = useState("");
  const [openalexEmail, setOpenalexEmail] = useState("");
  const [ncbiApiKeyInput, setNcbiApiKeyInput] = useState("");
  const [semanticScholarApiKeyInput, setSemanticScholarApiKeyInput] = useState("");
  const [savingTopics, setSavingTopics] = useState(false);

  // Sync & diagnostic loading states
  const [checkingZotero, setCheckingZotero] = useState(false);
  const [flushing, setFlushing] = useState(false);
  const [lastFlushResult, setLastFlushResult] = useState<ZoteroFlushResult | null>(null);

  const hydrateFromSettings = (s: AppSettings) => {
    setSettings(s);
    setUserName(s.userName ?? "");
    setUserAffiliation(s.userAffiliation ?? "");
    setCloseToTray(s.closeToTray ?? true);
    setAutoStart(s.autoStart ?? false);
    setZoteroDir(s.zoteroDir);
    setZoteroWebApiEnabled(s.zoteroWebApiEnabled);
    setZoteroUserId(s.zoteroUserId);
    setAiProviderMode(normalizeAiProviderMode(s.aiProviderMode));
    setCodexPath(s.codexPath);
    setCodexModel(s.codexModel || "");
    setCodexEffort(s.codexEffort);
    setCodexUseMcp(s.codexUseMcp);
    setAgyPath(s.agyPath ?? "");
    setAgyModel(s.agyModel || "");
    setCustomApiBaseUrl(s.customApiBaseUrl ?? "");
    setCustomApiModel(s.customApiModel ?? "");
    setCustomApiSavedModels(s.customApiSavedModels ?? []);
    setKeywords(s.researchTopicsKeywords);
    setOpenalexEmail(s.openalexEmail);
  };

  const refreshResearchTopics = useCallback(async () => {
    if (!isTauriRuntime()) return;
    try {
      const list = await topicList();
      setResearchTopics(list);
    } catch {
      // Non-fatal; keep current list
    }
  }, []);

  const loadAll = useCallback(async (notifyMcp = false) => {
    if (!isTauriRuntime()) {
      setLoading(false);
      return;
    }
    setLoading(true);
    const [sRes, zRes, aiRes, pRes, tRes, mcpRes] = await Promise.allSettled([
      settingsGetAll(),
      zoteroGetStatus(),
      aiGetStatus(),
      zoteroListPendingWrites(),
      topicList(),
      omicworkMcpGetStatus(),
    ]);
    if (sRes.status === "fulfilled") hydrateFromSettings(sRes.value);
    if (zRes.status === "fulfilled") setZoteroStatus(zRes.value);
    if (aiRes.status === "fulfilled") {
      setAiStatus(aiRes.value);
      setCodexStatus(aiRes.value.codex);
      setAgyStatus(aiRes.value.agy ?? null);
    }
    if (pRes.status === "fulfilled") {
      setPendingWrites(pRes.value.filter((w) => w.status === "pending" || w.status === "failed"));
    }
    if (tRes.status === "fulfilled") setResearchTopics(tRes.value);
    if (mcpRes.status === "fulfilled") {
      setMcpRunning(mcpRes.value.httpRunning);
      if (notifyMcp) {
        window.dispatchEvent(new CustomEvent("orion:omicwork-mcp-updated"));
      }
    }
    setLoading(false);
  }, []);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  useEffect(() => {
    const onLinesUpdated = () => {
      void refreshResearchTopics();
    };
    const onMcpUpdated = () => {
      if (!isTauriRuntime()) return;
      void omicworkMcpGetStatus()
        .then((st) => setMcpRunning(st.httpRunning))
        .catch(() => {});
    };
    window.addEventListener("orion:research-lines-updated", onLinesUpdated);
    window.addEventListener("orion:omicwork-mcp-updated", onMcpUpdated);
    return () => {
      window.removeEventListener("orion:research-lines-updated", onLinesUpdated);
      window.removeEventListener("orion:omicwork-mcp-updated", onMcpUpdated);
    };
  }, [refreshResearchTopics]);

  const handleSelectLanguage = async (next: LanguagePref) => {
    if (next === languagePref) return;
    await setLanguagePref(next);
    const nextLocale = resolveLocale(next, systemLocale);
    if (next === "auto") {
      toast.success(
        nextLocale === "en"
          ? "Language set to System (English)"
          : "界面语言已切换为跟随系统（简体中文）",
      );
    } else if (nextLocale === "en") {
      toast.success("Language switched to English");
    } else {
      toast.success("界面语言已切换为简体中文");
    }
  };

  const handleSaveProfile = async () => {
    setSavingProfile(true);
    try {
      const next = await settingsUpdate({
        user_name: userName.trim(),
        user_affiliation: userAffiliation.trim(),
      });
      hydrateFromSettings(next);
      window.dispatchEvent(new Event("orion:settings-updated"));
      toast.success(tr("已更新个人档案", "Profile updated"));
    } catch (err) {
      toast.error(getErrorMessage(err), tr("保存失败", "Save failed"));
    } finally {
      setSavingProfile(false);
    }
  };

  const handleToggleCloseToTray = async (checked: boolean) => {
    const prev = closeToTray;
    setCloseToTray(checked);
    if (!isTauriRuntime()) return;
    setSavingTray(true);
    try {
      const next = await settingsUpdate({ close_to_tray: String(checked) });
      hydrateFromSettings(next);
      toast.success(
        checked
          ? tr("关闭窗口将最小化至托盘", "Closing now minimizes to tray")
          : tr("关闭窗口将直接退出", "Closing now quits the app"),
      );
    } catch (err) {
      setCloseToTray(prev);
      toast.error(getErrorMessage(err), tr("保存托盘设置失败", "Failed to save tray setting"));
    } finally {
      setSavingTray(false);
    }
  };

  const handleToggleAutoStart = async (checked: boolean) => {
    const prev = autoStart;
    setAutoStart(checked);
    if (!isTauriRuntime()) return;
    setSavingAutoStart(true);
    try {
      const next = await settingsUpdate({ auto_start: String(checked) });
      hydrateFromSettings(next);
      window.dispatchEvent(new Event("orion:settings-updated"));
      toast.success(
        next.autoStart
          ? tr("已开启开机自启", "Launch at startup enabled")
          : tr("已关闭开机自启", "Launch at startup disabled"),
      );
    } catch (err) {
      setAutoStart(prev);
      toast.error(
        getErrorMessage(err),
        tr("保存开机自启失败", "Failed to save startup setting"),
      );
    } finally {
      setSavingAutoStart(false);
    }
  };

  const handleQuitApp = async () => {
    try {
      await appQuit();
    } catch (err) {
      toast.error(getErrorMessage(err), tr("退出应用失败", "Failed to quit app"));
    }
  };

  const refreshZoteroDiagnostics = async () => {
    if (!isTauriRuntime()) return;
    setCheckingZotero(true);
    try {
      const [st, pending] = await Promise.all([zoteroGetStatus(), zoteroListPendingWrites()]);
      setZoteroStatus(st);
      setPendingWrites(pending.filter((w) => w.status === "pending" || w.status === "failed"));
      window.dispatchEvent(new Event("orion:zotero-updated"));
    } catch (err) {
      toast.error(getErrorMessage(err), tr("Zotero 检测失败", "Zotero check failed"));
    } finally {
      setCheckingZotero(false);
    }
  };

  const refreshAiDiagnostics = async () => {
    if (!isTauriRuntime()) return;
    setCheckingAi(true);
    try {
      const st = await aiGetStatus();
      setAiStatus(st);
      setCodexStatus(st.codex);
      setAgyStatus(st.agy ?? null);
      toast.info(
        st.summary ||
          (st.ready
            ? tr("AI 引擎已就绪", "AI engine is ready")
            : tr("AI 引擎待配置", "AI engine requires setup")),
      );
    } catch (err) {
      toast.error(getErrorMessage(err), tr("AI 状态检测失败", "AI check failed"));
    } finally {
      setCheckingAi(false);
    }
  };

  const refreshAgyDiagnostics = async (forceRefresh = true) => {
    if (!isTauriRuntime()) return;
    setCheckingAgy(true);
    try {
      const st = await agyGetStatus(forceRefresh);
      setAgyStatus(st);
      setAiStatus((prev) =>
        prev
          ? {
              ...prev,
              agy: st,
              ready:
                prev.activeProvider === "antigravity_cli"
                  ? st.binaryExists && st.authenticated
                  : prev.ready,
              summary: prev.activeProvider === "antigravity_cli" ? st.authSummary : prev.summary,
            }
          : prev,
      );
      window.dispatchEvent(new Event("orion:ai-updated"));
      if (st.authenticated) {
        toast.success(
          tr("Antigravity CLI 已就绪（{count} 个模型）", "Antigravity CLI ready ({count} models)", {
            count: st.modelsCount,
          }),
        );
      } else {
        toast.warning(st.authSummary || tr("尚未完成 Google 登录", "Not signed in to Google"));
      }
    } catch (err) {
      toast.error(getErrorMessage(err), tr("Antigravity CLI 检测失败", "Antigravity CLI check failed"));
    } finally {
      setCheckingAgy(false);
    }
  };

  const handleLaunchAgyLogin = async () => {
    if (!isTauriRuntime()) {
      toast.warning(tr("请在桌面端登录 Google", "Desktop app required to sign in"));
      return;
    }
    setLaunchingAgyLogin(true);
    try {
      const msg = await agyLaunchLogin(agyPath.trim() || undefined);
      toast.info(
        msg ||
          tr(
            "已在终端打开 Google 登录，完成后点击刷新。",
            "Launched Google sign-in in terminal. Click Refresh when done.",
          ),
      );
    } catch (err) {
      toast.error(getErrorMessage(err), tr("启动登录失败", "Failed to launch Google sign-in"));
    } finally {
      setLaunchingAgyLogin(false);
    }
  };

  const handlePickZoteroDir = async () => {
    const dir = await pickDirectory(zoteroDir || undefined);
    if (dir) setZoteroDir(dir);
  };

  const isMacPlatform =
    typeof navigator !== "undefined" && /mac/i.test(navigator.platform || navigator.userAgent);

  const handlePickCodexBinary = async () => {
    const file = await pickFile({
      defaultPath: codexPath || undefined,
      filters: isMacPlatform ? undefined : [{ name: "Codex Executable", extensions: ["exe", "cmd"] }],
    });
    if (file) setCodexPath(file);
  };

  const handlePickAgyBinary = async () => {
    const file = await pickFile({
      defaultPath: agyPath || undefined,
      filters: isMacPlatform
        ? undefined
        : [{ name: "Antigravity CLI Executable", extensions: ["exe", "cmd", "bat"] }],
    });
    if (file) setAgyPath(file);
  };

  const handleSaveAiProvider = async () => {
    setSavingAi(true);
    try {
      const updates: Record<string, string> = {
        ai_provider_mode: aiProviderMode,
        codex_path: codexPath.trim(),
        codex_effort: codexEffort,
        codex_use_mcp: String(codexUseMcp),
        agy_path: agyPath.trim(),
        custom_api_base_url: customApiBaseUrl.trim(),
        custom_api_model: customApiModel.trim(),
        custom_api_saved_models_json: JSON.stringify(customApiSavedModels),
      };
      const resolvedCodexModel =
        codexModel.trim() || settings?.codexModel || codexStatus?.configuredModel || "";
      if (resolvedCodexModel) {
        updates.codex_model = resolvedCodexModel;
      }
      const resolvedAgyModel =
        agyModel.trim() || settings?.agyModel || agyStatus?.configuredModel || "";
      if (resolvedAgyModel) {
        updates.agy_model = resolvedAgyModel;
      }
      if (customApiKeyInput.trim()) {
        updates.custom_api_key = customApiKeyInput.trim();
      }
      const next = await settingsUpdate(updates);
      hydrateFromSettings(next);
      setCustomApiKeyInput("");
      window.dispatchEvent(new Event("orion:ai-updated"));
      window.dispatchEvent(new Event("orion:settings-updated"));
      toast.success(
        aiProviderMode === "custom_api"
          ? tr("已保存自定义 API 配置", "Custom API settings saved")
          : aiProviderMode === "antigravity_cli"
            ? tr("已保存 Gemini (Antigravity) 配置", "Gemini (Antigravity) settings saved")
            : tr("已保存 GPT / Codex 配置", "GPT / Codex settings saved"),
      );
      await refreshAiDiagnostics();
    } catch (err) {
      toast.error(getErrorMessage(err), tr("保存 AI 配置失败", "Failed to save AI settings"));
    } finally {
      setSavingAi(false);
    }
  };

  const handleClearCustomApiKey = async () => {
    setSavingAi(true);
    try {
      const next = await settingsUpdate({ custom_api_key: "__CLEAR__" });
      setSettings(next);
      setCustomApiKeyInput("");
      window.dispatchEvent(new Event("orion:ai-updated"));
      toast.success(tr("已清除自定义 API Key", "Custom API key cleared"));
      await refreshAiDiagnostics();
    } catch (err) {
      toast.error(getErrorMessage(err), tr("清除密钥失败", "Failed to clear key"));
    } finally {
      setSavingAi(false);
    }
  };

  const handleSaveManualCustomModel = async (modelId: string, nextSavedModels: string[]) => {
    if (!isTauriRuntime()) {
      toast.success(tr("已将 {model} 加入常用模型", "Added {model} to saved models", { model: modelId }));
      return;
    }
    try {
      const next = await settingsUpdate({
        custom_api_model: modelId,
        custom_api_saved_models_json: JSON.stringify(nextSavedModels),
      });
      setSettings(next);
      setCustomApiModel(next.customApiModel || modelId);
      setCustomApiSavedModels(next.customApiSavedModels ?? nextSavedModels);
      window.dispatchEvent(new Event("orion:ai-updated"));
      toast.success(
        tr("已保存并选用 {model}", "Saved and selected {model}", { model: modelId }),
      );
    } catch (err) {
      toast.error(getErrorMessage(err), tr("保存常用模型失败", "Failed to save model"));
    }
  };

  const handleSaveZotero = async () => {
    setSavingZotero(true);
    try {
      const updates: Record<string, string> = {
        zotero_dir: zoteroDir.trim(),
        zotero_web_api_enabled: String(zoteroWebApiEnabled),
        zotero_user_id: zoteroUserId.trim(),
      };
      if (zoteroApiKeyInput.trim()) {
        updates.zotero_api_key = zoteroApiKeyInput.trim();
      }
      const next = await settingsUpdate(updates);
      hydrateFromSettings(next);
      setZoteroApiKeyInput("");
      toast.success(tr("已保存 Zotero 配置", "Zotero settings saved"));
      await refreshZoteroDiagnostics();
    } catch (err) {
      toast.error(getErrorMessage(err), tr("保存 Zotero 配置失败", "Failed to save Zotero settings"));
    } finally {
      setSavingZotero(false);
    }
  };

  const handleClearApiKey = async () => {
    setSavingZotero(true);
    try {
      const next = await settingsUpdate({ zotero_api_key: "__CLEAR__" });
      hydrateFromSettings(next);
      setZoteroApiKeyInput("");
      toast.success(tr("已清除 Zotero API Key", "Zotero API key cleared"));
    } catch (err) {
      toast.error(getErrorMessage(err), tr("清除密钥失败", "Failed to clear key"));
    } finally {
      setSavingZotero(false);
    }
  };

  const handleFlushPending = async () => {
    setFlushing(true);
    setLastFlushResult(null);
    try {
      const res = await zoteroFlushPendingWrites();
      setLastFlushResult(res);
      if (res.writeModeUsed === "blocked") {
        toast.warning(formatBlockedFlushReason(res, tr));
      } else if (res.failed > 0) {
        toast.warning(
          tr("已同步 {flushed} 条，失败 {failed} 条", "Synced {flushed}, failed {failed}", {
            flushed: res.flushed,
            failed: res.failed,
          }),
        );
      } else {
        toast.success(
          tr("已回写 {flushed} 条到 Zotero", "Synced {flushed} items to Zotero", {
            flushed: res.flushed,
          }),
        );
      }
      await refreshZoteroDiagnostics();
    } catch (err) {
      toast.error(getErrorMessage(err), tr("同步回写失败", "Zotero sync failed"));
    } finally {
      setFlushing(false);
    }
  };

  const handleCancelPendingItem = async (id: string) => {
    try {
      await zoteroDeletePendingWrite(id);
      setPendingWrites((prev) => prev.filter((item) => item.id !== id));
      toast.success(tr("已移除待回写项", "Removed queued write"));
      window.dispatchEvent(new Event("orion:zotero-updated"));
    } catch (err) {
      toast.error(getErrorMessage(err), tr("移除失败", "Removal failed"));
    }
  };

  const addKeyword = () => {
    const pieces = keywordDraft
      .split(/[,，\n]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (pieces.length === 0) return;
    setKeywords((prev) => Array.from(new Set([...prev, ...pieces])));
    setKeywordDraft("");
  };

  const handleSaveTopics = async () => {
    setSavingTopics(true);
    try {
      const extra = keywordDraft
        .split(/[,，\n]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      const merged = Array.from(new Set([...keywords, ...extra]));
      const updates: Record<string, string> = {
        research_topics_keywords: JSON.stringify(merged),
        openalex_email: openalexEmail.trim(),
      };
      if (ncbiApiKeyInput.trim()) {
        updates.ncbi_api_key = ncbiApiKeyInput.trim();
      }
      if (semanticScholarApiKeyInput.trim()) {
        updates.semantic_scholar_api_key = semanticScholarApiKeyInput.trim();
      }
      const next = await settingsUpdate(updates);
      hydrateFromSettings(next);
      setKeywordDraft("");
      setNcbiApiKeyInput("");
      setSemanticScholarApiKeyInput("");
      toast.success(tr("已保存学术检索配置", "Academic settings saved"));
    } catch (err) {
      toast.error(getErrorMessage(err), tr("保存失败", "Save failed"));
    } finally {
      setSavingTopics(false);
    }
  };

  const handleClearNcbiKey = async () => {
    setSavingTopics(true);
    try {
      const next = await settingsUpdate({ ncbi_api_key: "__CLEAR__" });
      hydrateFromSettings(next);
      setNcbiApiKeyInput("");
      toast.success(tr("已清除 NCBI API Key", "NCBI API key cleared"));
    } catch (err) {
      toast.error(getErrorMessage(err), tr("清除失败", "Failed to clear key"));
    } finally {
      setSavingTopics(false);
    }
  };

  const handleClearSemanticScholarKey = async () => {
    setSavingTopics(true);
    try {
      const next = await settingsUpdate({ semantic_scholar_api_key: "__CLEAR__" });
      hydrateFromSettings(next);
      setSemanticScholarApiKeyInput("");
      toast.success(tr("已清除 Semantic Scholar Key", "Semantic Scholar key cleared"));
    } catch (err) {
      toast.error(getErrorMessage(err), tr("清除失败", "Failed to clear key"));
    } finally {
      setSavingTopics(false);
    }
  };

  const systemLangName = systemLocale === "en" ? "English" : "简体中文";
  const languageOptions: Array<{ value: LanguagePref; label: string; hint?: string }> = [
    {
      value: "auto",
      label: tr("跟随系统", "System"),
      hint: tr("当前：{lang}", "Active: {lang}", { lang: systemLangName }),
    },
    { value: "zh-CN", label: "简体中文" },
    { value: "en", label: "English" },
  ];

  const showSection = (id: SettingsSectionId) =>
    activeCategory === "all" || activeCategory === id;

  const renderSectionAnchor = (id: SettingsSectionId, content: React.ReactNode) => (
    <div
      ref={(node) => {
        sectionRefs.current[id] = node;
      }}
      id={`settings-section-${id}`}
      data-settings-section={id}
      tabIndex={-1}
      className={cn(
        "scroll-mt-6 rounded-xl focus:outline-none",
        highlightedSection === id && "orion-highlight-flash",
      )}
    >
      {content}
    </div>
  );

  // ============================================================
  // Section Renderers
  // ============================================================

  const renderGeneralSection = () => (
    <div className="space-y-4">
      {/* Personal Profile */}
      <SettingsCard
        icon={<User className="h-4 w-4" />}
        title={tr("个人科研档案", "Researcher Profile")}
        description={tr("用于首页署名与导出署名", "Used for workspace header and exports")}
        actions={
          <SettingsButton
            variant="secondary"
            size="sm"
            onClick={() => window.dispatchEvent(new Event("orion:open-onboarding"))}
            icon={<Wand2 className="h-3.5 w-3.5" />}
          >
            {tr("首次引导", "Setup Wizard")}
          </SettingsButton>
        }
        footer={
          <SettingsButton
            variant="primary"
            size="md"
            loading={savingProfile}
            onClick={() => void handleSaveProfile()}
            icon={<Save className="h-3.5 w-3.5" />}
          >
            {tr("保存档案", "Save Profile")}
          </SettingsButton>
        }
      >
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <SettingsField label={tr("称呼 / 姓名", "Display Name")}>
            <input
              type="text"
              value={userName}
              onChange={(e) => setUserName(e.target.value)}
              placeholder={tr("例如：Dr. Lin / Alex Chen", "e.g., Dr. Lin / Alex Chen")}
              className={SETTINGS_INPUT_CLASS}
            />
          </SettingsField>

          <SettingsField label={tr("机构 / 课题组（可选）", "Institution / Lab (optional)")}>
            <input
              type="text"
              value={userAffiliation}
              onChange={(e) => setUserAffiliation(e.target.value)}
              placeholder={tr("例如：AI Research Lab", "e.g., AI Research Lab")}
              className={SETTINGS_INPUT_CLASS}
            />
          </SettingsField>
        </div>
      </SettingsCard>

      {/* Appearance & Language */}
      <SettingsCard
        icon={<Sparkles className="h-4 w-4" />}
        title={tr("外观与语言", "Appearance & Language")}
        description={tr("自定义界面语言、主题风格与对比度", "Customize language, theme, and contrast")}
      >
        {/* Language */}
        <SettingsRow
          icon={<Languages className="h-4 w-4" />}
          title={tr("界面语言", "Language")}
          description={tr("即时生效，无需重启", "Applies immediately")}
          badge={
            languagePref === "auto" ? (
              <Badge variant="accent" size="xs">
                {systemLangName}
              </Badge>
            ) : undefined
          }
          control={
            <div
              className="grid grid-cols-3 gap-1 rounded-xl border p-1"
              style={{
                backgroundColor: "var(--bg-canvas)",
                borderColor: "var(--border-subtle)",
              }}
              role="radiogroup"
              aria-label={tr("界面语言", "Interface language")}
            >
              {languageOptions.map((opt) => {
                const active = languagePref === opt.value;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    data-ripple="true"
                    onClick={() => void handleSelectLanguage(opt.value)}
                    title={opt.hint}
                    className="relative h-7 cursor-pointer rounded-lg px-2.5 text-[12px] font-medium whitespace-nowrap transition-colors"
                    style={{
                      color: active ? "var(--accent)" : "var(--text-secondary)",
                    }}
                  >
                    {active && (
                      <ActivePill
                        layoutId="settings-language-pill"
                        className="pointer-events-none absolute inset-0 rounded-lg border"
                        style={{
                          backgroundColor: "var(--accent-soft)",
                          borderColor: "var(--accent-border)",
                        }}
                      />
                    )}
                    <span className="relative z-10">{opt.label}</span>
                  </button>
                );
              })}
            </div>
          }
        />

        {/* Theme Cards */}
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          {(
            [
              {
                id: "dark" as ThemePreference,
                title: tr("深色", "Dark"),
                subtitle: tr("中性纯黑", "Neutral dark"),
                icon: Moon,
                previewBg: "#101010",
                previewCard: "#161616",
                previewAccent: "#2f75c3",
              },
              {
                id: "light" as ThemePreference,
                title: tr("浅色", "Light"),
                subtitle: tr("清爽明亮", "Clean bright"),
                icon: Sun,
                previewBg: "#f5f7fa",
                previewCard: "#ffffff",
                previewAccent: "#1677ff",
              },
              {
                id: "system" as ThemePreference,
                title: tr("跟随系统", "System"),
                subtitle: tr("自动匹配系统", "Match OS theme"),
                icon: Monitor,
                previewBg: "linear-gradient(135deg, #101010 50%, #f5f7fa 50%)",
                previewCard: "#1c1c1c",
                previewAccent: "#2f75c3",
              },
            ] as const
          ).map((opt) => {
            const Icon = opt.icon;
            const active = theme === opt.id;
            return (
              <button
                key={opt.id}
                type="button"
                onClick={() => setTheme(opt.id)}
                className="flex cursor-pointer flex-col rounded-xl border p-3 text-left transition-all"
                style={{
                  backgroundColor: active ? "var(--accent-soft)" : "var(--bg-elevated)",
                  borderColor: active ? "var(--accent)" : "var(--border-subtle)",
                }}
              >
                <div
                  className="mb-2.5 flex h-10 w-full items-center gap-2 rounded-lg border p-1.5"
                  style={{
                    background: opt.previewBg,
                    borderColor: "var(--border-subtle)",
                  }}
                >
                  <div
                    className="h-full w-2.5 rounded"
                    style={{ backgroundColor: opt.previewAccent, opacity: 0.85 }}
                  />
                  <div
                    className="h-full flex-1 rounded"
                    style={{ backgroundColor: opt.previewCard, opacity: 0.9 }}
                  />
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span
                    className="inline-flex items-center gap-1.5 text-[13px] font-semibold"
                    style={{ color: "var(--text-primary)" }}
                  >
                    <Icon className="h-3.5 w-3.5" />
                    {opt.title}
                  </span>
                  {active && <Badge variant="accent">{tr("当前", "Active")}</Badge>}
                </div>
                <span className="mt-0.5 text-[11.5px]" style={{ color: "var(--text-muted)" }}>
                  {opt.subtitle}
                </span>
              </button>
            );
          })}
        </div>

        {/* Contrast */}
        <SettingsRow
          icon={<Contrast className="h-4 w-4" />}
          title={tr("对比度", "Contrast")}
          description={tr("增强边框与文字清晰度", "Sharper borders and text")}
          control={
            <div
              className="grid grid-cols-2 gap-1 rounded-xl border p-1"
              style={{
                backgroundColor: "var(--bg-canvas)",
                borderColor: "var(--border-subtle)",
              }}
              role="radiogroup"
              aria-label={tr("对比度", "Contrast")}
            >
              {(
                [
                  { value: "default" as ContrastPreference, label: tr("默认", "Default") },
                  { value: "strong" as ContrastPreference, label: tr("增强", "Strong") },
                ] as const
              ).map((opt) => {
                const active = contrast === opt.value;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    data-ripple=""
                    onClick={() => setContrast(opt.value)}
                    className="relative h-7 cursor-pointer rounded-lg px-3 text-[12px] font-medium whitespace-nowrap transition-colors"
                    style={{
                      color: active ? "var(--accent)" : "var(--text-secondary)",
                    }}
                  >
                    {active && (
                      <ActivePill
                        layoutId="settings-contrast-pill"
                        className="pointer-events-none absolute inset-0 rounded-lg border"
                        style={{
                          backgroundColor: "var(--accent-soft)",
                          borderColor: "var(--accent-border)",
                        }}
                      />
                    )}
                    <span className="relative z-10">{opt.label}</span>
                  </button>
                );
              })}
            </div>
          }
        />

        {/* Sidebar Navigation Order */}
        <SettingsRow
          elevated={false}
          title={tr("侧边栏排序", "Sidebar Order")}
          description={tr("拖动左侧栏项目即可排序", "Drag sidebar items to reorder")}
          control={
            <SettingsButton
              variant="secondary"
              size="sm"
              onClick={() => {
                window.dispatchEvent(new Event("orion:nav-order-reset"));
                toast.success(tr("已恢复默认导航顺序", "Navigation order reset"));
              }}
              icon={<RotateCcw className="h-3.5 w-3.5" />}
            >
              {tr("恢复默认", "Reset")}
            </SettingsButton>
          }
        />
      </SettingsCard>
    </div>
  );

  const renderAiSection = () => (
    <SettingsCard
      icon={
        aiProviderMode === "custom_api" ? (
          <Globe className="h-4 w-4" />
        ) : aiProviderMode === "antigravity_cli" ? (
          <Sparkles className="h-4 w-4" />
        ) : (
          <Terminal className="h-4 w-4" />
        )
      }
      iconTone={
        aiProviderMode === "custom_api"
          ? "purple"
          : aiProviderMode === "antigravity_cli"
            ? "emerald"
            : "accent"
      }
      title={tr("AI 推理引擎", "AI Engine")}
      description={tr(
        "选择用于文献解读、灵感扩展与学术检索的推理后端",
        "Choose the backend for paper analysis, ideas, and search",
      )}
      badge={
        aiStatus ? (
          <Badge variant={aiStatus.ready ? "emerald" : "amber"} size="xs" dot>
            {aiStatus.ready ? tr("已就绪", "Ready") : tr("待配置", "Setup Required")}
          </Badge>
        ) : undefined
      }
      actions={
        <SettingsButton
          variant="secondary"
          size="sm"
          disabled={checkingAi}
          onClick={() => void refreshAiDiagnostics()}
          icon={<RefreshCw className={cn("h-3.5 w-3.5", checkingAi && "animate-spin")} />}
        >
          {tr("健康检查", "Health Check")}
        </SettingsButton>
      }
      footer={
        <SettingsButton
          variant="primary"
          size="md"
          loading={savingAi}
          onClick={() => void handleSaveAiProvider()}
          icon={<Save className="h-3.5 w-3.5" />}
        >
          {aiProviderMode === "custom_api"
            ? tr("保存并启用自定义 API", "Save & Enable Custom API")
            : aiProviderMode === "antigravity_cli"
              ? tr("保存并启用 Gemini", "Save & Enable Gemini")
              : tr("保存并启用 GPT / Codex", "Save & Enable GPT / Codex")}
        </SettingsButton>
      }
    >
      {/* Segmented Provider Switcher (3 Engines) */}
      <div
        className="grid grid-cols-1 gap-1.5 rounded-xl border p-1 sm:grid-cols-3"
        style={{
          backgroundColor: "var(--bg-canvas)",
          borderColor: "var(--border-subtle)",
        }}
      >
        <button
          type="button"
          data-ripple="true"
          onClick={() => setAiProviderMode("codex_cli")}
          className="relative flex h-9 cursor-pointer items-center justify-center gap-2 rounded-lg px-3 text-[12.5px] font-medium transition-colors"
          style={{
            color: aiProviderMode === "codex_cli" ? "var(--accent)" : "var(--text-secondary)",
          }}
        >
          {aiProviderMode === "codex_cli" && (
            <motion.span
              layoutId="settings-ai-provider"
              transition={ORION_SPRING_PILL}
              className="pointer-events-none absolute inset-0 rounded-lg border"
              style={{
                backgroundColor: "var(--accent-soft)",
                borderColor: "var(--accent-border)",
              }}
            />
          )}
          <Terminal className="relative z-10 h-3.5 w-3.5 shrink-0" />
          <span className="relative z-10 truncate">GPT (Codex CLI)</span>
        </button>

        <button
          type="button"
          data-ripple="true"
          onClick={() => setAiProviderMode("antigravity_cli")}
          className="relative flex h-9 cursor-pointer items-center justify-center gap-2 rounded-lg px-3 text-[12.5px] font-medium transition-colors"
          style={{
            color:
              aiProviderMode === "antigravity_cli" ? "var(--emerald)" : "var(--text-secondary)",
          }}
        >
          {aiProviderMode === "antigravity_cli" && (
            <motion.span
              layoutId="settings-ai-provider"
              transition={ORION_SPRING_PILL}
              className="pointer-events-none absolute inset-0 rounded-lg border"
              style={{
                backgroundColor: "var(--emerald-soft)",
                borderColor: "var(--emerald-border)",
              }}
            />
          )}
          <Sparkles className="relative z-10 h-3.5 w-3.5 shrink-0" />
          <span className="relative z-10 truncate">
            {tr("Gemini (Google)", "Gemini (Google)")}
          </span>
        </button>

        <button
          type="button"
          data-ripple="true"
          onClick={() => setAiProviderMode("custom_api")}
          className="relative flex h-9 cursor-pointer items-center justify-center gap-2 rounded-lg px-3 text-[12.5px] font-medium transition-colors"
          style={{
            color: aiProviderMode === "custom_api" ? "var(--purple)" : "var(--text-secondary)",
          }}
        >
          {aiProviderMode === "custom_api" && (
            <motion.span
              layoutId="settings-ai-provider"
              transition={ORION_SPRING_PILL}
              className="pointer-events-none absolute inset-0 rounded-lg border"
              style={{
                backgroundColor: "var(--purple-soft)",
                borderColor: "var(--purple-border)",
              }}
            />
          )}
          <Globe className="relative z-10 h-3.5 w-3.5 shrink-0" />
          <span className="relative z-10 truncate">
            {tr("自定义 API", "Custom API")}
          </span>
        </button>
      </div>

      <AnimatePresence mode="wait" initial={false}>
        {/* Mode A: Codex CLI (ChatGPT Login) */}
        {aiProviderMode === "codex_cli" ? (
          <motion.div
            key="settings-provider-codex"
            initial={{ opacity: 0, y: 6 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -4 }}
            transition={{ duration: 0.16, ease: ORION_EASE_OUT_EXPO }}
            className="space-y-4"
          >
            <CodexLoginPanel
              status={codexStatus}
              onStatusChange={(next) => {
                setCodexStatus(next);
                setAiStatus((prev) =>
                  prev
                    ? {
                        ...prev,
                        codex: next,
                        ready:
                          prev.activeProvider === "codex_cli"
                            ? next.binaryExists && next.authenticated
                            : prev.ready,
                      }
                    : prev,
                );
              }}
              onSwitchToCustomApi={() => setAiProviderMode("custom_api")}
            />

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <SettingsField label={tr("默认 GPT 模型", "Default GPT Model")}>
                <AiModelSelector
                  variant="field"
                  provider="codex_cli"
                  allowProviderSwitch={false}
                  value={codexModel}
                  onChange={setCodexModel}
                  placeholder={tr("选择 GPT 模型...", "Select GPT model...")}
                />
              </SettingsField>

              <SettingsField label={tr("推理强度", "Reasoning Effort")}>
                <div className="grid grid-cols-4 gap-1.5">
                  {EFFORT_OPTIONS.map((opt) => {
                    const active = codexEffort === opt.value;
                    return (
                      <button
                        key={opt.value}
                        type="button"
                        data-ripple="true"
                        onClick={() => setCodexEffort(opt.value)}
                        title={tr(opt.descZh, opt.descEn)}
                        className="relative h-9 cursor-pointer rounded-lg border px-2 text-center text-[12px] font-medium transition-colors"
                        style={{
                          backgroundColor: active ? "transparent" : "var(--bg-elevated)",
                          borderColor: active ? "var(--accent)" : "var(--border-subtle)",
                          color: active ? "var(--accent)" : "var(--text-secondary)",
                        }}
                      >
                        {active && (
                          <ActivePill
                            layoutId="settings-effort-pill"
                            className="pointer-events-none absolute inset-0 rounded-[7px]"
                            style={{ backgroundColor: "var(--accent-soft)" }}
                          />
                        )}
                        <span className="relative z-10">{opt.value}</span>
                      </button>
                    );
                  })}
                </div>
              </SettingsField>
            </div>

            <SettingsField label={tr("Codex CLI 路径（留空自动检测）", "Codex CLI Path (auto if blank)")}>
              <div className="flex gap-2">
                <input
                  type="text"
                  value={codexPath}
                  onChange={(e) => setCodexPath(e.target.value)}
                  placeholder={tr("自动检测 PATH 与全局 npm", "Auto-detect PATH & global npm")}
                  className={cn(SETTINGS_INPUT_MONO_CLASS, "flex-1")}
                />
                <SettingsButton
                  variant="secondary"
                  size="md"
                  onClick={() => void handlePickCodexBinary()}
                  icon={<FolderOpen className="h-3.5 w-3.5" />}
                >
                  {tr("浏览", "Browse")}
                </SettingsButton>
              </div>
            </SettingsField>

            <SettingsRow
              elevated={false}
              title={tr("启用自定义 MCP 工具", "Custom MCP Tools")}
              description={tr("默认关闭，学术检索已内置", "Off by default; academic search is built in")}
              control={
                <SettingsToggle
                  checked={codexUseMcp}
                  onChange={setCodexUseMcp}
                  ariaLabel={tr("启用自定义 MCP 工具", "Custom MCP Tools")}
                />
              }
            />
          </motion.div>
        ) : aiProviderMode === "antigravity_cli" ? (
          /* Mode B: Antigravity CLI (Google Account Login -> Gemini Models) */
          <motion.div
            key="settings-provider-agy"
            initial={{ opacity: 0, y: 6 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -4 }}
            transition={{ duration: 0.16, ease: ORION_EASE_OUT_EXPO }}
            className="space-y-4"
          >
            {/* Antigravity CLI Status & Login Card */}
            <div
              className="space-y-3 rounded-xl border p-4"
              style={{
                backgroundColor: "var(--bg-elevated)",
                borderColor: agyStatus?.authenticated
                  ? "var(--emerald-border)"
                  : "var(--border-subtle)",
              }}
            >
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span
                      className="text-[13.5px] font-semibold"
                      style={{ color: "var(--text-primary)" }}
                    >
                      Antigravity CLI (agy)
                    </span>
                    {agyStatus?.binaryExists ? (
                      <Badge variant="accent" size="xs" className="font-mono">
                        {agyStatus.version ? `v${agyStatus.version}` : tr("已安装", "Installed")}
                      </Badge>
                    ) : (
                      <Badge variant="amber" size="xs">
                        {tr("未安装", "Not Found")}
                      </Badge>
                    )}
                    <Badge
                      variant={agyStatus?.authenticated ? "emerald" : "amber"}
                      size="xs"
                      dot
                    >
                      {agyStatus?.authenticated
                        ? tr("已登录 Google", "Signed In")
                        : tr("未登录", "Not Signed In")}
                    </Badge>
                    {agyStatus && agyStatus.modelsCount > 0 && (
                      <Badge variant="muted" size="xs">
                        {tr("{count} 个模型", "{count} models", {
                          count: agyStatus.modelsCount,
                        })}
                      </Badge>
                    )}
                  </div>
                  <p className="text-[12px]" style={{ color: "var(--text-secondary)" }}>
                    {agyStatus?.authSummary ||
                      tr(
                        "使用 Google 账号登录 agy，免填 API Key 调用 Gemini。",
                        "Sign in with Google via agy to use Gemini without an API key.",
                      )}
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <SettingsButton
                    variant="primary"
                    size="sm"
                    loading={launchingAgyLogin}
                    onClick={() => void handleLaunchAgyLogin()}
                    icon={<KeyRound className="h-3.5 w-3.5" />}
                  >
                    {tr("登录 Google", "Sign In")}
                  </SettingsButton>
                  <SettingsButton
                    variant="secondary"
                    size="sm"
                    disabled={checkingAgy}
                    onClick={() => void refreshAgyDiagnostics(true)}
                    icon={<RefreshCw className={cn("h-3.5 w-3.5", checkingAgy && "animate-spin")} />}
                  >
                    {tr("刷新状态", "Refresh")}
                  </SettingsButton>
                </div>
              </div>

              {!agyStatus?.binaryExists && (
                <SettingsNotice tone="warning" icon={<AlertCircle className="h-3.5 w-3.5" />}>
                  {tr(
                    "未找到 agy，请先安装或在下方指定路径，或改用「自定义 API」。",
                    "agy not found. Install it, set its path below, or switch to Custom API.",
                  )}
                </SettingsNotice>
              )}
            </div>

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <SettingsField label={tr("默认 Gemini 模型", "Default Gemini Model")}>
                <AiModelSelector
                  variant="field"
                  provider="antigravity_cli"
                  allowProviderSwitch={false}
                  value={agyModel}
                  onChange={setAgyModel}
                  placeholder={tr("选择 Gemini 模型...", "Select Gemini model...")}
                />
              </SettingsField>

              <SettingsField label={tr("推理强度", "Reasoning Effort")}>
                <div className="grid grid-cols-4 gap-1.5">
                  {EFFORT_OPTIONS.map((opt) => {
                    const active = codexEffort === opt.value;
                    return (
                      <button
                        key={opt.value}
                        type="button"
                        data-ripple="true"
                        onClick={() => setCodexEffort(opt.value)}
                        title={tr(opt.descZh, opt.descEn)}
                        className="relative h-9 cursor-pointer rounded-lg border px-2 text-center text-[12px] font-medium transition-colors"
                        style={{
                          backgroundColor: active ? "transparent" : "var(--bg-elevated)",
                          borderColor: active ? "var(--emerald)" : "var(--border-subtle)",
                          color: active ? "var(--emerald)" : "var(--text-secondary)",
                        }}
                      >
                        {active && (
                          <ActivePill
                            layoutId="settings-agy-effort-pill"
                            className="pointer-events-none absolute inset-0 rounded-[7px]"
                            style={{ backgroundColor: "var(--emerald-soft)" }}
                          />
                        )}
                        <span className="relative z-10">{opt.value}</span>
                      </button>
                    );
                  })}
                </div>
              </SettingsField>
            </div>

            <SettingsField label={tr("Antigravity CLI 路径（留空自动检测）", "Antigravity CLI Path (auto if blank)")}>
              <div className="flex gap-2">
                <input
                  type="text"
                  value={agyPath}
                  onChange={(e) => setAgyPath(e.target.value)}
                  placeholder={tr("自动检测 PATH 与 ~/.gemini/bin/agy", "Auto-detect PATH & ~/.gemini/bin/agy")}
                  className={cn(SETTINGS_INPUT_MONO_CLASS, "flex-1")}
                />
                <SettingsButton
                  variant="secondary"
                  size="md"
                  onClick={() => void handlePickAgyBinary()}
                  icon={<FolderOpen className="h-3.5 w-3.5" />}
                >
                  {tr("浏览", "Browse")}
                </SettingsButton>
              </div>
            </SettingsField>

            <SettingsNotice
              tone="neutral"
              icon={<CheckCircle2 className="h-3.5 w-3.5" style={{ color: "var(--emerald)" }} />}
            >
              {tr(
                "调用官方 agy 流式模式（冷启动约 3–4 秒）；PDF 截图分析请改用 Codex 或视觉 API。",
                "Uses official agy headless mode (~3–4s cold start). Use Codex or a vision API for PDF screenshots.",
              )}
            </SettingsNotice>
          </motion.div>
        ) : (
          /* Mode C: Custom OpenAI-Compatible API */
          <motion.div
            key="settings-provider-custom"
            initial={{ opacity: 0, y: 6 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -4 }}
            transition={{ duration: 0.16, ease: ORION_EASE_OUT_EXPO }}
          >
            <CustomApiConfigPanel
              baseUrl={customApiBaseUrl}
              onBaseUrlChange={setCustomApiBaseUrl}
              apiKeyInput={customApiKeyInput}
              onApiKeyInputChange={setCustomApiKeyInput}
              apiKeySet={Boolean(settings?.customApiKeySet)}
              onClearApiKey={handleClearCustomApiKey}
              model={customApiModel}
              onModelChange={setCustomApiModel}
              savedModels={customApiSavedModels}
              onSavedModelsChange={setCustomApiSavedModels}
              onSaveManualModel={handleSaveManualCustomModel}
            />
          </motion.div>
        )}
      </AnimatePresence>
    </SettingsCard>
  );

  const renderAcademicSection = () => (
    <SettingsCard
      icon={<Tag className="h-4 w-4" />}
      title={tr("研究线与学术检索", "Research Lines & Academic Search")}
      description={tr("管理课题方向、文献巡航关键词与检索接口密钥", "Manage topics, patrol keywords, and search API keys")}
      actions={
        <SettingsButton
          variant="secondary"
          size="sm"
          onClick={() => window.dispatchEvent(new Event("orion:open-research-lines"))}
          icon={<GitBranch className="h-3.5 w-3.5" />}
        >
          {tr("管理研究线", "Manage Lines")}
        </SettingsButton>
      }
      footer={
        <SettingsButton
          variant="primary"
          size="md"
          loading={savingTopics}
          onClick={() => void handleSaveTopics()}
          icon={<Save className="h-3.5 w-3.5" />}
        >
          {tr("保存学术配置", "Save Academic Settings")}
        </SettingsButton>
      }
    >
      {/* Research Lines Overview */}
      <div
        className="rounded-xl border p-3.5"
        style={{
          backgroundColor: "var(--bg-elevated)",
          borderColor: "var(--border-subtle)",
        }}
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <GitBranch className="h-3.5 w-3.5" style={{ color: "var(--accent)" }} />
            <span
              className="text-[12.5px] font-semibold"
              style={{ color: "var(--text-primary)" }}
            >
              {tr("我的研究线", "My Research Lines")}
            </span>
            <Badge
              variant={researchTopics.length > 0 ? "accent" : "muted"}
              size="xs"
              className="tabular-nums"
            >
              <AnimatedNumber value={researchTopics.length} />
            </Badge>
          </div>
          {researchTopics.length > 0 && (
            <span className="text-[11.5px]" style={{ color: "var(--text-muted)" }}>
              {tr("用于跨模块归类研究内容", "Organizes content across modules")}
            </span>
          )}
        </div>

        {researchTopics.length === 0 ? (
          <div
            className="mt-3 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-dashed px-3.5 py-3"
            style={{
              borderColor: "var(--border-strong)",
              backgroundColor: "var(--bg-canvas)",
            }}
          >
            <div className="min-w-0 flex-1">
              <div
                className="text-[12.5px] font-medium"
                style={{ color: "var(--text-primary)" }}
              >
                {tr("尚未添加研究线", "No research lines yet")}
              </div>
              <p className="mt-0.5 text-[11.5px]" style={{ color: "var(--text-muted)" }}>
                {tr(
                  "添加课题方向后，可跨模块归类灵感、实验与文献。",
                  "Add topics to organize ideas, lab logs, and papers.",
                )}
              </p>
            </div>
            <SettingsButton
              variant="primary"
              size="sm"
              onClick={() => window.dispatchEvent(new Event("orion:open-research-lines"))}
              icon={<Plus className="h-3.5 w-3.5" />}
            >
              {tr("添加研究线", "Add Line")}
            </SettingsButton>
          </div>
        ) : (
          <div className="mt-2.5 flex flex-wrap gap-1.5">
            {researchTopics.map((topic) => (
              <button
                key={topic.id}
                type="button"
                onClick={() => window.dispatchEvent(new Event("orion:open-research-lines"))}
                className={cn(
                  "inline-flex cursor-pointer items-center gap-1.5 rounded-lg border px-2.5 py-1 text-[12px] transition-opacity hover:opacity-85",
                  !topic.active && "opacity-60",
                )}
                style={{
                  backgroundColor: "var(--bg-canvas)",
                  borderColor: "var(--border-subtle)",
                  color: "var(--text-primary)",
                }}
                title={topic.description || tr("点击管理", "Click to manage")}
              >
                <span
                  className="h-2 w-2 shrink-0 rounded-full"
                  style={{ backgroundColor: topic.color || "var(--accent)" }}
                />
                <span className="font-medium">{topic.name}</span>
                {!topic.active && (
                  <span className="text-[10.5px]" style={{ color: "var(--text-muted)" }}>
                    {tr("已暂停", "Paused")}
                  </span>
                )}
              </button>
            ))}
          </div>
        )}
      </div>

      {/* Keywords */}
      <SettingsField
        label={
          <>
            {tr("研究关键词", "Research Keywords")} (<AnimatedNumber value={keywords.length} />)
          </>
        }
      >
        <div className="mb-2.5 flex flex-wrap gap-1.5">
          {keywords.map((kw) => (
            <span
              key={kw}
              className="inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-[12px]"
              style={{
                backgroundColor: "var(--bg-elevated)",
                borderColor: "var(--border-subtle)",
                color: "var(--text-primary)",
              }}
            >
              {kw}
              <button
                type="button"
                onClick={() => setKeywords((prev) => prev.filter((item) => item !== kw))}
                className="cursor-pointer hover:opacity-75"
                style={{ color: "var(--text-muted)" }}
                aria-label={tr("移除 {kw}", "Remove {kw}", { kw })}
              >
                <X className="h-3 w-3" />
              </button>
            </span>
          ))}
          {keywords.length === 0 && (
            <span className="text-[12px]" style={{ color: "var(--text-muted)" }}>
              {tr("暂无关键词", "No keywords yet")}
            </span>
          )}
        </div>

        <div className="flex gap-2">
          <input
            type="text"
            value={keywordDraft}
            onChange={(e) => setKeywordDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                addKeyword();
              }
            }}
            placeholder={tr("输入关键词，回车添加...", "Enter keyword and press Enter...")}
            className={cn(SETTINGS_INPUT_CLASS, "flex-1")}
          />
          <SettingsButton
            variant="secondary"
            size="md"
            onClick={addKeyword}
            icon={<Plus className="h-3.5 w-3.5" />}
          >
            {tr("添加", "Add")}
          </SettingsButton>
        </div>
      </SettingsField>

      {/* Academic Search Keys */}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
        <SettingsField label={tr("OpenAlex 邮箱（可选）", "OpenAlex Email (optional)")}>
          <input
            type="email"
            value={openalexEmail}
            onChange={(e) => setOpenalexEmail(e.target.value)}
            placeholder="name@university.edu"
            className={SETTINGS_INPUT_CLASS}
          />
        </SettingsField>

        <SettingsField
          label={tr("NCBI / PubMed Key", "NCBI / PubMed Key")}
          labelExtra={
            settings?.ncbiApiKeySet && (
              <>
                <Badge variant="emerald" size="xs">
                  <KeyRound className="h-2.5 w-2.5" />
                  {tr("已保存", "Saved")}
                </Badge>
                <button
                  type="button"
                  onClick={() => void handleClearNcbiKey()}
                  className="cursor-pointer text-[11px] hover:underline"
                  style={{ color: "var(--danger)" }}
                >
                  {tr("清除", "Clear")}
                </button>
              </>
            )
          }
        >
          <input
            type="password"
            value={ncbiApiKeyInput}
            onChange={(e) => setNcbiApiKeyInput(e.target.value)}
            autoComplete="new-password"
            placeholder={
              settings?.ncbiApiKeySet
                ? tr("已保存，留空不变", "Saved (leave blank to keep)")
                : tr("选填，提升至 10 req/s", "Optional (10 req/s)")
            }
            className={SETTINGS_INPUT_CLASS}
          />
        </SettingsField>

        <SettingsField
          label="Semantic Scholar Key"
          labelExtra={
            settings?.semanticScholarApiKeySet && (
              <>
                <Badge variant="emerald" size="xs">
                  <KeyRound className="h-2.5 w-2.5" />
                  {tr("已保存", "Saved")}
                </Badge>
                <button
                  type="button"
                  onClick={() => void handleClearSemanticScholarKey()}
                  className="cursor-pointer text-[11px] hover:underline"
                  style={{ color: "var(--danger)" }}
                >
                  {tr("清除", "Clear")}
                </button>
              </>
            )
          }
        >
          <input
            type="password"
            value={semanticScholarApiKeyInput}
            onChange={(e) => setSemanticScholarApiKeyInput(e.target.value)}
            autoComplete="new-password"
            placeholder={
              settings?.semanticScholarApiKeySet
                ? tr("已保存，留空不变", "Saved (leave blank to keep)")
                : tr("选填，减少限流", "Optional, avoids rate limits")
            }
            className={SETTINGS_INPUT_CLASS}
          />
        </SettingsField>
      </div>
    </SettingsCard>
  );

  const renderZoteroSection = () => (
    <SettingsCard
      icon={<BookOpen className="h-4 w-4" />}
      title={tr("Zotero 集成与回写", "Zotero Integration")}
      description={tr("关联本地 Zotero 数据目录，管理离线回写队列与 Web API", "Connect local Zotero library, write-back queue, and Web API")}
      actions={
        <SettingsButton
          variant="secondary"
          size="sm"
          disabled={checkingZotero}
          onClick={() => void refreshZoteroDiagnostics()}
          icon={<RefreshCw className={cn("h-3.5 w-3.5", checkingZotero && "animate-spin")} />}
        >
          {tr("重新检测", "Re-check")}
        </SettingsButton>
      }
      footer={
        <SettingsButton
          variant="primary"
          size="md"
          loading={savingZotero}
          onClick={() => void handleSaveZotero()}
          icon={<Save className="h-3.5 w-3.5" />}
        >
          {tr("保存 Zotero 配置", "Save Zotero Settings")}
        </SettingsButton>
      }
    >
      {zoteroStatus && (
        <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
          <SettingsStatTile
            label={tr("数据库", "Database")}
            value={
              <span className="inline-flex items-center gap-1.5 text-[12.5px]">
                {zoteroStatus.dbExists ? (
                  <>
                    <CheckCircle2 className="h-3.5 w-3.5 shrink-0" style={{ color: "var(--emerald)" }} />
                    <span>{tr("已连接", "Found")}</span>
                  </>
                ) : (
                  <>
                    <AlertCircle className="h-3.5 w-3.5 shrink-0" style={{ color: "var(--danger)" }} />
                    <span>{tr("未找到", "Not found")}</span>
                  </>
                )}
              </span>
            }
          />

          <SettingsStatTile
            label={tr("文献规模", "Library")}
            value={
              <span className="text-[12.5px]">
                <AnimatedNumber value={zoteroStatus.totalItems} />
                {tr(" 篇 · ", " · ")}
                <AnimatedNumber value={zoteroStatus.totalCollections} />
                {tr(" 分类", " folders")}
              </span>
            }
          />

          <SettingsStatTile
            label={tr("客户端", "Client")}
            value={
              <Badge variant={zoteroStatus.zoteroRunning ? "amber" : "emerald"} size="xs" dot>
                {zoteroStatus.zoteroRunning ? tr("运行中", "Running") : tr("未运行", "Closed")}
              </Badge>
            }
          />

          <SettingsStatTile
            label={tr("写入模式", "Write Mode")}
            value={
              <span className="text-[12.5px]" style={{ color: "var(--accent)" }}>
                {tr(
                  WRITE_MODE_LABEL[zoteroStatus.writeMode][0],
                  WRITE_MODE_LABEL[zoteroStatus.writeMode][1],
                )}
              </span>
            }
          />
        </div>
      )}

      {/* Directory Picker */}
      <SettingsField
        label={tr("Zotero 数据目录", "Zotero Data Directory")}
        hint={tr("包含 zotero.sqlite 与 storage/", "Contains zotero.sqlite and storage/")}
      >
        <div className="flex gap-2">
          <input
            type="text"
            value={zoteroDir}
            onChange={(e) => setZoteroDir(e.target.value)}
            placeholder={
              isMacPlatform
                ? tr("例如 /Users/YourName/Zotero", "e.g., /Users/YourName/Zotero")
                : tr("例如 C:\\Users\\YourName\\Zotero", "e.g., C:\\Users\\YourName\\Zotero")
            }
            className={cn(SETTINGS_INPUT_MONO_CLASS, "flex-1")}
          />
          <SettingsButton
            variant="secondary"
            size="md"
            onClick={() => void handlePickZoteroDir()}
            icon={<FolderOpen className="h-3.5 w-3.5" />}
          >
            {tr("选择目录", "Browse")}
          </SettingsButton>
        </div>
      </SettingsField>

      {/* Pending Write-Back Queue Panel */}
      <div
        className="rounded-xl border p-4"
        style={{
          backgroundColor: "var(--bg-elevated)",
          borderColor: "var(--border-subtle)",
        }}
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2 text-[13px] font-semibold">
              <span>{tr("待回写队列", "Write-Back Queue")}</span>
              <Badge
                variant={pendingWrites.length > 0 ? "amber" : "emerald"}
                size="xs"
                className="tabular-nums"
              >
                <AnimatedNumber value={pendingWrites.length} />
                {tr(" 条", " pending")}
              </Badge>
            </div>
            <p className="mt-0.5 text-[11.5px]" style={{ color: "var(--text-muted)" }}>
              {tr(
                "Zotero 关闭后自动备份并写回队列变更",
                "Queued while Zotero runs; backs up before writing",
              )}
            </p>
          </div>
          <SettingsButton
            variant="primary"
            size="sm"
            loading={flushing}
            disabled={pendingWrites.length === 0}
            onClick={() => void handleFlushPending()}
            icon={<UploadCloud className="h-3.5 w-3.5" />}
          >
            {tr("立即同步", "Sync Now")}
          </SettingsButton>
        </div>

        {lastFlushResult && (
          <SettingsNotice
            className="mt-3"
            tone={
              lastFlushResult.writeModeUsed === "blocked" || lastFlushResult.failed > 0
                ? "warning"
                : "success"
            }
          >
            {lastFlushResult.writeModeUsed === "blocked"
              ? tr("已暂停回写：{reason}", "Paused safely: {reason}", {
                  reason: formatBlockedFlushReason(lastFlushResult, tr),
                })
              : `${tr(
                  "同步完成：成功 {flushed} · 失败 {failed} · 剩余 {remaining}",
                  "Done: {flushed} synced · {failed} failed · {remaining} left",
                  {
                    flushed: lastFlushResult.flushed,
                    failed: lastFlushResult.failed,
                    remaining: lastFlushResult.remaining,
                  },
                )}${
                  lastFlushResult.backupPath
                    ? tr("（备份：{path}）", " (backup: {path})", {
                        path: lastFlushResult.backupPath,
                      })
                    : ""
                }`}
          </SettingsNotice>
        )}

        {pendingWrites.length > 0 && (
          <div className="mt-3 max-h-48 divide-y divide-[var(--border-subtle)] overflow-y-auto">
            {pendingWrites.map((item) => (
              <div
                key={item.id}
                className="flex items-center justify-between gap-2 py-2 text-[12px]"
              >
                <div className="flex min-w-0 items-center gap-2">
                  <Badge
                    variant={
                      item.writeType === "delete_annotation"
                        ? "danger"
                        : item.writeType === "annotation"
                          ? "amber"
                          : "accent"
                    }
                    size="xs"
                  >
                    {item.writeType === "delete_annotation"
                      ? tr("删除高亮", "Delete Highlight")
                      : item.writeType === "annotation"
                        ? tr("PDF 批注", "Annotation")
                        : tr("文献笔记", "Note")}
                  </Badge>
                  <span
                    className="font-mono text-[11.5px]"
                    style={{ color: "var(--text-primary)" }}
                  >
                    {item.targetItemKey}
                  </span>
                  <span className="truncate text-[11.5px]" style={{ color: "var(--text-muted)" }}>
                    {fmtDateTime(item.createdAt)}
                    {item.errorMessage ? ` · ${item.errorMessage}` : ""}
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => void handleCancelPendingItem(item.id)}
                  className="orion-btn-ghost p-1"
                  title={tr("移除此项", "Remove item")}
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Optional Zotero Web API v3 */}
      <div
        className="rounded-xl border p-4"
        style={{ borderColor: "var(--border-subtle)" }}
      >
        <div className="flex items-center justify-between gap-3">
          <div>
            <div className="text-[13px] font-medium" style={{ color: "var(--text-primary)" }}>
              {tr("Zotero Web API v3（可选）", "Zotero Web API v3 (Optional)")}
            </div>
            <p className="mt-0.5 text-[11.5px]" style={{ color: "var(--text-muted)" }}>
              {tr("通过官方 API 实时同步批注与笔记", "Sync annotations and notes live via API")}
            </p>
          </div>
          <SettingsToggle
            checked={zoteroWebApiEnabled}
            onChange={setZoteroWebApiEnabled}
            ariaLabel={tr("启用 Zotero Web API v3", "Enable Zotero Web API v3")}
          />
        </div>

        <MotionCollapse open={zoteroWebApiEnabled}>
          <div className="mt-3.5 grid grid-cols-1 gap-3.5 sm:grid-cols-2">
            <SettingsField label="Zotero User ID">
              <input
                type="text"
                value={zoteroUserId}
                onChange={(e) => setZoteroUserId(e.target.value)}
                placeholder={tr("zotero.org/settings/keys 中的数字 ID", "Numeric ID from zotero.org/settings/keys")}
                className={SETTINGS_INPUT_CLASS}
              />
            </SettingsField>

            <SettingsField
              label="API Key"
              labelExtra={
                settings?.zoteroApiKeySet && (
                  <>
                    <Badge variant="emerald" size="xs">
                      <KeyRound className="h-2.5 w-2.5" />
                      {tr("已保存", "Saved")}
                    </Badge>
                    <button
                      type="button"
                      onClick={() => void handleClearApiKey()}
                      className="cursor-pointer text-[11px] hover:underline"
                      style={{ color: "var(--danger)" }}
                    >
                      {tr("清除", "Clear")}
                    </button>
                  </>
                )
              }
            >
              <input
                type="password"
                value={zoteroApiKeyInput}
                onChange={(e) => setZoteroApiKeyInput(e.target.value)}
                autoComplete="new-password"
                placeholder={
                  settings?.zoteroApiKeySet
                    ? tr("已保存，留空不变", "Saved (leave blank to keep)")
                    : tr("粘贴具写入权限的 API Key", "Paste API key with write access")
                }
                className={SETTINGS_INPUT_CLASS}
              />
            </SettingsField>
          </div>
        </MotionCollapse>
      </div>
    </SettingsCard>
  );

  const renderSyncSection = () => <FolderSyncPanel onSynced={() => void loadAll()} />;

  const renderMcpSection = () => <McpServerPanel />;

  const renderSystemSection = () => (
    <div className="space-y-4">
      <SettingsCard
        icon={<AppWindow className="h-4 w-4" />}
        title={tr("窗口与系统行为", "Window & System")}
        description={tr("管理开机自启、托盘驻留与首次引导", "Manage startup, tray behavior, and setup wizard")}
        footer={
          <SettingsButton
            variant="danger"
            size="md"
            onClick={() => void handleQuitApp()}
            icon={<Power className="h-3.5 w-3.5" />}
          >
            {tr("彻底退出应用", "Quit Orion Studio")}
          </SettingsButton>
        }
      >
        <div className="space-y-2.5">
          <SettingsRow
            title={tr("开机自启", "Launch at Startup")}
            description={tr("登录系统时自动启动", "Start automatically on sign-in")}
            badge={
              <>
                <Badge variant={autoStart ? "emerald" : "muted"} size="xs">
                  {autoStart ? tr("已开启", "On") : tr("已关闭", "Off")}
                </Badge>
                {savingAutoStart && (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" style={{ color: "var(--text-muted)" }} />
                )}
              </>
            }
            control={
              <SettingsToggle
                checked={autoStart}
                disabled={savingAutoStart}
                onChange={(checked) => void handleToggleAutoStart(checked)}
                ariaLabel={tr("开机自启", "Launch at Startup")}
              />
            }
          />

          <SettingsRow
            title={tr("关闭时最小化到托盘", "Minimize to Tray on Close")}
            description={tr("点击关闭时隐藏至系统托盘", "Hide to tray instead of quitting")}
            control={
              <SettingsToggle
                checked={closeToTray}
                disabled={savingTray}
                onChange={(checked) => void handleToggleCloseToTray(checked)}
                ariaLabel={tr("关闭时最小化到托盘", "Minimize to Tray on Close")}
              />
            }
          />

          <SettingsRow
            elevated={false}
            title={tr("初始化引导", "Setup Wizard")}
            description={tr("重新配置署名、研究线与 AI 引擎", "Re-run initial profile, topics, and AI setup")}
            control={
              <SettingsButton
                variant="secondary"
                size="sm"
                onClick={() => window.dispatchEvent(new Event("orion:open-onboarding"))}
                icon={<Wand2 className="h-3.5 w-3.5" />}
              >
                {tr("重新打开", "Open")}
              </SettingsButton>
            }
          />
        </div>
      </SettingsCard>

      <DataMaintenancePanel />
    </div>
  );

  const renderCategoryIndicator = (id: SettingsCategoryId) => {
    if (id === "ai" && aiStatus) {
      return (
        <span
          className="h-2 w-2 shrink-0 rounded-full"
          style={{ backgroundColor: aiStatus.ready ? "var(--emerald)" : "var(--amber)" }}
          title={aiStatus.ready ? tr("已就绪", "Ready") : tr("待配置", "Setup Required")}
        />
      );
    }
    if (id === "zotero") {
      if (pendingWrites.length > 0) {
        return (
          <span
            className="inline-flex h-4.5 min-w-4.5 items-center justify-center rounded-full px-1 text-[10.5px] font-semibold tabular-nums"
            style={{
              backgroundColor: "var(--amber-soft)",
              color: "var(--amber)",
              border: "1px solid var(--amber-border)",
            }}
          >
            {pendingWrites.length}
          </span>
        );
      }
      if (zoteroStatus) {
        return (
          <span
            className="h-2 w-2 shrink-0 rounded-full"
            style={{ backgroundColor: zoteroStatus.dbExists ? "var(--emerald)" : "var(--text-muted)" }}
          />
        );
      }
    }
    if (id === "mcp" && mcpRunning !== null) {
      return (
        <span
          className="h-2 w-2 shrink-0 rounded-full"
          style={{ backgroundColor: mcpRunning ? "var(--emerald)" : "var(--text-muted)" }}
          title={
            mcpRunning
              ? tr("本地 HTTP MCP 运行中", "Local HTTP MCP running")
              : tr("本地 HTTP MCP 已停用（stdio 仍可用）", "Local HTTP MCP stopped (stdio available)")
          }
        />
      );
    }
    return null;
  };

  return (
    <div className="mx-auto max-w-[1080px] px-6 py-6">
      {/* Page Header */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1
            className="text-[22px] font-semibold tracking-tight"
            style={{ color: "var(--text-primary)" }}
          >
            {tr("设置中心", "Settings")}
          </h1>
          <p className="mt-0.5 text-[12.5px]" style={{ color: "var(--text-muted)" }}>
            {tr(
              "按功能分类快速配置偏好、AI 引擎、MCP 与同步",
              "Configure preferences, AI engine, MCP, and sync by category",
            )}
          </p>
        </div>

        <SettingsButton
          variant="secondary"
          size="sm"
          disabled={loading}
          onClick={() => void loadAll(true)}
          icon={<RefreshCw className={cn("h-3.5 w-3.5", loading && "animate-spin")} />}
        >
          {tr("刷新状态", "Refresh")}
        </SettingsButton>
      </div>

      {/* Narrow Screen Horizontal Category Pill Bar */}
      <div
        className="mt-4 flex items-center gap-1.5 overflow-x-auto pb-1 lg:hidden"
        role="tablist"
        aria-label={tr("设置分类", "Settings categories")}
      >
        {PRIMARY_CATEGORIES.map((cat) => {
          const Icon = cat.icon;
          const active = activeCategory === cat.id;
          return (
            <button
              key={cat.id}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => setActiveCategory(cat.id)}
              className="inline-flex h-8 shrink-0 cursor-pointer items-center gap-1.5 rounded-lg border px-3 text-[12px] font-medium whitespace-nowrap transition-colors"
              style={{
                backgroundColor: active ? "var(--accent-soft)" : "var(--bg-surface)",
                borderColor: active ? "var(--accent-border)" : "var(--border-subtle)",
                color: active ? "var(--accent)" : "var(--text-secondary)",
              }}
            >
              <Icon className="h-3.5 w-3.5 shrink-0" />
              <span>{tr(cat.labelZh, cat.labelEn)}</span>
              {renderCategoryIndicator(cat.id)}
            </button>
          );
        })}

        <button
          type="button"
          role="tab"
          aria-selected={activeCategory === "all"}
          onClick={() => setActiveCategory("all")}
          className="inline-flex h-8 shrink-0 cursor-pointer items-center gap-1.5 rounded-lg border px-3 text-[12px] font-medium whitespace-nowrap transition-colors"
          style={{
            backgroundColor: activeCategory === "all" ? "var(--accent-soft)" : "var(--bg-surface)",
            borderColor: activeCategory === "all" ? "var(--accent-border)" : "var(--border-subtle)",
            color: activeCategory === "all" ? "var(--accent)" : "var(--text-secondary)",
          }}
        >
          <LayoutGrid className="h-3.5 w-3.5 shrink-0" />
          <span>{tr("全部", "All")}</span>
        </button>
      </div>

      {/* Main Split Layout: Sticky Left Category Rail + Focused Content Pane */}
      <div className="mt-5 grid grid-cols-1 gap-6 lg:grid-cols-[204px_minmax(0,1fr)]">
        {/* Desktop Sticky Left Navigation Rail */}
        <aside className="hidden lg:block">
          <nav
            className="sticky top-6 space-y-1"
            role="tablist"
            aria-orientation="vertical"
            aria-label={tr("设置分类", "Settings categories")}
          >
            {PRIMARY_CATEGORIES.map((cat) => {
              const Icon = cat.icon;
              const active = activeCategory === cat.id;
              return (
                <button
                  key={cat.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => setActiveCategory(cat.id)}
                  className={cn(
                    "relative flex h-9 w-full cursor-pointer items-center justify-between gap-2 rounded-lg px-3 text-[13px] font-medium transition-colors",
                    !active && "hover:bg-[var(--bg-hover)]",
                  )}
                  style={{
                    color: active ? "var(--accent)" : "var(--text-secondary)",
                  }}
                >
                  {active && (
                    <ActivePill
                      layoutId="settings-category-rail"
                      className="pointer-events-none absolute inset-0 rounded-lg border"
                      style={{
                        backgroundColor: "var(--accent-soft)",
                        borderColor: "var(--accent-border)",
                      }}
                    />
                  )}
                  <span className="relative z-10 flex min-w-0 items-center gap-2.5">
                    <Icon className="h-4 w-4 shrink-0" />
                    <span className="truncate">{tr(cat.labelZh, cat.labelEn)}</span>
                  </span>
                  <span className="relative z-10 flex items-center">
                    {renderCategoryIndicator(cat.id)}
                  </span>
                </button>
              );
            })}

            <div
              className="my-2 border-t"
              style={{ borderColor: "var(--border-subtle)" }}
            />

            <button
              type="button"
              role="tab"
              aria-selected={activeCategory === "all"}
              onClick={() => setActiveCategory("all")}
              className={cn(
                "relative flex h-9 w-full cursor-pointer items-center gap-2.5 rounded-lg px-3 text-[13px] font-medium transition-colors",
                activeCategory !== "all" && "hover:bg-[var(--bg-hover)]",
              )}
              style={{
                color: activeCategory === "all" ? "var(--accent)" : "var(--text-muted)",
              }}
            >
              {activeCategory === "all" && (
                <ActivePill
                  layoutId="settings-category-rail"
                  className="pointer-events-none absolute inset-0 rounded-lg border"
                  style={{
                    backgroundColor: "var(--accent-soft)",
                    borderColor: "var(--accent-border)",
                  }}
                />
              )}
              <LayoutGrid className="relative z-10 h-4 w-4 shrink-0" />
              <span className="relative z-10 truncate">{tr("全部设置", "All Settings")}</span>
            </button>
          </nav>
        </aside>

        {/* Active Category Content */}
        <div className="min-w-0">
          <AnimatePresence mode="wait" initial={false}>
            <motion.div
              key={activeCategory}
              initial={{ opacity: 0, y: 6 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -4 }}
              transition={{ duration: 0.16, ease: ORION_EASE_OUT_EXPO }}
              className="space-y-4"
            >
              {showSection("general") && renderSectionAnchor("general", renderGeneralSection())}
              {showSection("ai") && renderSectionAnchor("ai", renderAiSection())}
              {showSection("academic") && renderSectionAnchor("academic", renderAcademicSection())}
              {showSection("zotero") && renderSectionAnchor("zotero", renderZoteroSection())}
              {showSection("sync") && renderSectionAnchor("sync", renderSyncSection())}
              {showSection("mcp") && renderSectionAnchor("mcp", renderMcpSection())}
              {showSection("system") && renderSectionAnchor("system", renderSystemSection())}
            </motion.div>
          </AnimatePresence>
        </div>
      </div>
    </div>
  );
}
