import { useCallback, useEffect, useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import {
  AlertCircle,
  AppWindow,
  BookOpen,
  CheckCircle2,
  Contrast,
  FolderOpen,
  GitBranch,
  Globe,
  KeyRound,
  Languages,
  Loader2,
  Monitor,
  Moon,
  Plus,
  Power,
  RefreshCw,
  RotateCcw,
  Save,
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
  type PageProps,
  cn,
  getErrorMessage,
} from "../components/SharedUi";
import { AiModelSelector } from "../components/AiModelSelector";
import { CodexLoginPanel } from "../components/CodexLoginPanel";
import { CustomApiConfigPanel } from "../components/CustomApiConfigPanel";
import { GoogleDriveSyncPanel } from "../components/settings/GoogleDriveSyncPanel";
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
  labelZh: string;
  labelEn: string;
  descZh: string;
  descEn: string;
}> = [
  { value: "low", labelZh: "低 (Low)", labelEn: "Low", descZh: "快速响应", descEn: "Fast response" },
  {
    value: "medium",
    labelZh: "中 (Medium)",
    labelEn: "Medium",
    descZh: "默认推荐",
    descEn: "Balanced (Recommended)",
  },
  { value: "high", labelZh: "高 (High)", labelEn: "High", descZh: "深度推理", descEn: "Deep reasoning" },
  {
    value: "xhigh",
    labelZh: "极高 (XHigh)",
    labelEn: "XHigh",
    descZh: "复杂科研分析",
    descEn: "Complex research analysis",
  },
];

const WRITE_MODE_LABEL: Record<ZoteroStatus["writeMode"], readonly [string, string]> = {
  direct_sqlite: ["直接写入本地 SQLite", "Direct local SQLite"],
  web_api: ["Zotero Web API v3 实时回写", "Zotero Web API v3 live sync"],
  queued: ["安全离线回写队列（Zotero 运行中）", "Safe write-back queue (Zotero running)"],
};

const BLOCKED_REASON_LABEL: Record<string, readonly [string, string]> = {
  zotero_running: [
    "检测到 Zotero Desktop 正在运行，请先完全退出 Zotero 后再同步回写。",
    "Zotero Desktop is running. Quit Zotero completely before syncing pending writes.",
  ],
  sqlite_locked: [
    "Zotero 数据库当前被其他进程锁定，请关闭 Zotero 后稍后重试。",
    "The Zotero database is locked by another process. Close Zotero and try again.",
  ],
  db_missing: [
    "未找到本地 zotero.sqlite 数据库文件，请先检查 Zotero 数据目录配置。",
    "Local zotero.sqlite not found. Check your Zotero data directory setting.",
  ],
};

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
      "检测到 Zotero 正在运行，请先关闭 Zotero Desktop 后再同步。",
      "Zotero Desktop is running. Close Zotero before syncing.",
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

