import { useCallback, useEffect, useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import {
  AlertCircle,
  AppWindow,
  BookOpen,
  CheckCircle2,
  FolderOpen,
  GitBranch,
  Globe,
  KeyRound,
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
  AiProviderMode,
  AiProviderStatus,
  AppSettings,
  CodexStatus,
  ReasoningEffort,
  ZoteroFlushResult,
  ZoteroPendingWrite,
  ZoteroStatus,
} from "../types/orion";
import {
  aiGetStatus,
  appQuit,
  isTauriRuntime,
  pickDirectory,
  pickFile,
  settingsGetAll,
  settingsUpdate,
  zoteroDeletePendingWrite,
  zoteroFlushPendingWrites,
  zoteroGetStatus,
  zoteroListPendingWrites,
} from "../lib/tauri";
import {
  Badge,
  type PageProps,
  cn,
  formatShortDateTime,
  getErrorMessage,
} from "../components/SharedUi";
import { AiModelSelector } from "../components/AiModelSelector";
import { CodexLoginPanel } from "../components/CodexLoginPanel";
import { CustomApiConfigPanel } from "../components/CustomApiConfigPanel";
import {
  ActivePill,
  AnimatedNumber,
  MotionCollapse,
  ORION_EASE_OUT_EXPO,
  ORION_SPRING_PILL,
} from "../components/Motion";
import { useTheme, type ThemePreference } from "../components/ThemeContext";
import { useToast } from "../components/ToastContext";

const EFFORT_OPTIONS: Array<{ value: ReasoningEffort; label: string; desc: string }> = [
  { value: "low", label: "低 (Low)", desc: "快速响应" },
  { value: "medium", label: "中 (Medium)", desc: "默认推荐" },
  { value: "high", label: "高 (High)", desc: "深度推理" },
  { value: "xhigh", label: "极高 (XHigh)", desc: "复杂科研分析" },
];

const WRITE_MODE_LABEL: Record<ZoteroStatus["writeMode"], string> = {
  direct_sqlite: "直接写入本地 SQLite",
  web_api: "Zotero Web API v3 实时回写",
  queued: "安全离线回写队列（Zotero 运行中）",
};

const BLOCKED_REASON_LABEL: Record<string, string> = {
  zotero_running: "检测到 Zotero Desktop 正在运行，请先完全退出 Zotero 后再同步回写。",
  sqlite_locked: "Zotero 数据库当前被其他进程锁定，请关闭 Zotero 后稍后重试。",
  db_missing: "未找到本地 zotero.sqlite 数据库文件，请先检查 Zotero 数据目录配置。",
};

function formatBlockedFlushReason(res: ZoteroFlushResult): string {
  const firstErr = res.errors?.[0]?.trim();
  if (firstErr) return firstErr;
  if (res.blockedReason && BLOCKED_REASON_LABEL[res.blockedReason]) {
    return BLOCKED_REASON_LABEL[res.blockedReason];
  }
  return res.blockedReason || "检测到 Zotero 正在运行，请先关闭 Zotero Desktop 后再同步。";
}

export default function SettingsPage(_props: PageProps) {
  const { theme, setTheme } = useTheme();
  const toast = useToast();

  const [loading, setLoading] = useState(true);
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [zoteroStatus, setZoteroStatus] = useState<ZoteroStatus | null>(null);
  const [aiStatus, setAiStatus] = useState<AiProviderStatus | null>(null);
  const [codexStatus, setCodexStatus] = useState<CodexStatus | null>(null);
  const [pendingWrites, setPendingWrites] = useState<ZoteroPendingWrite[]>([]);

  // Personal Profile & Desktop Tray drafts
  const [userName, setUserName] = useState("");
  const [userAffiliation, setUserAffiliation] = useState("");
  const [savingProfile, setSavingProfile] = useState(false);

  const [closeToTray, setCloseToTray] = useState(true);
  const [savingTray, setSavingTray] = useState(false);

  // Dual AI Provider drafts
  const [aiProviderMode, setAiProviderMode] = useState<AiProviderMode>("codex_cli");

  // Codex CLI (GPT) drafts
  const [codexPath, setCodexPath] = useState("");
  const [codexModel, setCodexModel] = useState("");
  const [codexEffort, setCodexEffort] = useState<ReasoningEffort>("medium");
  const [codexUseMcp, setCodexUseMcp] = useState(false);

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
    setZoteroDir(s.zoteroDir);
    setZoteroWebApiEnabled(s.zoteroWebApiEnabled);
    setZoteroUserId(s.zoteroUserId);
    setAiProviderMode(s.aiProviderMode === "custom_api" ? "custom_api" : "codex_cli");
    setCodexPath(s.codexPath);
    setCodexModel(s.codexModel || "");
    setCodexEffort(s.codexEffort);
    setCodexUseMcp(s.codexUseMcp);
    setCustomApiBaseUrl(s.customApiBaseUrl ?? "");
    setCustomApiModel(s.customApiModel ?? "");
    setCustomApiSavedModels(s.customApiSavedModels ?? []);
    setKeywords(s.researchTopicsKeywords);
    setOpenalexEmail(s.openalexEmail);
  };

  const loadAll = useCallback(async () => {
    if (!isTauriRuntime()) {
      setLoading(false);
      return;
    }
    setLoading(true);
    const [sRes, zRes, aiRes, pRes] = await Promise.allSettled([
      settingsGetAll(),
      zoteroGetStatus(),
      aiGetStatus(),
      zoteroListPendingWrites(),
    ]);
    if (sRes.status === "fulfilled") hydrateFromSettings(sRes.value);
    if (zRes.status === "fulfilled") setZoteroStatus(zRes.value);
    if (aiRes.status === "fulfilled") {
      setAiStatus(aiRes.value);
      setCodexStatus(aiRes.value.codex);
    }
    if (pRes.status === "fulfilled") {
      setPendingWrites(pRes.value.filter((w) => w.status === "pending" || w.status === "failed"));
    }
    setLoading(false);
  }, []);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const handleSaveProfile = async () => {
    setSavingProfile(true);
    try {
      const next = await settingsUpdate({
        user_name: userName.trim(),
        user_affiliation: userAffiliation.trim(),
      });
      hydrateFromSettings(next);
      window.dispatchEvent(new Event("orion:settings-updated"));
      toast.success("已更新个人科研档案");
    } catch (err) {
      toast.error(getErrorMessage(err), "保存失败");
    } finally {
      setSavingProfile(false);
    }
  };

  const handleToggleCloseToTray = async (checked: boolean) => {
    setCloseToTray(checked);
    if (!isTauriRuntime()) return;
    setSavingTray(true);
    try {
      const next = await settingsUpdate({ close_to_tray: String(checked) });
      hydrateFromSettings(next);
      toast.success(
        checked ? "已开启：关闭窗口时自动退居系统托盘" : "已关闭：点击关闭按钮将直接退出应用",
      );
    } catch (err) {
      toast.error(getErrorMessage(err), "保存托盘设置失败");
    } finally {
      setSavingTray(false);
    }
  };

  const handleQuitApp = async () => {
    try {
      await appQuit();
    } catch (err) {
      toast.error(getErrorMessage(err), "退出应用失败");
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
      toast.error(getErrorMessage(err), "Zotero 状态检测失败");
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
      toast.info(st.summary || (st.ready ? "AI 引擎已就绪" : "AI 引擎待配置"));
    } catch (err) {
      toast.error(getErrorMessage(err), "AI 状态检测失败");
    } finally {
      setCheckingAi(false);
    }
  };

  const handlePickZoteroDir = async () => {
    const dir = await pickDirectory(zoteroDir || undefined);
    if (dir) setZoteroDir(dir);
  };

  const handlePickCodexBinary = async () => {
    const file = await pickFile({
      defaultPath: codexPath || undefined,
      filters: [{ name: "Codex Executable", extensions: ["exe", "cmd"] }],
    });
    if (file) setCodexPath(file);
  };

  const handleSaveAiProvider = async () => {
    setSavingAi(true);
    try {
      const updates: Record<string, string> = {
        ai_provider_mode: aiProviderMode,
        codex_path: codexPath.trim(),
        codex_effort: codexEffort,
        codex_use_mcp: String(codexUseMcp),
        custom_api_base_url: customApiBaseUrl.trim(),
        custom_api_model: customApiModel.trim(),
        custom_api_saved_models_json: JSON.stringify(customApiSavedModels),
      };
      const resolvedCodexModel =
        codexModel.trim() || settings?.codexModel || codexStatus?.configuredModel || "";
      if (resolvedCodexModel) {
        updates.codex_model = resolvedCodexModel;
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
          ? "已保存自定义 OpenAI 兼容 API 配置"
          : "已保存 GPT / Codex CLI 引擎配置",
      );
      await refreshAiDiagnostics();
    } catch (err) {
      toast.error(getErrorMessage(err), "保存 AI 引擎配置失败");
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
      toast.success("已清除自定义 API Key");
      await refreshAiDiagnostics();
    } catch (err) {
      toast.error(getErrorMessage(err), "清除密钥失败");
    } finally {
      setSavingAi(false);
    }
  };

  const handleSaveManualCustomModel = async (modelId: string, nextSavedModels: string[]) => {
    if (!isTauriRuntime()) {
      toast.success(`已将 ${modelId} 加入常用模型`);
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
      toast.success(`已保存并选用模型 ${modelId}`);
    } catch (err) {
      toast.error(getErrorMessage(err), "保存常用模型失败");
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
      toast.success("已保存 Zotero 集成配置");
      await refreshZoteroDiagnostics();
    } catch (err) {
      toast.error(getErrorMessage(err), "保存 Zotero 配置失败");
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
      toast.success("已清除保存的 Zotero Web API 密钥");
    } catch (err) {
      toast.error(getErrorMessage(err), "清除密钥失败");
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
        toast.warning(formatBlockedFlushReason(res));
      } else if (res.failed > 0) {
        toast.warning(`已同步 ${res.flushed} 条，失败 ${res.failed} 条`);
      } else {
        toast.success(`成功同步回写 ${res.flushed} 条记录到 Zotero`);
      }
      await refreshZoteroDiagnostics();
    } catch (err) {
      toast.error(getErrorMessage(err), "同步回写失败");
    } finally {
      setFlushing(false);
    }
  };

  const handleCancelPendingItem = async (id: string) => {
    try {
      await zoteroDeletePendingWrite(id);
      setPendingWrites((prev) => prev.filter((item) => item.id !== id));
      toast.success("已移除该待回写项");
      window.dispatchEvent(new Event("orion:zotero-updated"));
    } catch (err) {
      toast.error(getErrorMessage(err), "取消失败");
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
      toast.success("已保存研究主题关键词与学术检索配置");
    } catch (err) {
      toast.error(getErrorMessage(err), "保存失败");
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
      toast.success("已清除 NCBI PubMed API Key");
    } catch (err) {
      toast.error(getErrorMessage(err), "清除失败");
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
      toast.success("已清除 Semantic Scholar API Key");
    } catch (err) {
      toast.error(getErrorMessage(err), "清除失败");
    } finally {
      setSavingTopics(false);
    }
  };

  return (
    <div className="mx-auto max-w-[980px] px-6 py-6">
      <div className="flex items-center justify-between">
        <h1
          className="text-[24px] font-semibold tracking-tight"
          style={{ color: "var(--text-primary)" }}
        >
          设置中心
        </h1>

        <button
          type="button"
          onClick={() => void loadAll()}
          className="orion-btn-secondary px-3 py-1.5 text-[12.5px]"
        >
          <RefreshCw className={cn("h-3.5 w-3.5", loading && "animate-spin")} />
          刷新诊断
        </button>
      </div>

      <div className="mt-6 space-y-5">
        {/* 1. Personal Profile */}
        <section className="orion-card p-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <User className="h-4 w-4" style={{ color: "var(--accent)" }} />
              <h2 className="text-[15px] font-semibold" style={{ color: "var(--text-primary)" }}>
                个人科研档案
              </h2>
            </div>
            <button
              type="button"
              onClick={() => window.dispatchEvent(new Event("orion:open-onboarding"))}
              className="orion-btn-secondary px-2.5 py-1 text-[12px]"
            >
              <Wand2 className="h-3.5 w-3.5" />
              重新打开首次引导
            </button>
          </div>
          <div className="mt-4 grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div>
              <label
                className="mb-1.5 block text-[12px] font-medium"
                style={{ color: "var(--text-secondary)" }}
              >
                用户名 / 科研称呼
              </label>
              <input
                type="text"
                value={userName}
                onChange={(e) => setUserName(e.target.value)}
                placeholder="例如：Dr. Lin / Alex Chen"
                className="orion-input w-full px-3 py-2 text-[13px]"
              />
            </div>

            <div>
              <label
                className="mb-1.5 block text-[12px] font-medium"
                style={{ color: "var(--text-secondary)" }}
              >
                所属机构 / 学院 / 课题组（可选）
              </label>
              <input
                type="text"
                value={userAffiliation}
                onChange={(e) => setUserAffiliation(e.target.value)}
                placeholder="例如：AI Research Lab / 生命科学学院"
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
              保存个人档案
            </button>
          </div>
        </section>

        {/* 2. Dual AI Provider Engine (GPT / Codex Login vs Custom OpenAI-Compatible API) */}
        <section className="orion-card p-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              {aiProviderMode === "custom_api" ? (
                <Globe className="h-4 w-4" style={{ color: "var(--purple)" }} />
              ) : (
                <Terminal className="h-4 w-4" style={{ color: "var(--accent)" }} />
              )}
              <h2 className="text-[15px] font-semibold" style={{ color: "var(--text-primary)" }}>
                AI 推理引擎配置
              </h2>
              {aiStatus && (
                <Badge variant={aiStatus.ready ? "emerald" : "amber"} size="xs" dot>
                  {aiStatus.ready ? "已就绪" : "待配置"}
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
              健康检查
            </button>
          </div>

          {/* Segmented Provider Switcher */}
          <div
            className="mt-4 grid grid-cols-1 gap-2 rounded-xl border p-1 sm:grid-cols-2"
            style={{
              backgroundColor: "var(--bg-canvas)",
              borderColor: "var(--border-subtle)",
            }}
          >
            <button
              type="button"
              data-ripple="true"
              onClick={() => setAiProviderMode("codex_cli")}
              className="relative flex items-center justify-center gap-2 rounded-lg px-3 py-2 text-[13px] font-medium transition-colors"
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
              <Terminal className="relative z-10 h-4 w-4" />
              <span className="relative z-10">GPT (ChatGPT / Codex 登录)</span>
            </button>

            <button
              type="button"
              data-ripple="true"
              onClick={() => setAiProviderMode("custom_api")}
              className="relative flex items-center justify-center gap-2 rounded-lg px-3 py-2 text-[13px] font-medium transition-colors"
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
              <Globe className="relative z-10 h-4 w-4" />
              <span className="relative z-10">自定义 API (OpenAI 兼容)</span>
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
                    默认 GPT 模型
                  </label>
                  <AiModelSelector
                    variant="field"
                    provider="codex_cli"
                    allowProviderSwitch={false}
                    value={codexModel}
                    onChange={setCodexModel}
                    placeholder="选择 GPT 模型..."
                  />
                </div>

                <div>
                  <label
                    className="mb-1.5 block text-[12px] font-medium"
                    style={{ color: "var(--text-secondary)" }}
                  >
                    默认推理强度 (Reasoning Effort)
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
                          title={opt.desc}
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
                  Codex CLI 可执行文件路径（留空则自动检测 PATH 与全局 npm）
                </label>
                <div className="flex gap-2">
                  <input
                    type="text"
                    value={codexPath}
                    onChange={(e) => setCodexPath(e.target.value)}
                    placeholder="自动检测本机 codex 可执行文件"
                    className="orion-input flex-1 px-3 py-2 font-mono text-[12.5px]"
                  />
                  <button
                    type="button"
                    onClick={() => void handlePickCodexBinary()}
                    className="orion-btn-secondary shrink-0 px-3 py-2 text-[12.5px]"
                  >
                    <FolderOpen className="h-3.5 w-3.5" />
                    浏览...
                  </button>
                </div>
              </div>

              <div
                className="flex items-center justify-between rounded-xl border p-3.5"
                style={{ borderColor: "var(--border-subtle)" }}
              >
                <div>
                  <div className="text-[13px] font-medium" style={{ color: "var(--text-primary)" }}>
                    允许启用用户自配 Codex MCP 工具（可选）
                  </div>
                  <p className="mt-0.5 text-[11.5px]" style={{ color: "var(--text-muted)" }}>
                    学术搜索与引用导出已内置，默认关闭即可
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
          ) : (
            /* Mode B: Custom OpenAI-Compatible API */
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
              {aiProviderMode === "custom_api" ? "保存并启用自定义 API" : "保存并启用 GPT / Codex"}
            </button>
          </div>
        </section>

        {/* 3. Desktop Window & System Tray Behavior */}
        <section className="orion-card p-5">
          <div className="flex items-center gap-2">
            <AppWindow className="h-4 w-4" style={{ color: "var(--accent)" }} />
            <h2 className="text-[15px] font-semibold" style={{ color: "var(--text-primary)" }}>
              窗口与系统托盘行为
            </h2>
          </div>

          <div
            className="mt-3.5 flex flex-wrap items-center justify-between gap-3 rounded-xl border p-4"
            style={{ borderColor: "var(--border-subtle)" }}
          >
            <div className="min-w-0 flex-1">
              <div className="text-[13px] font-semibold" style={{ color: "var(--text-primary)" }}>
                关闭窗口时最小化到系统托盘
              </div>
              <p className="mt-0.5 text-[11.5px]" style={{ color: "var(--text-muted)" }}>
                关闭按钮隐藏窗口至托盘，点击托盘图标恢复
              </p>
            </div>
            <label className="relative inline-flex cursor-pointer items-center">
              <input
                type="checkbox"
                disabled={savingTray}
                checked={closeToTray}
                onChange={(e) => void handleToggleCloseToTray(e.target.checked)}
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

          <div className="mt-3.5 flex items-center justify-end">
            <button
              type="button"
              onClick={() => void handleQuitApp()}
              className="orion-btn-danger shrink-0 px-3.5 py-1.5 text-[12.5px]"
            >
              <Power className="h-3.5 w-3.5" />
              彻底退出
            </button>
          </div>
        </section>

        {/* 4. Appearance / Theme & Navigation */}
        <section className="orion-card p-5">
          <div className="flex items-center gap-2">
            <Sparkles className="h-4 w-4" style={{ color: "var(--accent)" }} />
            <h2 className="text-[15px] font-semibold" style={{ color: "var(--text-primary)" }}>
              外观与导航
            </h2>
          </div>

          <div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-3">
            {(
              [
                {
                  id: "dark" as ThemePreference,
                  title: "深色模式",
                  subtitle: "PhD Studio 高密度暗色",
                  icon: Moon,
                  previewBg: "#0c0e12",
                  previewCard: "#13161c",
                  previewAccent: "#2f81f7",
                },
                {
                  id: "light" as ThemePreference,
                  title: "浅色模式",
                  subtitle: "ScholarFlow 清爽亮色",
                  icon: Sun,
                  previewBg: "#f5f7fa",
                  previewCard: "#ffffff",
                  previewAccent: "#1677ff",
                },
                {
                  id: "system" as ThemePreference,
                  title: "跟随系统",
                  subtitle: "自动匹配操作系统外观",
                  icon: Monitor,
                  previewBg: "linear-gradient(135deg, #0c0e12 50%, #f5f7fa 50%)",
                  previewCard: "#191d26",
                  previewAccent: "#2f81f7",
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
                    {active && <Badge variant="accent">当前</Badge>}
                  </div>
                  <span className="mt-0.5 text-[11.5px]" style={{ color: "var(--text-muted)" }}>
                    {opt.subtitle}
                  </span>
                </button>
              );
            })}
          </div>

          <div
            className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border px-4 py-3"
            style={{ borderColor: "var(--border-subtle)" }}
          >
            <div>
              <div className="text-[13px] font-medium" style={{ color: "var(--text-primary)" }}>
                左侧导航排序
              </div>
              <p className="mt-0.5 text-[11.5px]" style={{ color: "var(--text-muted)" }}>
                在左侧导航栏直接上下拖动调整模块顺序
              </p>
            </div>
            <button
              type="button"
              onClick={() => {
                window.dispatchEvent(new Event("orion:nav-order-reset"));
                toast.success("已恢复默认导航顺序");
              }}
              className="orion-btn-secondary px-3 py-1.5 text-[12px]"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              恢复默认顺序
            </button>
          </div>
        </section>

        {/* 5. Zotero Local Integration & Safe Write-Back */}
        <section className="orion-card p-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <BookOpen className="h-4 w-4" style={{ color: "var(--accent)" }} />
              <h2 className="text-[15px] font-semibold" style={{ color: "var(--text-primary)" }}>
                Zotero 7 本地集成与安全回写
              </h2>
            </div>
            <button
              type="button"
              onClick={() => void refreshZoteroDiagnostics()}
              disabled={checkingZotero}
              className="orion-btn-secondary px-2.5 py-1 text-[12px]"
            >
              <RefreshCw className={cn("h-3.5 w-3.5", checkingZotero && "animate-spin")} />
              重新诊断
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
                  数据库状态
                </div>
                <div className="mt-1 flex items-center gap-1.5 text-[13px] font-medium">
                  {zoteroStatus.dbExists ? (
                    <>
                      <CheckCircle2 className="h-3.5 w-3.5" style={{ color: "var(--emerald)" }} />
                      <span>已找到 zotero.sqlite</span>
                    </>
                  ) : (
                    <>
                      <AlertCircle className="h-3.5 w-3.5" style={{ color: "var(--danger)" }} />
                      <span>未找到数据库</span>
                    </>
                  )}
                </div>
              </div>

              <div>
                <div className="text-[11px]" style={{ color: "var(--text-muted)" }}>
                  文献库规模
                </div>
                <div className="mt-1 tabular-nums text-[13px] font-medium">
                  <AnimatedNumber value={zoteroStatus.totalItems} /> 篇 ·{" "}
                  <AnimatedNumber value={zoteroStatus.totalCollections} /> 个分类
                </div>
              </div>

              <div>
                <div className="text-[11px]" style={{ color: "var(--text-muted)" }}>
                  客户端运行状态
                </div>
                <div className="mt-1 flex items-center gap-1.5 text-[13px] font-medium">
                  <Badge variant={zoteroStatus.zoteroRunning ? "amber" : "emerald"} size="xs" dot>
                    {zoteroStatus.zoteroRunning ? "Zotero 运行中" : "Zotero 未运行"}
                  </Badge>
                </div>
              </div>

              <div>
                <div className="text-[11px]" style={{ color: "var(--text-muted)" }}>
                  当前写入模式
                </div>
                <div className="mt-1 text-[12.5px] font-medium" style={{ color: "var(--accent)" }}>
                  {WRITE_MODE_LABEL[zoteroStatus.writeMode]}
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
              Zotero 本地数据目录（包含 zotero.sqlite 与 storage/）
            </label>
            <div className="flex gap-2">
              <input
                type="text"
                value={zoteroDir}
                onChange={(e) => setZoteroDir(e.target.value)}
                placeholder="例如 C:\Users\YourName\Zotero"
                className="orion-input flex-1 px-3 py-2 font-mono text-[12.5px]"
              />
              <button
                type="button"
                onClick={() => void handlePickZoteroDir()}
                className="orion-btn-secondary shrink-0 px-3 py-2 text-[12.5px]"
              >
                <FolderOpen className="h-3.5 w-3.5" />
                选择目录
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
                  <span>Zotero 待回写队列</span>
                  <Badge
                    variant={pendingWrites.length > 0 ? "amber" : "emerald"}
                    size="xs"
                    className="tabular-nums"
                  >
                    <AnimatedNumber value={pendingWrites.length} /> 条待同步
                  </Badge>
                </div>
                <p className="mt-0.5 text-[12px]" style={{ color: "var(--text-muted)" }}>
                  Zotero 运行时变更暂存于此，关闭 Zotero 后同步写回（写前自动备份）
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
                立即同步回 Zotero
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
                  ? `已安全暂停回写：${formatBlockedFlushReason(lastFlushResult)}`
                  : `回写完成：成功 ${lastFlushResult.flushed} 条，失败 ${lastFlushResult.failed} 条，剩余 ${lastFlushResult.remaining} 条${lastFlushResult.backupPath ? `（已自动备份至 ${lastFlushResult.backupPath}）` : ""}`}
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
                          ? "删除高亮"
                          : item.writeType === "annotation"
                            ? "PDF 批注"
                            : "文献笔记"}
                      </Badge>
                      <span
                        className="font-mono text-[11.5px]"
                        style={{ color: "var(--text-primary)" }}
                      >
                        {item.targetItemKey}
                      </span>
                      <span className="truncate text-[11.5px]" style={{ color: "var(--text-muted)" }}>
                        {formatShortDateTime(item.createdAt)}
                        {item.errorMessage ? ` · ${item.errorMessage}` : ""}
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={() => void handleCancelPendingItem(item.id)}
                      className="orion-btn-ghost p-1"
                      title="取消此待回写项"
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
                  Zotero Web API v3（可选）
                </div>
                <p className="mt-0.5 text-[11.5px]" style={{ color: "var(--text-muted)" }}>
                  开启后经官方 API 实时同步批注与笔记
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
                    placeholder="数字 User ID（在 zotero.org/settings/keys 查看）"
                    className="orion-input w-full px-3 py-1.5 text-[12.5px]"
                  />
                </div>

                <div>
                  <div className="mb-1 flex items-center justify-between">
                    <label
                      className="text-[12px] font-medium"
                      style={{ color: "var(--text-secondary)" }}
                    >
                      API Key（只写不回显）
                    </label>
                    {settings?.zoteroApiKeySet && (
                      <div className="flex items-center gap-1.5">
                        <Badge variant="emerald" size="xs">
                          <KeyRound className="h-2.5 w-2.5" />
                          已安全设置
                        </Badge>
                        <button
                          type="button"
                          onClick={() => void handleClearApiKey()}
                          className="text-[11px] hover:underline"
                          style={{ color: "var(--danger)" }}
                        >
                          清除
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
                        ? "已保存密钥（留空保持不变，输入将覆盖）"
                        : "粘贴具有写入权限的 Zotero API Key"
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
              保存 Zotero 配置
            </button>
          </div>
        </section>

        {/* 6. Research Lines, Keywords & Academic Search */}
        <section className="orion-card p-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Tag className="h-4 w-4" style={{ color: "var(--accent)" }} />
              <h2 className="text-[15px] font-semibold" style={{ color: "var(--text-primary)" }}>
                研究线与学术检索配置
              </h2>
            </div>
            <button
              type="button"
              onClick={() => window.dispatchEvent(new Event("orion:open-research-lines"))}
              className="orion-btn-secondary px-3 py-1 text-[12px]"
            >
              <GitBranch className="h-3.5 w-3.5" />
              管理研究线
            </button>
          </div>

          <div className="mt-4 space-y-4">
            <div>
              <label
                className="mb-1.5 block text-[12px] font-medium"
                style={{ color: "var(--text-secondary)" }}
              >
                研究主题关键词 (<AnimatedNumber value={keywords.length} />)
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
                      aria-label={`移除 ${kw}`}
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </span>
                ))}
                {keywords.length === 0 && (
                  <span className="text-[12px]" style={{ color: "var(--text-muted)" }}>
                    暂无关键词，可在下方添加您的研究方向关键词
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
                  placeholder="输入中英文研究关键词（如 machine learning, genomics, single-cell），回车添加..."
                  className="orion-input flex-1 px-3 py-2 text-[13px]"
                />
                <button
                  type="button"
                  onClick={addKeyword}
                  className="orion-btn-secondary shrink-0 px-3 py-2 text-[12.5px]"
                >
                  <Plus className="h-3.5 w-3.5" />
                  添加
                </button>
              </div>
            </div>

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
              <div>
                <label
                  className="mb-1.5 block text-[12px] font-medium"
                  style={{ color: "var(--text-secondary)" }}
                >
                  OpenAlex / Unpaywall 礼貌邮箱（可选）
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
                    NCBI / PubMed API Key（可选）
                  </label>
                  {settings?.ncbiApiKeySet && (
                    <div className="flex items-center gap-1.5">
                      <Badge variant="emerald" size="xs">
                        <KeyRound className="h-2.5 w-2.5" />
                        已设置
                      </Badge>
                      <button
                        type="button"
                        onClick={() => void handleClearNcbiKey()}
                        className="text-[11px] hover:underline"
                        style={{ color: "var(--danger)" }}
                      >
                        清除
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
                      ? "已保存（留空保持不变）"
                      : "免费无需填写即可使用（填后 10 req/s）"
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
                    Semantic Scholar API Key（可选）
                  </label>
                  {settings?.semanticScholarApiKeySet && (
                    <div className="flex items-center gap-1.5">
                      <Badge variant="emerald" size="xs">
                        <KeyRound className="h-2.5 w-2.5" />
                        已设置
                      </Badge>
                      <button
                        type="button"
                        onClick={() => void handleClearSemanticScholarKey()}
                        className="text-[11px] hover:underline"
                        style={{ color: "var(--danger)" }}
                      >
                        清除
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
                      ? "已保存（留空保持不变）"
                      : "可选免费密钥，避免公共限流"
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
              保存学术配置
            </button>
          </div>
        </section>
      </div>
    </div>
  );
}