export default function SettingsPage(_props: PageProps) {
  const { theme, setTheme, contrast, setContrast } = useTheme();
  const { tr, languagePref, systemLocale, setLanguagePref, fmtDateTime } = useI18n();
  const toast = useToast();

  const [loading, setLoading] = useState(true);
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [zoteroStatus, setZoteroStatus] = useState<ZoteroStatus | null>(null);
  const [aiStatus, setAiStatus] = useState<AiProviderStatus | null>(null);
  const [codexStatus, setCodexStatus] = useState<CodexStatus | null>(null);
  const [agyStatus, setAgyStatus] = useState<AgyStatus | null>(null);
  const [pendingWrites, setPendingWrites] = useState<ZoteroPendingWrite[]>([]);
  const [researchTopics, setResearchTopics] = useState<ResearchTopic[]>([]);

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

  const loadAll = useCallback(async () => {
    if (!isTauriRuntime()) {
      setLoading(false);
      return;
    }
    setLoading(true);
    const [sRes, zRes, aiRes, pRes, tRes] = await Promise.allSettled([
      settingsGetAll(),
      zoteroGetStatus(),
      aiGetStatus(),
      zoteroListPendingWrites(),
      topicList(),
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
    setLoading(false);
  }, []);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  useEffect(() => {
    const onLinesUpdated = () => {
      void refreshResearchTopics();
    };
    window.addEventListener("orion:research-lines-updated", onLinesUpdated);
    return () => window.removeEventListener("orion:research-lines-updated", onLinesUpdated);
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
      toast.success(tr("已更新个人科研档案", "Researcher profile updated"));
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
          ? tr(
              "已开启：关闭窗口时自动退居系统托盘",
              "Enabled: closing the window minimizes to system tray",
            )
          : tr(
              "已关闭：点击关闭按钮将直接退出应用",
              "Disabled: closing the window quits Orion Studio",
            ),
      );
    } catch (err) {
      setCloseToTray(prev);
      toast.error(getErrorMessage(err), tr("保存托盘设置失败", "Failed to save tray preference"));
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
          ? tr(
              "已开启开机自启：登录系统时将自动启动 Orion Studio",
              "Launch at startup enabled: Orion Studio will start on system sign-in",
            )
          : tr("已关闭开机自启", "Launch at startup disabled"),
      );
    } catch (err) {
      setAutoStart(prev);
      toast.error(
        getErrorMessage(err),
        tr("保存开机自启设置失败", "Failed to save startup preference"),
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
      toast.error(getErrorMessage(err), tr("Zotero 状态检测失败", "Zotero check failed"));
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
            : tr("AI 引擎待配置", "AI engine requires configuration")),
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
          tr(
            "Antigravity CLI 已就绪（已识别 {count} 个可用模型）",
            "Antigravity CLI ready ({count} models detected)",
            { count: st.modelsCount },
          ),
        );
      } else {
        toast.warning(st.authSummary || tr("Antigravity CLI 尚未完成 Google 登录", "Antigravity CLI is not signed in yet"));
      }
    } catch (err) {
      toast.error(getErrorMessage(err), tr("Antigravity CLI 检测失败", "Antigravity CLI check failed"));
    } finally {
      setCheckingAgy(false);
    }
  };

  const handleLaunchAgyLogin = async () => {
    if (!isTauriRuntime()) {
      toast.warning(tr("请在桌面端运行以启动 Google 登录", "Run in the desktop app to sign in with Google"));
      return;
    }
    setLaunchingAgyLogin(true);
    try {
      const msg = await agyLaunchLogin(agyPath.trim() || undefined);
      toast.info(
        msg ||
          tr(
            "已在外部终端启动 Google 登录（agy acp --login），完成浏览器授权后点击“刷新模型与登录态”。",
            "Launched Google login in terminal (agy acp --login). Click Refresh after browser sign-in.",
          ),
      );
    } catch (err) {
      toast.error(getErrorMessage(err), tr("无法启动 Google 登录终端", "Failed to launch Google sign-in"));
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
          ? tr("已保存自定义 OpenAI 兼容 API 配置", "Custom OpenAI-compatible API settings saved")
          : aiProviderMode === "antigravity_cli"
            ? tr("已保存 Antigravity CLI (Gemini) 引擎配置", "Antigravity CLI (Gemini) engine settings saved")
            : tr("已保存 GPT / Codex CLI 引擎配置", "GPT / Codex CLI engine settings saved"),
      );
      await refreshAiDiagnostics();
    } catch (err) {
      toast.error(getErrorMessage(err), tr("保存 AI 引擎配置失败", "Failed to save AI settings"));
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
        tr("已保存并选用模型 {model}", "Saved and selected model {model}", { model: modelId }),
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
      toast.success(tr("已保存 Zotero 集成配置", "Zotero settings saved"));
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
      toast.success(tr("已清除保存的 Zotero Web API 密钥", "Saved Zotero Web API key cleared"));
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
          tr("成功同步回写 {flushed} 条记录到 Zotero", "Synced {flushed} items to Zotero", {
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
      toast.success(tr("已移除该待回写项", "Removed pending write"));
      window.dispatchEvent(new Event("orion:zotero-updated"));
    } catch (err) {
      toast.error(getErrorMessage(err), tr("取消失败", "Removal failed"));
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
      toast.success(
        tr("已保存研究主题关键词与学术检索配置", "Research keywords and search settings saved"),
      );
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
      toast.success(tr("已清除 NCBI PubMed API Key", "NCBI PubMed API key cleared"));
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
      toast.success(tr("已清除 Semantic Scholar API Key", "Semantic Scholar API key cleared"));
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

  return (
    <div className="mx-auto max-w-[980px] px-6 py-6">
      <div className="flex items-center justify-between">
        <h1
          className="text-[24px] font-semibold tracking-tight"
          style={{ color: "var(--text-primary)" }}
        >
          {tr("设置中心", "Settings")}
        </h1>

        <button
          type="button"
          onClick={() => void loadAll()}
          className="orion-btn-secondary px-3 py-1.5 text-[12.5px]"
        >
          <RefreshCw className={cn("h-3.5 w-3.5", loading && "animate-spin")} />
          {tr("刷新诊断", "Refresh Diagnostics")}
        </button>
      </div>

      <div className="mt-6 space-y-5">
        {/* 1. Personal Profile */}
        <section className="orion-card p-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <User className="h-4 w-4" style={{ color: "var(--accent)" }} />
              <h2 className="text-[15px] font-semibold" style={{ color: "var(--text-primary)" }}>
                {tr("个人科研档案", "Researcher Profile")}
              </h2>
            </div>
            <button
              type="button"
              onClick={() => window.dispatchEvent(new Event("orion:open-onboarding"))}
              className="orion-btn-secondary px-2.5 py-1 text-[12px]"
            >
              <Wand2 className="h-3.5 w-3.5" />
              {tr("重新打开首次引导", "Re-run Setup Wizard")}
            </button>
          </div>
          <div className="mt-4 grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div>
              <label
                className="mb-1.5 block text-[12px] font-medium"
                style={{ color: "var(--text-secondary)" }}
              >
                {tr("用户名 / 科研称呼", "Display Name")}
              </label>
              <input
                type="text"
                value={userName}
                onChange={(e) => setUserName(e.target.value)}
                placeholder={tr("例如：Dr. Lin / Alex Chen", "e.g., Dr. Lin / Alex Chen")}
                className="orion-input w-full px-3 py-2 text-[13px]"
              />
            </div>

            <div>
              <label
                className="mb-1.5 block text-[12px] font-medium"
                style={{ color: "var(--text-secondary)" }}
              >
                {tr("所属机构 / 学院 / 课题组（可选）", "Institution / Lab (optional)")}
              </label>
              <input
                type="text"
                value={userAffiliation}
                onChange={(e) => setUserAffiliation(e.target.value)}
                placeholder={tr(
                  "例如：AI Research Lab / 生命科学学院",
                  "e.g., AI Research Lab / School of Life Sciences",
                )}
                className="orion-input w-full px-3 py-2 text-[13px]"
              />
            </div>
          </div>

          <div className="mt-4 flex justify-end">
            <button
              type="button"
              disabled={savingProfile}
              onClick={() => void handleSaveProfile()}
              className="orion-btn-primary px-4 py-1.5 text-[13px]"
            >
              {savingProfile ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Save className="h-3.5 w-3.5" />
              )}
              {tr("保存个人档案", "Save Profile")}
            </button>
          </div>
        </section>

        {/* 2. Research Lines, Keywords & Academic Search */}
        <section className="orion-card p-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Tag className="h-4 w-4" style={{ color: "var(--accent)" }} />
              <h2 className="text-[15px] font-semibold" style={{ color: "var(--text-primary)" }}>
                {tr("研究线与学术检索配置", "Research Lines & Academic Search")}
              </h2>
            </div>
            <button
              type="button"
              onClick={() => window.dispatchEvent(new Event("orion:open-research-lines"))}
              className="orion-btn-secondary px-3 py-1 text-[12px]"
            >
              <GitBranch className="h-3.5 w-3.5" />
              {tr("管理研究线", "Manage Research Lines")}
            </button>
          </div>

          <div className="mt-4 space-y-4">
            {/* Configured Research Lines Overview / Empty State */}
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
                    {tr(
                      "用于归类灵感、时间线、实验记录与文献巡航",
                      "Organizes ideas, timeline, lab logs, and paper patrol",
                    )}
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
                        "应用不预置默认研究线。添加你的课题方向后，可在灵感库、时间线、实验记录与文献巡航中按研究线协同管理。",
                        "Orion Studio starts clean without preset research lines. Add your own research lines to organize ideas, timeline, lab logs, and paper patrol.",
                      )}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => window.dispatchEvent(new Event("orion:open-research-lines"))}
                    className="orion-btn-primary shrink-0 px-3 py-1.5 text-[12px]"
                  >
                    <Plus className="h-3.5 w-3.5" />
                    {tr("添加研究线", "Add Research Line")}
                  </button>
                </div>
              ) : (
                <div className="mt-2.5 flex flex-wrap gap-1.5">
                  {researchTopics.map((topic) => (
                    <button
                      key={topic.id}
                      type="button"
                      onClick={() => window.dispatchEvent(new Event("orion:open-research-lines"))}
                      className={cn(
                        "inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-[12px] transition-opacity hover:opacity-85",
                        !topic.active && "opacity-60",
                      )}
                      style={{
                        backgroundColor: "var(--bg-canvas)",
                        borderColor: "var(--border-subtle)",
                        color: "var(--text-primary)",
                      }}
                      title={
                        topic.description ||
                        tr("点击管理此研究线", "Click to manage this research line")
                      }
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

            <div>
              <label
                className="mb-1.5 block text-[12px] font-medium"
                style={{ color: "var(--text-secondary)" }}
              >
                {tr("研究主题关键词", "Research Keywords")} (<AnimatedNumber value={keywords.length} />)
              </label>
              <div className="mb-2.5 flex flex-wrap gap-1.5">
                {keywords.map((kw) => (
                  <span
                    key={kw}
                    className="inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-[12.5px]"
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
                      className="hover:opacity-75"
                      style={{ color: "var(--text-muted)" }}
                      aria-label={tr("移除 {kw}", "Remove {kw}", { kw })}
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </span>
                ))}
                {keywords.length === 0 && (
                  <span className="text-[12px]" style={{ color: "var(--text-muted)" }}>
                    {tr(
                      "暂无关键词，可在下方添加您的研究方向关键词",
                      "No keywords yet. Add your research topics below.",
                    )}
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
                  placeholder={tr(
                    "输入中英文研究关键词（如 machine learning, genomics, single-cell），回车添加...",
                    "Enter keywords (e.g., machine learning, genomics, single-cell) and press Enter...",
                  )}
                  className="orion-input flex-1 px-3 py-2 text-[13px]"
                />
                <button
                  type="button"
                  onClick={addKeyword}
                  className="orion-btn-secondary shrink-0 px-3 py-2 text-[12.5px]"
                >
                  <Plus className="h-3.5 w-3.5" />
                  {tr("添加", "Add")}
                </button>
              </div>
            </div>

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
              <div>
                <label
                  className="mb-1.5 block text-[12px] font-medium"
                  style={{ color: "var(--text-secondary)" }}
                >
                  {tr(
                    "OpenAlex / Unpaywall 礼貌邮箱（可选）",
                    "OpenAlex / Unpaywall Email (optional)",
                  )}
                </label>
                <input
                  type="email"
                  value={openalexEmail}
                  onChange={(e) => setOpenalexEmail(e.target.value)}
                  placeholder="your.name@university.edu"
                  className="orion-input w-full px-3 py-2 text-[13px]"
                />
              </div>

              <div>
                <div className="mb-1.5 flex items-center justify-between">
                  <label
                    className="text-[12px] font-medium"
                    style={{ color: "var(--text-secondary)" }}
                  >
                    {tr("NCBI / PubMed API Key（可选）", "NCBI / PubMed API Key (optional)")}
                  </label>
                  {settings?.ncbiApiKeySet && (
                    <div className="flex items-center gap-1.5">
                      <Badge variant="emerald" size="xs">
                        <KeyRound className="h-2.5 w-2.5" />
                        {tr("已设置", "Saved")}
                      </Badge>
                      <button
                        type="button"
                        onClick={() => void handleClearNcbiKey()}
                        className="text-[11px] hover:underline"
                        style={{ color: "var(--danger)" }}
                      >
                        {tr("清除", "Clear")}
                      </button>
                    </div>
                  )}
                </div>
                <input
                  type="password"
                  value={ncbiApiKeyInput}
                  onChange={(e) => setNcbiApiKeyInput(e.target.value)}
                  autoComplete="new-password"
                  placeholder={
                    settings?.ncbiApiKeySet
                      ? tr("已保存（留空保持不变）", "Saved (leave blank to keep)")
                      : tr(
                          "免费无需填写即可使用（填后 10 req/s）",
                          "Optional (raises limit to 10 req/s)",
                        )
                  }
                  className="orion-input w-full px-3 py-2 text-[13px]"
                />
              </div>

              <div>
                <div className="mb-1.5 flex items-center justify-between">
                  <label
                    className="text-[12px] font-medium"
                    style={{ color: "var(--text-secondary)" }}
                  >
                    {tr("Semantic Scholar API Key（可选）", "Semantic Scholar API Key (optional)")}
                  </label>
                  {settings?.semanticScholarApiKeySet && (
                    <div className="flex items-center gap-1.5">
                      <Badge variant="emerald" size="xs">
                        <KeyRound className="h-2.5 w-2.5" />
                        {tr("已设置", "Saved")}
                      </Badge>
                      <button
                        type="button"
                        onClick={() => void handleClearSemanticScholarKey()}
                        className="text-[11px] hover:underline"
                        style={{ color: "var(--danger)" }}
                      >
                        {tr("清除", "Clear")}
                      </button>
                    </div>
                  )}
                </div>
                <input
                  type="password"
                  value={semanticScholarApiKeyInput}
                  onChange={(e) => setSemanticScholarApiKeyInput(e.target.value)}
                  autoComplete="new-password"
                  placeholder={
                    settings?.semanticScholarApiKeySet
                      ? tr("已保存（留空保持不变）", "Saved (leave blank to keep)")
                      : tr("可选免费密钥，避免公共限流", "Optional free key to avoid rate limits")
                  }
                  className="orion-input w-full px-3 py-2 text-[13px]"
                />
              </div>
            </div>
          </div>

          <div className="mt-4 flex justify-end">
            <button
              type="button"
              disabled={savingTopics}
              onClick={() => void handleSaveTopics()}
              className="orion-btn-primary px-4 py-1.5 text-[13px]"
            >
              {savingTopics ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Save className="h-3.5 w-3.5" />
              )}
              {tr("保存学术配置", "Save Academic Settings")}
            </button>
          </div>
        </section>

        {/* 3. Appearance, Language & Navigation */}
        <section className="orion-card p-5">
          <div className="flex items-center gap-2">
            <Sparkles className="h-4 w-4" style={{ color: "var(--accent)" }} />
            <h2 className="text-[15px] font-semibold" style={{ color: "var(--text-primary)" }}>
              {tr("外观、语言与导航", "Appearance & Language")}
            </h2>
          </div>

          {/* Language Selector (Prominent, right beside Theme) */}
          <div
            className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border px-4 py-3.5"
            style={{
              backgroundColor: "var(--bg-elevated)",
              borderColor: "var(--border-subtle)",
            }}
          >
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <Languages className="h-4 w-4 shrink-0" style={{ color: "var(--accent)" }} />
                <span
                  className="text-[13.5px] font-semibold"
                  style={{ color: "var(--text-primary)" }}
                >
                  {tr("界面语言", "Language")}
                </span>
                {languagePref === "auto" && (
                  <Badge variant="accent" size="xs">
                    {tr("当前：{lang}", "Active: {lang}", { lang: systemLangName })}
                  </Badge>
                )}
              </div>
              <p className="mt-0.5 text-[11.5px]" style={{ color: "var(--text-muted)" }}>
                {tr(
                  "即时切换界面与系统托盘语言，无需重启应用",
                  "Updates UI and system tray language immediately without restart",
                )}
              </p>
            </div>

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
                    className="relative cursor-pointer rounded-lg px-3 py-1.5 text-[12px] font-medium whitespace-nowrap transition-colors"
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
          </div>

          {/* Theme Cards */}
          <div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-3">
            {(
              [
                {
                  id: "dark" as ThemePreference,
                  title: tr("深色模式", "Dark"),
                  subtitle: tr("中性纯黑暗色外观", "Neutral dark appearance"),
                  icon: Moon,
                  previewBg: "#101010",
                  previewCard: "#161616",
                  previewAccent: "#2f75c3",
                },
                {
                  id: "light" as ThemePreference,
                  title: tr("浅色模式", "Light"),
                  subtitle: tr("清爽明亮浅色外观", "Clean bright appearance"),
                  icon: Sun,
                  previewBg: "#f5f7fa",
                  previewCard: "#ffffff",
                  previewAccent: "#1677ff",
                },
                {
                  id: "system" as ThemePreference,
                  title: tr("跟随系统", "System"),
                  subtitle: tr("自动匹配操作系统外观", "Matches your OS appearance"),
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
                  className="flex flex-col rounded-xl border p-3.5 text-left transition-all"
                  style={{
                    backgroundColor: active ? "var(--accent-soft)" : "var(--bg-elevated)",
                    borderColor: active ? "var(--accent)" : "var(--border-subtle)",
                  }}
                >
                  <div
                    className="mb-3 flex h-12 w-full items-center gap-2 rounded-lg border p-2"
                    style={{
                      background: opt.previewBg,
                      borderColor: "var(--border-subtle)",
                    }}
                  >
                    <div
                      className="h-full w-3 rounded"
                      style={{ backgroundColor: opt.previewAccent, opacity: 0.85 }}
                    />
                    <div
                      className="h-full flex-1 rounded"
                      style={{ backgroundColor: opt.previewCard, opacity: 0.9 }}
                    />
                  </div>
                  <div className="flex items-center justify-between">
                    <span
                      className="inline-flex items-center gap-1.5 text-[13.5px] font-semibold"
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

          {/* Contrast Control */}
          <div
            className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border px-4 py-3"
            style={{
              backgroundColor: "var(--bg-elevated)",
              borderColor: "var(--border-subtle)",
            }}
          >
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <Contrast className="h-4 w-4 shrink-0" style={{ color: "var(--accent)" }} />
                <span
                  className="text-[13.5px] font-semibold"
                  style={{ color: "var(--text-primary)" }}
                >
                  {tr("对比度", "Contrast")}
                </span>
              </div>
              <p className="mt-0.5 text-[11.5px]" style={{ color: "var(--text-muted)" }}>
                {tr("提升边框与文本对比度", "Higher border and text contrast")}
              </p>
            </div>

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
                    className="relative cursor-pointer rounded-lg px-3.5 py-1.5 text-[12px] font-medium whitespace-nowrap transition-colors"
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
          </div>

          <div
            className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border px-4 py-3"
            style={{ borderColor: "var(--border-subtle)" }}
          >
            <div>
              <div className="text-[13px] font-medium" style={{ color: "var(--text-primary)" }}>
                {tr("左侧导航排序", "Sidebar Navigation Order")}
              </div>
              <p className="mt-0.5 text-[11.5px]" style={{ color: "var(--text-muted)" }}>
                {tr(
                  "在左侧导航栏直接上下拖动调整模块顺序",
                  "Drag items vertically in the sidebar to reorder modules",
                )}
              </p>
            </div>
            <button
              type="button"
              onClick={() => {
                window.dispatchEvent(new Event("orion:nav-order-reset"));
                toast.success(tr("已恢复默认导航顺序", "Navigation order reset to default"));
              }}
              className="orion-btn-secondary px-3 py-1.5 text-[12px]"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              {tr("恢复默认顺序", "Reset Order")}
            </button>
          </div>
        </section>

        {/* 4. Multi AI Provider Engine (GPT / Codex CLI vs Antigravity CLI Gemini vs Custom OpenAI-Compatible API) */}
        <section className="orion-card p-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              {aiProviderMode === "custom_api" ? (
                <Globe className="h-4 w-4" style={{ color: "var(--purple)" }} />
              ) : aiProviderMode === "antigravity_cli" ? (
                <Sparkles className="h-4 w-4" style={{ color: "var(--emerald)" }} />
              ) : (
                <Terminal className="h-4 w-4" style={{ color: "var(--accent)" }} />
              )}
              <h2 className="text-[15px] font-semibold" style={{ color: "var(--text-primary)" }}>
                {tr("AI 推理引擎配置", "AI Engine")}
              </h2>
              {aiStatus && (
                <Badge variant={aiStatus.ready ? "emerald" : "amber"} size="xs" dot>
                  {aiStatus.ready ? tr("已就绪", "Ready") : tr("待配置", "Setup Required")}
                </Badge>
              )}
            </div>

            <button
              type="button"
              onClick={() => void refreshAiDiagnostics()}
              disabled={checkingAi}
              className="orion-btn-secondary px-2.5 py-1 text-[12px]"
            >
              <RefreshCw className={cn("h-3.5 w-3.5", checkingAi && "animate-spin")} />
              {tr("健康检查", "Health Check")}
            </button>
          </div>

          {/* Segmented Provider Switcher (3 Engines) */}
          <div
            className="mt-4 grid grid-cols-1 gap-2 rounded-xl border p-1 sm:grid-cols-3"
            style={{
              backgroundColor: "var(--bg-canvas)",
              borderColor: "var(--border-subtle)",
            }}
          >
            <button
              type="button"
              data-ripple="true"
              onClick={() => setAiProviderMode("codex_cli")}
              className="relative flex items-center justify-center gap-2 rounded-lg px-3 py-2 text-[12.5px] font-medium transition-colors"
              style={{
                color:
                  aiProviderMode === "codex_cli" ? "var(--accent)" : "var(--text-secondary)",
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
              <Terminal className="relative z-10 h-4 w-4 shrink-0" />
              <span className="relative z-10 truncate">
                {tr("GPT (Codex CLI)", "GPT (Codex CLI)")}
              </span>
            </button>

            <button
              type="button"
              data-ripple="true"
              onClick={() => setAiProviderMode("antigravity_cli")}
              className="relative flex items-center justify-center gap-2 rounded-lg px-3 py-2 text-[12.5px] font-medium transition-colors"
              style={{
                color:
                  aiProviderMode === "antigravity_cli"
                    ? "var(--emerald)"
                    : "var(--text-secondary)",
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
              <Sparkles className="relative z-10 h-4 w-4 shrink-0" />
              <span className="relative z-10 truncate">
                {tr("Gemini (Google 登录)", "Gemini (Google Login)")}
              </span>
            </button>

            <button
              type="button"
              data-ripple="true"
              onClick={() => setAiProviderMode("custom_api")}
              className="relative flex items-center justify-center gap-2 rounded-lg px-3 py-2 text-[12.5px] font-medium transition-colors"
              style={{
                color:
                  aiProviderMode === "custom_api" ? "var(--purple)" : "var(--text-secondary)",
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
              <Globe className="relative z-10 h-4 w-4 shrink-0" />
              <span className="relative z-10 truncate">
                {tr("自定义 API (OpenAI)", "Custom API (OpenAI)")}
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
                transition={{ duration: 0.18, ease: ORION_EASE_OUT_EXPO }}
                className="mt-4 space-y-4"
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
                  <div>
                    <label
                      className="mb-1.5 block text-[12px] font-medium"
                      style={{ color: "var(--text-secondary)" }}
                    >
                      {tr("默认 GPT 模型", "Default GPT Model")}
                    </label>
                    <AiModelSelector
                      variant="field"
                      provider="codex_cli"
                      allowProviderSwitch={false}
                      value={codexModel}
                      onChange={setCodexModel}
                      placeholder={tr("选择 GPT 模型...", "Select GPT model...")}
                    />
                  </div>

                  <div>
                    <label
                      className="mb-1.5 block text-[12px] font-medium"
                      style={{ color: "var(--text-secondary)" }}
                    >
                      {tr("默认推理强度 (Reasoning Effort)", "Default Reasoning Effort")}
                    </label>
                    <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-4">
                      {EFFORT_OPTIONS.map((opt) => {
                        const active = codexEffort === opt.value;
                        return (
                          <button
                            key={opt.value}
                            type="button"
                            data-ripple="true"
                            onClick={() => setCodexEffort(opt.value)}
                            title={tr(opt.descZh, opt.descEn)}
                            className="relative rounded-lg border px-2 py-2 text-center text-[12px] font-medium transition-colors"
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
                  </div>
                </div>

                <div>
                  <label
                    className="mb-1.5 block text-[12px] font-medium"
                    style={{ color: "var(--text-secondary)" }}
                  >
                    {tr(
                      "Codex CLI 可执行文件路径（留空则自动检测 PATH 与全局 npm）",
                      "Codex CLI Executable Path (leave blank to auto-detect PATH & global npm)",
                    )}
                  </label>
                  <div className="flex gap-2">
                    <input
                      type="text"
                      value={codexPath}
                      onChange={(e) => setCodexPath(e.target.value)}
                      placeholder={tr("自动检测本机 codex 可执行文件", "Auto-detect local codex binary")}
                      className="orion-input flex-1 px-3 py-2 font-mono text-[12.5px]"
                    />
                    <button
                      type="button"
                      onClick={() => void handlePickCodexBinary()}
                      className="orion-btn-secondary shrink-0 px-3 py-2 text-[12.5px]"
                    >
                      <FolderOpen className="h-3.5 w-3.5" />
                      {tr("浏览...", "Browse...")}
                    </button>
                  </div>
                </div>

                <div
                  className="flex items-center justify-between rounded-xl border p-3.5"
                  style={{ borderColor: "var(--border-subtle)" }}
                >
                  <div>
                    <div className="text-[13px] font-medium" style={{ color: "var(--text-primary)" }}>
                      {tr("允许启用用户自配 Codex MCP 工具（可选）", "Enable custom Codex MCP tools (optional)")}
                    </div>
                    <p className="mt-0.5 text-[11.5px]" style={{ color: "var(--text-muted)" }}>
                      {tr(
                        "学术搜索与引用导出已内置，默认关闭即可",
                        "Academic search and citation export are built in; keep disabled unless needed",
                      )}
                    </p>
                  </div>
                  <label className="relative inline-flex cursor-pointer items-center">
                    <input
                      type="checkbox"
                      checked={codexUseMcp}
                      onChange={(e) => setCodexUseMcp(e.target.checked)}
                      className="peer sr-only"
                    />
                    <div
                      className="h-5 w-9 rounded-full transition-colors"
                      style={{
                        backgroundColor: codexUseMcp ? "var(--accent)" : "var(--border-strong)",
                      }}
                    />
                    <span
                      className={cn(
                        "pointer-events-none absolute left-0.5 h-4 w-4 rounded-full bg-white transition-transform",
                        codexUseMcp && "translate-x-4",
                      )}
                    />
                  </label>
                </div>
              </motion.div>
            ) : aiProviderMode === "antigravity_cli" ? (
              /* Mode B: Antigravity CLI (Google Account Login -> Gemini Models) */
              <motion.div
                key="settings-provider-agy"
                initial={{ opacity: 0, y: 6 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -4 }}
                transition={{ duration: 0.18, ease: ORION_EASE_OUT_EXPO }}
                className="mt-4 space-y-4"
              >
                {/* Antigravity CLI Status & Login Card */}
                <div
                  className="rounded-xl border p-4"
                  style={{
                    backgroundColor: "var(--bg-elevated)",
                    borderColor: agyStatus?.authenticated
                      ? "var(--emerald-border)"
                      : "var(--border-subtle)",
                  }}
                >
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0 flex-1 space-y-1.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <span
                          className="text-[13.5px] font-semibold"
                          style={{ color: "var(--text-primary)" }}
                        >
                          {tr("Google Antigravity CLI (agy)", "Google Antigravity CLI (agy)")}
                        </span>
                        {agyStatus?.binaryExists ? (
                          <Badge variant="accent" size="xs" className="font-mono">
                            {agyStatus.version ? `v${agyStatus.version}` : tr("已安装", "Installed")}
                          </Badge>
                        ) : (
                          <Badge variant="amber" size="xs">
                            {tr("未检测到 agy", "agy Not Found")}
                          </Badge>
                        )}
                        <Badge
                          variant={agyStatus?.authenticated ? "emerald" : "amber"}
                          size="xs"
                          dot
                        >
                          {agyStatus?.authenticated
                            ? tr("已登录 Google", "Google Signed In")
                            : tr("未登录 Google", "Not Signed In")}
                        </Badge>
                        {agyStatus && agyStatus.modelsCount > 0 && (
                          <Badge variant="muted" size="xs">
                            {tr("{count} 个可用模型", "{count} models", {
                              count: agyStatus.modelsCount,
                            })}
                          </Badge>
                        )}
                      </div>
                      <p className="text-[12px]" style={{ color: "var(--text-secondary)" }}>
                        {agyStatus?.authSummary ||
                          tr(
                            "通过本机官方 Antigravity CLI 登录个人 Google 账号，无需手填 API Key 即可使用 Gemini 系列模型。",
                            "Sign in with your personal Google account via the official Antigravity CLI to use Gemini models without manual API keys.",
                          )}
                      </p>
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        disabled={launchingAgyLogin}
                        onClick={() => void handleLaunchAgyLogin()}
                        className="orion-btn-primary px-3 py-1.5 text-[12px]"
                      >
                        {launchingAgyLogin ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <KeyRound className="h-3.5 w-3.5" />
                        )}
                        {tr("打开终端登录 Google", "Sign In with Google")}
                      </button>
                      <button
                        type="button"
                        disabled={checkingAgy}
                        onClick={() => void refreshAgyDiagnostics(true)}
                        className="orion-btn-secondary px-2.5 py-1.5 text-[12px]"
                      >
                        <RefreshCw className={cn("h-3.5 w-3.5", checkingAgy && "animate-spin")} />
                        {tr("刷新模型与登录态", "Refresh Models & Status")}
                      </button>
                    </div>
                  </div>

                  {!agyStatus?.binaryExists && (
                    <div
                      className="mt-3 flex items-start gap-2 rounded-lg border px-3 py-2 text-[11.5px]"
                      style={{
                        backgroundColor: "var(--amber-soft)",
                        borderColor: "var(--amber-border)",
                        color: "var(--amber)",
                      }}
                    >
                      <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                      <span>
                        {tr(
                          "未检测到本机 agy 可执行文件。请先安装 Google Antigravity CLI（默认路径 ~/.gemini/bin/agy 或 PATH），或在下方手动指定路径；也可切换到「自定义 API」使用 Google Gemini AI Studio API Key。",
                          "Antigravity CLI (agy) was not detected. Install Google Antigravity CLI (default: ~/.gemini/bin/agy or PATH), pick its path below, or switch to Custom API to use a Google Gemini API key.",
                        )}
                      </span>
                    </div>
                  )}
                </div>

                <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                  <div>
                    <label
                      className="mb-1.5 block text-[12px] font-medium"
                      style={{ color: "var(--text-secondary)" }}
                    >
                      {tr("默认 Gemini 模型", "Default Gemini Model")}
                    </label>
                    <AiModelSelector
                      variant="field"
                      provider="antigravity_cli"
                      allowProviderSwitch={false}
                      value={agyModel}
                      onChange={setAgyModel}
                      placeholder={tr("选择 Gemini 模型...", "Select Gemini model...")}
                    />
                  </div>

                  <div>
                    <label
                      className="mb-1.5 block text-[12px] font-medium"
                      style={{ color: "var(--text-secondary)" }}
                    >
                      {tr("默认推理强度 (Reasoning Effort)", "Default Reasoning Effort")}
                    </label>
                    <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-4">
                      {EFFORT_OPTIONS.map((opt) => {
                        const active = codexEffort === opt.value;
                        return (
                          <button
                            key={opt.value}
                            type="button"
                            data-ripple="true"
                            onClick={() => setCodexEffort(opt.value)}
                            title={tr(opt.descZh, opt.descEn)}
                            className="relative rounded-lg border px-2 py-2 text-center text-[12px] font-medium transition-colors"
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
                  </div>
                </div>

                <div>
                  <label
                    className="mb-1.5 block text-[12px] font-medium"
                    style={{ color: "var(--text-secondary)" }}
                  >
                    {tr(
                      "Antigravity CLI (agy) 路径（留空则自动检测 PATH 与 ~/.gemini/bin/agy）",
                      "Antigravity CLI (agy) Path (leave blank to auto-detect PATH & ~/.gemini/bin/agy)",
                    )}
                  </label>
                  <div className="flex gap-2">
                    <input
                      type="text"
                      value={agyPath}
                      onChange={(e) => setAgyPath(e.target.value)}
                      placeholder={tr(
                        "自动检测本机 agy 可执行文件",
                        "Auto-detect local agy binary",
                      )}
                      className="orion-input flex-1 px-3 py-2 font-mono text-[12.5px]"
                    />
                    <button
                      type="button"
                      onClick={() => void handlePickAgyBinary()}
                      className="orion-btn-secondary shrink-0 px-3 py-2 text-[12.5px]"
                    >
                      <FolderOpen className="h-3.5 w-3.5" />
                      {tr("浏览...", "Browse...")}
                    </button>
                  </div>
                </div>

                <div
                  className="flex items-start gap-2 rounded-xl border px-3.5 py-2.5 text-[11.5px] leading-relaxed"
                  style={{
                    backgroundColor: "var(--bg-elevated)",
                    borderColor: "var(--border-subtle)",
                    color: "var(--text-muted)",
                  }}
                >
                  <CheckCircle2
                    className="mt-0.5 h-3.5 w-3.5 shrink-0"
                    style={{ color: "var(--emerald)" }}
                  />
                  <span>
                    {tr(
                      "使用官方未修改的 agy 无头流式子进程（不读取任何 OAuth 令牌），单次冷启动约 3–4 秒。若需在 Zotero 伴读中分析截图图片，请临时切换为 Codex CLI 或支持视觉的自定义 API。",
                      "Runs the official unmodified agy CLI in headless streaming mode (never reads OAuth tokens directly; ~3–4s cold start). For PDF screenshot vision in Zotero Reader, switch to Codex CLI or a vision-capable Custom API.",
                    )}
                  </span>
                </div>
              </motion.div>
            ) : (
              /* Mode C: Custom OpenAI-Compatible API */
              <motion.div
                key="settings-provider-custom"
                initial={{ opacity: 0, y: 6 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -4 }}
                transition={{ duration: 0.18, ease: ORION_EASE_OUT_EXPO }}
                className="mt-4"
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

          <div className="mt-4 flex justify-end">
            <button
              type="button"
              disabled={savingAi}
              onClick={() => void handleSaveAiProvider()}
              className="orion-btn-primary px-4 py-1.5 text-[13px]"
            >
              {savingAi ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Save className="h-3.5 w-3.5" />
              )}
              {aiProviderMode === "custom_api"
                ? tr("保存并启用自定义 API", "Save & Enable Custom API")
                : aiProviderMode === "antigravity_cli"
                  ? tr("保存并启用 Gemini (Antigravity)", "Save & Enable Gemini (Antigravity)")
                  : tr("保存并启用 GPT / Codex", "Save & Enable GPT / Codex")}
            </button>
          </div>
        </section>

        {/* 5. Desktop Startup, Window & System Tray Behavior */}
        <section className="orion-card p-5">
          <div className="flex items-center gap-2">
            <AppWindow className="h-4 w-4" style={{ color: "var(--accent)" }} />
            <h2 className="text-[15px] font-semibold" style={{ color: "var(--text-primary)" }}>
              {tr("启动、窗口与系统托盘行为", "Startup, Window & System Tray")}
            </h2>
          </div>

          <div className="mt-3.5 space-y-2.5">
            <div
              className="flex flex-wrap items-center justify-between gap-3 rounded-xl border p-4"
              style={{ borderColor: "var(--border-subtle)" }}
            >
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span
                    className="text-[13px] font-semibold"
                    style={{ color: "var(--text-primary)" }}
                  >
                    {tr("开机自启", "Launch at Startup")}
                  </span>
                  <Badge variant={autoStart ? "emerald" : "muted"} size="xs">
                    {autoStart ? tr("已开启", "Enabled") : tr("已关闭", "Disabled")}
                  </Badge>
                  {savingAutoStart && (
                    <Loader2
                      className="h-3.5 w-3.5 animate-spin"
                      style={{ color: "var(--text-muted)" }}
                    />
                  )}
                </div>
                <p className="mt-0.5 text-[11.5px]" style={{ color: "var(--text-muted)" }}>
                  {tr(
                    "登录系统时自动启动 Orion Studio（支持 Windows / macOS，默认关闭）",
                    "Automatically start Orion Studio on system sign-in (Windows / macOS, off by default)",
                  )}
                </p>
              </div>
              <label
                className={cn(
                  "relative inline-flex items-center",
                  savingAutoStart ? "cursor-not-allowed opacity-60" : "cursor-pointer",
                )}
              >
                <input
                  type="checkbox"
                  disabled={savingAutoStart}
                  checked={autoStart}
                  onChange={(e) => void handleToggleAutoStart(e.target.checked)}
                  aria-label={tr("开机自启", "Launch at Startup")}
                  className="peer sr-only"
                />
                <div
                  className="h-5 w-9 rounded-full transition-colors"
                  style={{
                    backgroundColor: autoStart ? "var(--accent)" : "var(--border-strong)",
                  }}
                />
                <span
                  className={cn(
                    "pointer-events-none absolute left-0.5 h-4 w-4 rounded-full bg-white transition-transform",
                    autoStart && "translate-x-4",
                  )}
                />
              </label>
            </div>

            <div
              className="flex flex-wrap items-center justify-between gap-3 rounded-xl border p-4"
              style={{ borderColor: "var(--border-subtle)" }}
            >
              <div className="min-w-0 flex-1">
                <div className="text-[13px] font-semibold" style={{ color: "var(--text-primary)" }}>
                  {tr("关闭窗口时最小化到系统托盘", "Minimize to system tray on close")}
                </div>
                <p className="mt-0.5 text-[11.5px]" style={{ color: "var(--text-muted)" }}>
                  {tr(
                    "关闭按钮隐藏窗口至托盘，点击托盘图标恢复",
                    "Hide the window to the tray instead of quitting; click the tray icon to restore",
                  )}
                </p>
              </div>
              <label className="relative inline-flex cursor-pointer items-center">
                <input
                  type="checkbox"
                  disabled={savingTray}
                  checked={closeToTray}
                  onChange={(e) => void handleToggleCloseToTray(e.target.checked)}
                  aria-label={tr("关闭窗口时最小化到系统托盘", "Minimize to system tray on close")}
                  className="peer sr-only"
                />
                <div
                  className="h-5 w-9 rounded-full transition-colors"
                  style={{
                    backgroundColor: closeToTray ? "var(--accent)" : "var(--border-strong)",
                  }}
                />
                <span
                  className={cn(
                    "pointer-events-none absolute left-0.5 h-4 w-4 rounded-full bg-white transition-transform",
                    closeToTray && "translate-x-4",
                  )}
                />
              </label>
            </div>
          </div>

          <div className="mt-3.5 flex items-center justify-end">
            <button
              type="button"
              onClick={() => void handleQuitApp()}
              className="orion-btn-danger shrink-0 px-3.5 py-1.5 text-[12.5px]"
            >
              <Power className="h-3.5 w-3.5" />
              {tr("彻底退出", "Quit Orion Studio")}
            </button>
          </div>
        </section>

        {/* 6. Zotero Local Integration & Safe Write-Back */}
        <section className="orion-card p-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <BookOpen className="h-4 w-4" style={{ color: "var(--accent)" }} />
              <h2 className="text-[15px] font-semibold" style={{ color: "var(--text-primary)" }}>
                {tr("Zotero 本地集成与安全回写", "Zotero Integration & Safe Write-Back")}
              </h2>
            </div>
            <button
              type="button"
              onClick={() => void refreshZoteroDiagnostics()}
              disabled={checkingZotero}
              className="orion-btn-secondary px-2.5 py-1 text-[12px]"
            >
              <RefreshCw className={cn("h-3.5 w-3.5", checkingZotero && "animate-spin")} />
              {tr("重新诊断", "Re-check")}
            </button>
          </div>

          {zoteroStatus && (
            <div
              className="mt-3.5 grid grid-cols-2 gap-2.5 rounded-xl p-3.5 sm:grid-cols-4"
              style={{
                backgroundColor: "var(--bg-elevated)",
                border: "1px solid var(--border-subtle)",
              }}
            >
              <div>
                <div className="text-[11px]" style={{ color: "var(--text-muted)" }}>
                  {tr("数据库状态", "Database")}
                </div>
                <div className="mt-1 flex items-center gap-1.5 text-[13px] font-medium">
                  {zoteroStatus.dbExists ? (
                    <>
                      <CheckCircle2 className="h-3.5 w-3.5" style={{ color: "var(--emerald)" }} />
                      <span>{tr("已找到 zotero.sqlite", "zotero.sqlite found")}</span>
                    </>
                  ) : (
                    <>
                      <AlertCircle className="h-3.5 w-3.5" style={{ color: "var(--danger)" }} />
                      <span>{tr("未找到数据库", "Database not found")}</span>
                    </>
                  )}
                </div>
              </div>

              <div>
                <div className="text-[11px]" style={{ color: "var(--text-muted)" }}>
                  {tr("文献库规模", "Library Size")}
                </div>
                <div className="mt-1 tabular-nums text-[13px] font-medium">
                  <AnimatedNumber value={zoteroStatus.totalItems} />
                  {tr(" 篇 · ", " items · ")}
                  <AnimatedNumber value={zoteroStatus.totalCollections} />
                  {tr(" 个分类", " collections")}
                </div>
              </div>

              <div>
                <div className="text-[11px]" style={{ color: "var(--text-muted)" }}>
                  {tr("客户端运行状态", "Zotero Client")}
                </div>
                <div className="mt-1 flex items-center gap-1.5 text-[13px] font-medium">
                  <Badge variant={zoteroStatus.zoteroRunning ? "amber" : "emerald"} size="xs" dot>
                    {zoteroStatus.zoteroRunning
                      ? tr("Zotero 运行中", "Running")
                      : tr("Zotero 未运行", "Closed")}
                  </Badge>
                </div>
              </div>

              <div>
                <div className="text-[11px]" style={{ color: "var(--text-muted)" }}>
                  {tr("当前写入模式", "Write Mode")}
                </div>
                <div className="mt-1 text-[12.5px] font-medium" style={{ color: "var(--accent)" }}>
                  {tr(
                    WRITE_MODE_LABEL[zoteroStatus.writeMode][0],
                    WRITE_MODE_LABEL[zoteroStatus.writeMode][1],
                  )}
                </div>
              </div>
            </div>
          )}

          {/* Directory Picker */}
          <div className="mt-4">
            <label
              className="mb-1.5 block text-[12px] font-medium"
              style={{ color: "var(--text-secondary)" }}
            >
              {tr(
                "Zotero 本地数据目录（包含 zotero.sqlite 与 storage/）",
                "Zotero Data Directory (containing zotero.sqlite and storage/)",
              )}
            </label>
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
                className="orion-input flex-1 px-3 py-2 font-mono text-[12.5px]"
              />
              <button
                type="button"
                onClick={() => void handlePickZoteroDir()}
                className="orion-btn-secondary shrink-0 px-3 py-2 text-[12.5px]"
              >
                <FolderOpen className="h-3.5 w-3.5" />
                {tr("选择目录", "Choose Folder")}
              </button>
            </div>
          </div>

          {/* Pending Write-Back Queue Panel */}
          <div
            className="mt-4 rounded-xl p-4"
            style={{
              backgroundColor: "var(--bg-elevated)",
              border: "1px solid var(--border-subtle)",
            }}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <div className="flex items-center gap-2 text-[13.5px] font-semibold">
                  <span>{tr("Zotero 待回写队列", "Pending Zotero Write-Back Queue")}</span>
                  <Badge
                    variant={pendingWrites.length > 0 ? "amber" : "emerald"}
                    size="xs"
                    className="tabular-nums"
                  >
                    <AnimatedNumber value={pendingWrites.length} />
                    {tr(" 条待同步", " pending")}
                  </Badge>
                </div>
                <p className="mt-0.5 text-[12px]" style={{ color: "var(--text-muted)" }}>
                  {tr(
                    "Zotero 运行时变更暂存于此，关闭 Zotero 后同步写回（写前自动备份）",
                    "Changes made while Zotero is open are queued here and synced safely after Zotero closes (with automatic backup)",
                  )}
                </p>
              </div>
              <button
                type="button"
                disabled={flushing || pendingWrites.length === 0}
                onClick={() => void handleFlushPending()}
                className="orion-btn-primary px-3.5 py-1.5 text-[12.5px]"
              >
                {flushing ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <UploadCloud className="h-3.5 w-3.5" />
                )}
                {tr("立即同步回 Zotero", "Sync to Zotero Now")}
              </button>
            </div>

            {lastFlushResult && (
              <div
                className="mt-3 rounded-lg px-3 py-2 text-[12px]"
                style={{
                  backgroundColor:
                    lastFlushResult.writeModeUsed === "blocked" || lastFlushResult.failed > 0
                      ? "var(--amber-soft)"
                      : "var(--emerald-soft)",
                  color:
                    lastFlushResult.writeModeUsed === "blocked" || lastFlushResult.failed > 0
                      ? "var(--amber)"
                      : "var(--emerald)",
                }}
              >
                {lastFlushResult.writeModeUsed === "blocked"
                  ? tr(
                      "已安全暂停回写：{reason}",
                      "Write-back paused safely: {reason}",
                      { reason: formatBlockedFlushReason(lastFlushResult, tr) },
                    )
                  : `${tr(
                      "回写完成：成功 {flushed} 条，失败 {failed} 条，剩余 {remaining} 条",
                      "Sync complete: {flushed} synced, {failed} failed, {remaining} remaining",
                      {
                        flushed: lastFlushResult.flushed,
                        failed: lastFlushResult.failed,
                        remaining: lastFlushResult.remaining,
                      },
                    )}${
                      lastFlushResult.backupPath
                        ? tr("（已自动备份至 {path}）", " (backup saved to {path})", {
                            path: lastFlushResult.backupPath,
                          })
                        : ""
                    }`}
              </div>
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
                            ? tr("PDF 批注", "PDF Annotation")
                            : tr("文献笔记", "Item Note")}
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
                      title={tr("取消此待回写项", "Remove queued write")}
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
            className="mt-4 rounded-xl border p-4"
            style={{ borderColor: "var(--border-subtle)" }}
          >
            <div className="flex items-center justify-between">
              <div>
                <div className="text-[13px] font-semibold" style={{ color: "var(--text-primary)" }}>
                  {tr("Zotero Web API v3（可选）", "Zotero Web API v3 (Optional)")}
                </div>
                <p className="mt-0.5 text-[11.5px]" style={{ color: "var(--text-muted)" }}>
                  {tr(
                    "开启后经官方 API 实时同步批注与笔记",
                    "Sync annotations and notes live through the official Zotero API",
                  )}
                </p>
              </div>
              <label className="relative inline-flex cursor-pointer items-center">
                <input
                  type="checkbox"
                  checked={zoteroWebApiEnabled}
                  onChange={(e) => setZoteroWebApiEnabled(e.target.checked)}
                  className="peer sr-only"
                />
                <div
                  className="h-5 w-9 rounded-full transition-colors peer-checked:bg-[var(--accent)]"
                  style={{
                    backgroundColor: zoteroWebApiEnabled ? "var(--accent)" : "var(--border-strong)",
                  }}
                />
                <span
                  className={cn(
                    "pointer-events-none absolute left-0.5 h-4 w-4 rounded-full bg-white transition-transform",
                    zoteroWebApiEnabled && "translate-x-4",
                  )}
                />
              </label>
            </div>

            <MotionCollapse open={zoteroWebApiEnabled}>
              <div className="mt-3.5 grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div>
                  <label
                    className="mb-1 block text-[12px] font-medium"
                    style={{ color: "var(--text-secondary)" }}
                  >
                    Zotero User ID
                  </label>
                  <input
                    type="text"
                    value={zoteroUserId}
                    onChange={(e) => setZoteroUserId(e.target.value)}
                    placeholder={tr(
                      "数字 User ID（在 zotero.org/settings/keys 查看）",
                      "Numeric User ID (see zotero.org/settings/keys)",
                    )}
                    className="orion-input w-full px-3 py-1.5 text-[12.5px]"
                  />
                </div>

                <div>
                  <div className="mb-1 flex items-center justify-between">
                    <label
                      className="text-[12px] font-medium"
                      style={{ color: "var(--text-secondary)" }}
                    >
                      {tr("API Key（只写不回显）", "API Key (write-only)")}
                    </label>
                    {settings?.zoteroApiKeySet && (
                      <div className="flex items-center gap-1.5">
                        <Badge variant="emerald" size="xs">
                          <KeyRound className="h-2.5 w-2.5" />
                          {tr("已安全设置", "Saved")}
                        </Badge>
                        <button
                          type="button"
                          onClick={() => void handleClearApiKey()}
                          className="text-[11px] hover:underline"
                          style={{ color: "var(--danger)" }}
                        >
                          {tr("清除", "Clear")}
                        </button>
                      </div>
                    )}
                  </div>
                  <input
                    type="password"
                    value={zoteroApiKeyInput}
                    onChange={(e) => setZoteroApiKeyInput(e.target.value)}
                    autoComplete="new-password"
                    placeholder={
                      settings?.zoteroApiKeySet
                        ? tr("已保存密钥（留空保持不变，输入将覆盖）", "Saved securely (leave blank to keep)")
                        : tr("粘贴具有写入权限的 Zotero API Key", "Paste a Zotero API key with write access")
                    }
                    className="orion-input w-full px-3 py-1.5 text-[12.5px]"
                  />
                </div>
              </div>
            </MotionCollapse>
          </div>

          <div className="mt-4 flex justify-end">
            <button
              type="button"
              disabled={savingZotero}
              onClick={() => void handleSaveZotero()}
              className="orion-btn-primary px-4 py-1.5 text-[13px]"
            >
              {savingZotero ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Save className="h-3.5 w-3.5" />
              )}
              {tr("保存 Zotero 配置", "Save Zotero Settings")}
            </button>
          </div>
        </section>

        {/* 7. Google Drive Cross-Platform Cloud Sync */}
        <GoogleDriveSyncPanel onSynced={() => void loadAll()} />
      </div>
    </div>
  );
}
