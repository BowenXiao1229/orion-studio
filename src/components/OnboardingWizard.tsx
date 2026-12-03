import React, { useEffect, useRef, useState } from "react";
import { getVersion } from "@tauri-apps/api/app";
import { AnimatePresence, motion } from "motion/react";
import {
  ArrowLeft,
  ArrowRight,
  Check,
  CheckCircle2,
  Compass,
  Globe,
  KeyRound,
  Loader2,
  Moon,
  Plus,
  RefreshCw,
  Sparkles,
  Sun,
  Terminal,
  Trash2,
  User,
  X,
} from "lucide-react";
import type {
  AgyStatus,
  AiProviderMode,
  AppSettings,
  CodexStatus,
  ReasoningEffort,
  ResearchTopic,
} from "../types/orion";
import {
  agyGetStatus,
  agyLaunchLogin,
  codexGetStatus,
  isTauriRuntime,
  settingsUpdate,
  topicDelete,
  topicList,
  topicUpsert,
} from "../lib/tauri";
import { OrionLogo } from "./OrionLogo";
import { AiModelSelector } from "./AiModelSelector";
import { CodexLoginPanel } from "./CodexLoginPanel";
import { CustomApiConfigPanel } from "./CustomApiConfigPanel";
import { ActivePill, ORION_EASE_OUT_EXPO, ORION_SPRING_PILL, SpringModal } from "./Motion";
import { Badge, cn, getErrorMessage } from "./SharedUi";
import { useTheme } from "./ThemeContext";
import { useToast } from "./ToastContext";
import { useI18n } from "./I18nContext";

interface OnboardingWizardProps {
  open: boolean;
  initialSettings: AppSettings | null;
  onClose: () => void;
  onCompleted: (updated: AppSettings) => void;
}

type WizardStep = 0 | 1 | 2;

const EFFORT_ITEMS: Array<{ value: ReasoningEffort; label: string }> = [
  { value: "low", label: "low" },
  { value: "medium", label: "medium" },
  { value: "high", label: "high" },
  { value: "xhigh", label: "xhigh" },
];

const COLOR_SWATCHES = [
  "#2f75c3",
  "#6366f1",
  "#10b981",
  "#f0883e",
  "#ec4899",
  "#a371f7",
  "#06b6d4",
  "#64748b",
] as const;

function normalizeAiProviderMode(raw?: string | null): AiProviderMode {
  const v = (raw ?? "").trim().toLowerCase();
  if (v === "custom_api") return "custom_api";
  if (v === "antigravity_cli" || v === "agy" || v === "gemini_cli") {
    return "antigravity_cli";
  }
  return "codex_cli";
}

export function OnboardingWizard({
  open,
  initialSettings,
  onClose,
  onCompleted,
}: OnboardingWizardProps) {
  const { resolvedTheme, setTheme } = useTheme();
  const { tr, locale, setLanguagePref } = useI18n();
  const toast = useToast();

  const [step, setStep] = useState<WizardStep>(0);
  const [stepDir, setStepDir] = useState<1 | -1>(1);
  const [saving, setSaving] = useState(false);
  const [appVersion, setAppVersion] = useState("1.6.1");
  const wasOpenRef = useRef(false);
  const hydratedSettingsRef = useRef(false);

  const goToStep = (next: WizardStep) => {
    setStepDir(next >= step ? 1 : -1);
    setStep(next);
  };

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

  // Step 1: Personal Profile
  const [userName, setUserName] = useState("");
  const [userAffiliation, setUserAffiliation] = useState("");

  // Step 2: Research Lines (no built-in defaults; user configures their own)
  const [topics, setTopics] = useState<ResearchTopic[]>([]);
  const [topicsLoading, setTopicsLoading] = useState(false);
  const [lineName, setLineName] = useState("");
  const [lineColor, setLineColor] = useState<string>(COLOR_SWATCHES[0]);
  const [lineKeywords, setLineKeywords] = useState<string[]>([]);
  const [lineKeywordDraft, setLineKeywordDraft] = useState("");
  const [lineDescription, setLineDescription] = useState("");
  const [addingTopic, setAddingTopic] = useState(false);
  const [deletingTopicId, setDeletingTopicId] = useState<string | null>(null);

  // Step 3: Multi AI Provider & Desktop Preferences
  const [aiProviderMode, setAiProviderMode] = useState<AiProviderMode>("codex_cli");
  const [codexStatus, setCodexStatus] = useState<CodexStatus | null>(null);
  const [codexModel, setCodexModel] = useState("");
  const [codexEffort, setCodexEffort] = useState<ReasoningEffort>("medium");

  const [agyStatus, setAgyStatus] = useState<AgyStatus | null>(null);
  const [agyModel, setAgyModel] = useState("");
  const [checkingAgy, setCheckingAgy] = useState(false);
  const [launchingAgyLogin, setLaunchingAgyLogin] = useState(false);

  const [customApiBaseUrl, setCustomApiBaseUrl] = useState("");
  const [customApiKeyInput, setCustomApiKeyInput] = useState("");
  const [customApiKeySet, setCustomApiKeySet] = useState(false);
  const [customApiModel, setCustomApiModel] = useState("");
  const [customApiSavedModels, setCustomApiSavedModels] = useState<string[]>([]);

  const [closeToTray, setCloseToTray] = useState(true);

  useEffect(() => {
    if (!open) {
      wasOpenRef.current = false;
      hydratedSettingsRef.current = false;
      return;
    }

    let disposed = false;
    const justOpened = !wasOpenRef.current;
    wasOpenRef.current = true;

    if (justOpened) {
      setStep(0);
      setStepDir(1);
      setLineName("");
      setLineKeywords([]);
      setLineKeywordDraft("");
      setLineDescription("");

      if (isTauriRuntime()) {
        codexGetStatus()
          .then((st) => {
            if (disposed) return;
            setCodexStatus(st);
            if (st.configuredModel) {
              setCodexModel((prev) => prev || st.configuredModel);
            }
          })
          .catch(() => {});

        agyGetStatus(false)
          .then((st) => {
            if (disposed) return;
            setAgyStatus(st);
            if (st.configuredModel) {
              setAgyModel((prev) => prev || st.configuredModel);
            }
          })
          .catch(() => {});

        setTopicsLoading(true);
        topicList()
          .then((list) => {
            if (disposed) return;
            setTopics(list);
            setLineColor(COLOR_SWATCHES[list.length % COLOR_SWATCHES.length]);
          })
          .catch(() => {
            if (!disposed) setTopics([]);
          })
          .finally(() => {
            if (!disposed) setTopicsLoading(false);
          });
      } else {
        setTopics([]);
        setLineColor(COLOR_SWATCHES[0]);
      }
    }

    if (initialSettings && !hydratedSettingsRef.current) {
      hydratedSettingsRef.current = true;
      setUserName(initialSettings.userName || "");
      setUserAffiliation(initialSettings.userAffiliation || "");
      setAiProviderMode(normalizeAiProviderMode(initialSettings.aiProviderMode));
      setCodexModel(initialSettings.codexModel || "");
      setCodexEffort(initialSettings.codexEffort || "medium");
      setAgyModel(initialSettings.agyModel || "");
      setCustomApiBaseUrl(initialSettings.customApiBaseUrl || "");
      setCustomApiKeyInput("");
      setCustomApiKeySet(Boolean(initialSettings.customApiKeySet));
      setCustomApiModel(initialSettings.customApiModel || "");
      setCustomApiSavedModels(initialSettings.customApiSavedModels ?? []);
      setCloseToTray(initialSettings.closeToTray ?? true);
    }

    return () => {
      disposed = true;
    };
  }, [open, initialSettings]);

  const commitLineKeywordDraft = () => {
    const pieces = lineKeywordDraft
      .split(/[,，\n]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (pieces.length === 0) return;
    setLineKeywords((prev) => Array.from(new Set([...prev, ...pieces])));
    setLineKeywordDraft("");
  };

  const handleAddTopic = async (e?: React.FormEvent): Promise<boolean> => {
    e?.preventDefault();
    const cleanName = lineName.trim();
    if (!cleanName) {
      toast.warning(tr("请输入研究线名称", "Please enter a research line name"));
      return false;
    }

    if (topics.some((t) => t.name.trim().toLowerCase() === cleanName.toLowerCase())) {
      toast.warning(
        tr("已存在同名研究线「{name}」", 'Research line "{name}" already exists', {
          name: cleanName,
        }),
      );
      return false;
    }

    const extraKw = lineKeywordDraft
      .split(/[,，\n]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    const mergedKeywords = Array.from(new Set([...lineKeywords, ...extraKw]));

    setAddingTopic(true);
    try {
      const created = await topicUpsert({
        id: null,
        name: cleanName,
        color: lineColor,
        description: lineDescription.trim(),
        keywords: mergedKeywords,
        active: true,
      });
      const refreshed = await topicList().catch(() => [...topics, created]);
      setTopics(refreshed);
      setLineName("");
      setLineKeywords([]);
      setLineKeywordDraft("");
      setLineDescription("");
      setLineColor(COLOR_SWATCHES[refreshed.length % COLOR_SWATCHES.length]);
      window.dispatchEvent(new Event("orion:research-lines-updated"));
      toast.success(
        tr("已添加研究线「{name}」", 'Added research line "{name}"', {
          name: created.name,
        }),
      );
      return true;
    } catch (err) {
      toast.error(getErrorMessage(err), tr("添加研究线失败", "Failed to add research line"));
      return false;
    } finally {
      setAddingTopic(false);
    }
  };

  const handleDeleteTopic = async (topic: ResearchTopic) => {
    setDeletingTopicId(topic.id);
    try {
      await topicDelete(topic.id);
      setTopics((prev) => {
        const next = prev.filter((t) => t.id !== topic.id);
        setLineColor(COLOR_SWATCHES[next.length % COLOR_SWATCHES.length]);
        return next;
      });
      window.dispatchEvent(new Event("orion:research-lines-updated"));
      toast.success(
        tr("已删除研究线「{name}」", 'Deleted research line "{name}"', {
          name: topic.name,
        }),
      );
    } catch (err) {
      toast.error(getErrorMessage(err), tr("删除研究线失败", "Failed to delete research line"));
    } finally {
      setDeletingTopicId(null);
    }
  };

  const handleNextFromResearchLines = async () => {
    if (lineName.trim()) {
      const ok = await handleAddTopic();
      if (!ok) return;
    }
    goToStep(2);
  };

  const handleFinish = async (skipped = false) => {
    if (!isTauriRuntime()) {
      onClose();
      return;
    }
    setSaving(true);
    try {
      const updates: Record<string, string> = {
        onboarding_completed: "true",
      };
      if (!skipped) {
        updates.user_name = userName.trim();
        updates.user_affiliation = userAffiliation.trim();
        updates.close_to_tray = String(closeToTray);
        updates.ai_provider_mode = aiProviderMode;
        if (codexModel.trim()) updates.codex_model = codexModel.trim();
        updates.codex_effort = codexEffort;
        if (agyModel.trim()) updates.agy_model = agyModel.trim();
        if (customApiBaseUrl.trim()) updates.custom_api_base_url = customApiBaseUrl.trim();
        if (customApiKeyInput.trim()) updates.custom_api_key = customApiKeyInput.trim();
        if (customApiModel.trim()) updates.custom_api_model = customApiModel.trim();
        if (customApiSavedModels.length > 0) {
          updates.custom_api_saved_models_json = JSON.stringify(customApiSavedModels);
        }
      }
      const next = await settingsUpdate(updates);
      window.dispatchEvent(new Event("orion:settings-updated"));
      window.dispatchEvent(new Event("orion:ai-updated"));
      window.dispatchEvent(new Event("orion:research-lines-updated"));
      onCompleted(next);
      toast.success(
        skipped
          ? tr(
              "已跳过初始引导，可随时在设置中心调整",
              "Setup skipped. You can update these anytime in Settings.",
            )
          : tr("配置完成", "Setup complete"),
      );
    } catch (err) {
      toast.error(getErrorMessage(err), tr("保存配置失败", "Failed to save settings"));
    } finally {
      setSaving(false);
    }
  };

  const handleClearOnboardingCustomKey = async () => {
    if (!isTauriRuntime()) return;
    try {
      await settingsUpdate({ custom_api_key: "__CLEAR__" });
      setCustomApiKeySet(false);
      setCustomApiKeyInput("");
      toast.success(tr("已清除自定义 API Key", "Custom API key cleared"));
    } catch (err) {
      toast.error(getErrorMessage(err), tr("清除密钥失败", "Failed to clear key"));
    }
  };

  const handleRefreshAgyStatus = async () => {
    if (!isTauriRuntime()) return;
    setCheckingAgy(true);
    try {
      const st = await agyGetStatus(true);
      setAgyStatus(st);
      if (st.configuredModel) {
        setAgyModel((prev) => prev || st.configuredModel);
      }
      if (st.authenticated) {
        toast.success(
          tr("Antigravity CLI 已就绪（{count} 个模型）", "Antigravity CLI ready ({count} models)", {
            count: st.modelsCount,
          }),
        );
      } else {
        toast.warning(st.authSummary || tr("尚未完成 Google 登录", "Google sign-in not complete yet"));
      }
    } catch (err) {
      toast.error(getErrorMessage(err), tr("检测失败", "Check failed"));
    } finally {
      setCheckingAgy(false);
    }
  };

  const handleLaunchAgyLogin = async () => {
    if (!isTauriRuntime()) return;
    setLaunchingAgyLogin(true);
    try {
      const msg = await agyLaunchLogin();
      toast.info(
        msg ||
          tr(
            "已在外部终端启动 Google 登录（agy acp --login），完成后点击刷新。",
            "Launched Google login in terminal (agy acp --login). Click Refresh when done.",
          ),
      );
    } catch (err) {
      toast.error(getErrorMessage(err), tr("无法启动 Google 登录", "Failed to launch Google login"));
    } finally {
      setLaunchingAgyLogin(false);
    }
  };

  const boardPreviewTitle = userName.trim() || "Orion Studio";

  const stepItems: Array<{ idx: WizardStep; label: string }> = [
    { idx: 0, label: tr("1. 科研署名与外观", "1. Profile & Appearance") },
    { idx: 1, label: tr("2. 设置研究线", "2. Research Lines") },
    { idx: 2, label: tr("3. AI 推理引擎与偏好", "3. AI Engine & Preferences") },
  ];

  const isBusy = saving || addingTopic || Boolean(deletingTopicId);

  return (
    <SpringModal
      open={open}
      closeOnBackdrop={false}
      closeOnEscape={false}
      panelClassName="flex max-h-[90vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl"
      panelStyle={{
        backgroundColor: "var(--bg-surface)",
        border: "1px solid var(--border-strong)",
        boxShadow: "var(--shadow-modal)",
      }}
    >
      {/* Header */}
      <div
        className="flex items-center justify-between gap-3 px-6 py-4"
        style={{ borderBottom: "1px solid var(--border-subtle)" }}
      >
        <div className="flex min-w-0 items-center gap-3">
          <OrionLogo size={36} variant="tile" className="shrink-0" />
          <div className="min-w-0">
            <h2
              className="truncate text-[16px] font-semibold tracking-tight"
              style={{ color: "var(--text-primary)" }}
            >
              {tr(
                "欢迎使用 Orion Studio v{version}",
                "Welcome to Orion Studio v{version}",
                { version: appVersion },
              )}
            </h2>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          {/* Compact Instant Language Toggle */}
          <div
            className="inline-flex items-center rounded-lg border p-0.5 text-[11px] font-medium"
            style={{
              backgroundColor: "var(--bg-elevated)",
              borderColor: "var(--border-subtle)",
            }}
            role="group"
            aria-label={tr("语言切换", "Language switcher")}
          >
            <button
              type="button"
              onClick={() => void setLanguagePref("zh-CN")}
              className="cursor-pointer rounded-md px-2 py-0.5 transition-colors"
              style={{
                backgroundColor: locale === "zh-CN" ? "var(--accent-soft)" : "transparent",
                color: locale === "zh-CN" ? "var(--accent)" : "var(--text-muted)",
              }}
            >
              简体中文
            </button>
            <button
              type="button"
              onClick={() => void setLanguagePref("en")}
              className="cursor-pointer rounded-md px-2 py-0.5 transition-colors"
              style={{
                backgroundColor: locale === "en" ? "var(--accent-soft)" : "transparent",
                color: locale === "en" ? "var(--accent)" : "var(--text-muted)",
              }}
            >
              English
            </button>
          </div>

          <button
            type="button"
            disabled={isBusy}
            onClick={() => void handleFinish(true)}
            className="orion-btn-ghost px-2.5 py-1 text-[12px]"
            title={tr("跳过引导", "Skip setup")}
          >
            {tr("跳过", "Skip")}
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {/* Stepper */}
      <div
        className="flex flex-wrap items-center gap-1.5 px-6 py-2.5"
        style={{
          backgroundColor: "var(--bg-elevated)",
          borderBottom: "1px solid var(--border-subtle)",
        }}
      >
        {stepItems.map((item, i) => {
          const active = step === item.idx;
          const passed = step > item.idx;
          return (
            <button
              key={item.idx}
              type="button"
              data-ripple="true"
              disabled={isBusy}
              onClick={() => goToStep(item.idx)}
              className="relative flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-[12px] font-medium transition-colors"
              style={{
                color: active
                  ? "var(--accent)"
                  : passed
                    ? "var(--emerald)"
                    : "var(--text-muted)",
              }}
            >
              {active && (
                <ActivePill
                  layoutId="onboarding-step-pill"
                  className="pointer-events-none absolute inset-0 rounded-lg"
                  style={{ backgroundColor: "var(--accent-soft)" }}
                />
              )}
              <span className="relative z-10 flex items-center gap-1.5">
                {passed && <Check className="h-3.5 w-3.5" />}
                <span>{item.label}</span>
                {i < stepItems.length - 1 && (
                  <span className="ml-1 opacity-35" aria-hidden="true">
                    /
                  </span>
                )}
              </span>
            </button>
          );
        })}
      </div>

      {/* Body */}
      <div className="flex-1 overflow-y-auto px-6 py-5">
        <AnimatePresence mode="wait" initial={false}>
          {step === 0 ? (
            <motion.div
              key="onboarding-step-0"
              initial={{ opacity: 0, x: stepDir * 10 }}
              animate={{ opacity: 1, x: 0 }}
              exit={{ opacity: 0, x: -stepDir * 10 }}
              transition={{ duration: 0.18, ease: ORION_EASE_OUT_EXPO }}
              className="space-y-5"
            >
              {/* Live Header Preview */}
              <div
                className="rounded-xl p-4"
                style={{
                  backgroundColor: "var(--bg-elevated)",
                  border: "1px solid var(--border-subtle)",
                }}
              >
                <div className="text-[11px] font-medium" style={{ color: "var(--text-muted)" }}>
                  {tr("总看板标题实时预览", "Dashboard Header Preview")}
                </div>
                <div className="mt-1.5 flex flex-wrap items-baseline gap-2.5">
                  <span
                    className="text-[20px] font-semibold tracking-tight"
                    style={{ color: "var(--text-primary)" }}
                  >
                    {boardPreviewTitle}
                  </span>
                  {userAffiliation.trim() && (
                    <Badge variant="muted" size="xs">
                      {userAffiliation.trim()}
                    </Badge>
                  )}
                </div>
              </div>

              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <div>
                  <label
                    className="mb-1.5 flex items-center gap-1.5 text-[12.5px] font-medium"
                    style={{ color: "var(--text-secondary)" }}
                  >
                    <User className="h-3.5 w-3.5" />
                    {tr("自定义用户名 / 称呼", "Display Name")}
                  </label>
                  <input
                    type="text"
                    value={userName}
                    onChange={(e) => setUserName(e.target.value)}
                    placeholder={tr("例如：Dr. Lin / Alex Chen", "e.g., Dr. Lin / Alex Chen")}
                    className="orion-input w-full px-3 py-2 text-[13px]"
                    autoFocus
                  />
                </div>

                <div>
                  <label
                    className="mb-1.5 block text-[12.5px] font-medium"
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

              {/* Theme Toggle */}
              <div>
                <div
                  className="mb-2 text-[12.5px] font-medium"
                  style={{ color: "var(--text-secondary)" }}
                >
                  {tr("默认视觉外观", "Appearance")}
                </div>
                <div className="grid grid-cols-2 gap-3">
                  <button
                    type="button"
                    onClick={() => setTheme("dark")}
                    className="flex items-center gap-3 rounded-xl border p-3 text-left transition-all"
                    style={{
                      backgroundColor:
                        resolvedTheme === "dark" ? "var(--accent-soft)" : "var(--bg-elevated)",
                      borderColor:
                        resolvedTheme === "dark" ? "var(--accent)" : "var(--border-subtle)",
                    }}
                  >
                    <Moon className="h-4 w-4 shrink-0" style={{ color: "var(--accent)" }} />
                    <div>
                      <div
                        className="text-[13px] font-semibold"
                        style={{ color: "var(--text-primary)" }}
                      >
                        {tr("深色模式", "Dark Mode")}
                      </div>
                      <div className="text-[11px]" style={{ color: "var(--text-muted)" }}>
                        {tr("中性纯黑暗色外观", "Neutral dark appearance")}
                      </div>
                    </div>
                  </button>
                  <button
                    type="button"
                    onClick={() => setTheme("light")}
                    className="flex items-center gap-3 rounded-xl border p-3 text-left transition-all"
                    style={{
                      backgroundColor:
                        resolvedTheme === "light" ? "var(--accent-soft)" : "var(--bg-elevated)",
                      borderColor:
                        resolvedTheme === "light" ? "var(--accent)" : "var(--border-subtle)",
                    }}
                  >
                    <Sun className="h-4 w-4 shrink-0" style={{ color: "var(--amber)" }} />
                    <div>
                      <div
                        className="text-[13px] font-semibold"
                        style={{ color: "var(--text-primary)" }}
                      >
                        {tr("浅色模式", "Light Mode")}
                      </div>
                      <div className="text-[11px]" style={{ color: "var(--text-muted)" }}>
                        {tr("清爽明亮浅色外观", "Clean bright appearance")}
                      </div>
                    </div>
                  </button>
                </div>
              </div>
            </motion.div>
          ) : step === 1 ? (
            <motion.div
              key="onboarding-step-1"
              initial={{ opacity: 0, x: stepDir * 10 }}
              animate={{ opacity: 1, x: 0 }}
              exit={{ opacity: 0, x: -stepDir * 10 }}
              transition={{ duration: 0.18, ease: ORION_EASE_OUT_EXPO }}
              className="space-y-4"
            >
              {/* Intro Header */}
              <div className="space-y-1">
                <div
                  className="flex items-center gap-2 text-[13.5px] font-semibold"
                  style={{ color: "var(--text-primary)" }}
                >
                  <Compass className="h-4 w-4 shrink-0" style={{ color: "var(--accent)" }} />
                  <span>{tr("配置你的专属研究线", "Set Up Your Research Lines")}</span>
                  <Badge variant="muted" size="xs" className="tabular-nums">
                    {tr("{count} 条", "{count}", { count: topics.length })}
                  </Badge>
                </div>
                <p className="text-[12px] leading-relaxed" style={{ color: "var(--text-muted)" }}>
                  {tr(
                    "研究线用于串联你的 Idea 灵感、学者文献匹配、时间轴与实验记录。软件不预置默认研究线，你可以现在添加一条或多条，也可直接跳过稍后在设置中配置。",
                    "Research lines connect your ideas, scholar paper matching, timeline, and lab logs. No default lines are pre-installed — add one or more now, or skip and configure later in Settings.",
                  )}
                </p>
              </div>

              {/* Compact Add Research Line Form */}
              <form
                onSubmit={(e) => void handleAddTopic(e)}
                className="space-y-3 rounded-xl border p-4"
                style={{
                  backgroundColor: "var(--bg-elevated)",
                  borderColor: "var(--border-subtle)",
                }}
              >
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-[1fr_auto]">
                  <div>
                    <label
                      className="mb-1 block text-[11.5px] font-medium"
                      style={{ color: "var(--text-secondary)" }}
                    >
                      {tr("研究线名称 *", "Research Line Name *")}
                    </label>
                    <input
                      type="text"
                      value={lineName}
                      onChange={(e) => setLineName(e.target.value)}
                      placeholder={tr(
                        "输入你的主攻课题或方向名称...",
                        "Enter your research topic or project name...",
                      )}
                      className="orion-input w-full px-3 py-1.5 text-[13px]"
                      autoFocus
                    />
                  </div>

                  <div>
                    <label
                      className="mb-1.5 block text-[11.5px] font-medium"
                      style={{ color: "var(--text-secondary)" }}
                    >
                      {tr("标识颜色", "Color")}
                    </label>
                    <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                      {COLOR_SWATCHES.map((hex) => {
                        const selected = lineColor.toLowerCase() === hex.toLowerCase();
                        return (
                          <button
                            key={hex}
                            type="button"
                            onClick={() => setLineColor(hex)}
                            aria-label={tr("选择颜色 {hex}", "Select color {hex}", { hex })}
                            className="flex h-5 w-5 cursor-pointer items-center justify-center rounded-full transition-transform hover:scale-110"
                            style={{
                              backgroundColor: hex,
                              boxShadow: selected
                                ? `0 0 0 2px var(--bg-elevated), 0 0 0 3.5px ${hex}`
                                : undefined,
                            }}
                          >
                            {selected && <Check className="h-2.5 w-2.5 text-white" />}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                </div>

                {/* Keywords chip input */}
                <div>
                  <label
                    className="mb-1 block text-[11.5px] font-medium"
                    style={{ color: "var(--text-secondary)" }}
                  >
                    {tr(
                      "关联关键词（可选，用于学者文献自动匹配）",
                      "Keywords (optional, for scholar paper matching)",
                    )}
                  </label>
                  <div className="orion-input flex flex-wrap items-center gap-1.5 px-2.5 py-1.5">
                    {lineKeywords.map((kw) => (
                      <span
                        key={kw}
                        className="inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11.5px]"
                        style={{
                          backgroundColor: "var(--bg-surface)",
                          borderColor: "var(--border-subtle)",
                          color: "var(--text-primary)",
                        }}
                      >
                        {kw}
                        <button
                          type="button"
                          onClick={() =>
                            setLineKeywords((prev) => prev.filter((k) => k !== kw))
                          }
                          aria-label={tr("移除关键词 {kw}", "Remove keyword {kw}", { kw })}
                          style={{ color: "var(--text-muted)" }}
                        >
                          <X className="h-2.5 w-2.5" />
                        </button>
                      </span>
                    ))}
                    <input
                      type="text"
                      value={lineKeywordDraft}
                      onChange={(e) => setLineKeywordDraft(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.nativeEvent.isComposing) return;
                        if (e.key === "Enter" || e.key === "," || e.key === "，") {
                          e.preventDefault();
                          commitLineKeywordDraft();
                        } else if (
                          e.key === "Backspace" &&
                          !lineKeywordDraft &&
                          lineKeywords.length > 0
                        ) {
                          setLineKeywords((prev) => prev.slice(0, -1));
                        }
                      }}
                      onBlur={commitLineKeywordDraft}
                      placeholder={tr(
                        "输入关键词后按回车或逗号添加...",
                        "Type keywords and press Enter or comma...",
                      )}
                      className="min-w-[140px] flex-1 bg-transparent py-0.5 text-[12px] outline-none"
                      style={{ color: "var(--text-primary)" }}
                    />
                  </div>
                </div>

                {/* Description + Add Action */}
                <div className="flex flex-col gap-2.5 sm:flex-row sm:items-end">
                  <div className="flex-1">
                    <label
                      className="mb-1 block text-[11.5px] font-medium"
                      style={{ color: "var(--text-secondary)" }}
                    >
                      {tr("方向说明 / 备注（可选）", "Description / Notes (optional)")}
                    </label>
                    <input
                      type="text"
                      value={lineDescription}
                      onChange={(e) => setLineDescription(e.target.value)}
                      placeholder={tr("课题目标或阶段备注", "Project goals or stage notes")}
                      className="orion-input w-full px-3 py-1.5 text-[12.5px]"
                    />
                  </div>
                  <button
                    type="submit"
                    disabled={addingTopic || !lineName.trim()}
                    className="orion-btn-primary shrink-0 px-3.5 py-1.5 text-[12.5px]"
                  >
                    {addingTopic ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Plus className="h-3.5 w-3.5" />
                    )}
                    {tr("添加研究线", "Add Line")}
                  </button>
                </div>
              </form>

              {/* Added Research Lines List */}
              <div className="space-y-2">
                <div
                  className="flex items-center justify-between text-[11.5px] font-medium"
                  style={{ color: "var(--text-muted)" }}
                >
                  <span>{tr("已添加的研究线", "Added Research Lines")}</span>
                  <span className="tabular-nums">
                    {tr("{count} 条", "{count}", { count: topics.length })}
                  </span>
                </div>

                {topicsLoading && topics.length === 0 ? (
                  <div className="flex items-center justify-center py-6">
                    <Loader2 className="h-4 w-4 animate-spin" style={{ color: "var(--accent)" }} />
                  </div>
                ) : topics.length === 0 ? (
                  <div
                    className="rounded-xl border border-dashed px-4 py-5 text-center text-[12px]"
                    style={{
                      borderColor: "var(--border-strong)",
                      color: "var(--text-muted)",
                    }}
                  >
                    {tr(
                      "当前暂无研究线。可在上方添加一条或多条，或点击右下角跳过稍后配置。",
                      "No research lines added yet. Add one or more above, or skip to configure later.",
                    )}
                  </div>
                ) : (
                  <div className="max-h-[180px] space-y-2 overflow-y-auto pr-0.5">
                    {topics.map((topic) => (
                      <div
                        key={topic.id}
                        className="relative flex items-start justify-between gap-2 overflow-hidden rounded-xl border px-3.5 py-2.5"
                        style={{
                          backgroundColor: "var(--bg-elevated)",
                          borderColor: "var(--border-subtle)",
                        }}
                      >
                        <span
                          className="absolute top-0 bottom-0 left-0 w-[3px]"
                          style={{ backgroundColor: topic.color || "var(--accent)" }}
                        />
                        <div className="min-w-0 flex-1 pl-1">
                          <div className="flex items-center gap-2">
                            <span
                              className="h-2.5 w-2.5 shrink-0 rounded-full"
                              style={{ backgroundColor: topic.color || "var(--accent)" }}
                            />
                            <span
                              className="truncate text-[13px] font-semibold"
                              style={{ color: "var(--text-primary)" }}
                            >
                              {topic.name}
                            </span>
                          </div>
                          {topic.description && (
                            <p
                              className="mt-0.5 line-clamp-1 text-[11.5px]"
                              style={{ color: "var(--text-secondary)" }}
                            >
                              {topic.description}
                            </p>
                          )}
                          {topic.keywords.length > 0 && (
                            <div className="mt-1.5 flex flex-wrap gap-1">
                              {topic.keywords.slice(0, 6).map((kw) => (
                                <span
                                  key={kw}
                                  className="rounded border px-1.5 py-0.5 text-[10.5px]"
                                  style={{
                                    backgroundColor: "var(--bg-surface)",
                                    borderColor: "var(--border-subtle)",
                                    color: "var(--text-secondary)",
                                  }}
                                >
                                  {kw}
                                </span>
                              ))}
                              {topic.keywords.length > 6 && (
                                <span
                                  className="px-1 text-[10.5px]"
                                  style={{ color: "var(--text-muted)" }}
                                >
                                  +{topic.keywords.length - 6}
                                </span>
                              )}
                            </div>
                          )}
                        </div>
                        <button
                          type="button"
                          disabled={deletingTopicId === topic.id}
                          onClick={() => void handleDeleteTopic(topic)}
                          title={tr("删除研究线", "Delete research line")}
                          aria-label={tr("删除研究线 {name}", "Delete research line {name}", {
                            name: topic.name,
                          })}
                          className="orion-btn-ghost shrink-0 p-1.5 hover:text-[var(--danger)]"
                        >
                          {deletingTopicId === topic.id ? (
                            <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          ) : (
                            <Trash2 className="h-3.5 w-3.5" />
                          )}
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </motion.div>
          ) : (
            <motion.div
              key="onboarding-step-2"
              initial={{ opacity: 0, x: stepDir * 10 }}
              animate={{ opacity: 1, x: 0 }}
              exit={{ opacity: 0, x: -stepDir * 10 }}
              transition={{ duration: 0.18, ease: ORION_EASE_OUT_EXPO }}
              className="space-y-4"
            >
              {/* Multi Provider Segmented Switcher */}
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
                  className="relative flex items-center justify-center gap-1.5 rounded-lg px-2.5 py-2 text-[12px] font-medium transition-colors"
                  style={{
                    color:
                      aiProviderMode === "codex_cli" ? "var(--accent)" : "var(--text-secondary)",
                  }}
                >
                  {aiProviderMode === "codex_cli" && (
                    <motion.span
                      layoutId="onboarding-ai-provider"
                      transition={ORION_SPRING_PILL}
                      className="pointer-events-none absolute inset-0 rounded-lg border"
                      style={{
                        backgroundColor: "var(--accent-soft)",
                        borderColor: "var(--accent-border)",
                      }}
                    />
                  )}
                  <Terminal className="relative z-10 h-3.5 w-3.5 shrink-0" />
                  <span className="relative z-10 truncate">
                    {tr("GPT (Codex)", "GPT (Codex)")}
                  </span>
                </button>

                <button
                  type="button"
                  data-ripple="true"
                  onClick={() => setAiProviderMode("antigravity_cli")}
                  className="relative flex items-center justify-center gap-1.5 rounded-lg px-2.5 py-2 text-[12px] font-medium transition-colors"
                  style={{
                    color:
                      aiProviderMode === "antigravity_cli"
                        ? "var(--emerald)"
                        : "var(--text-secondary)",
                  }}
                >
                  {aiProviderMode === "antigravity_cli" && (
                    <motion.span
                      layoutId="onboarding-ai-provider"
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
                  className="relative flex items-center justify-center gap-1.5 rounded-lg px-2.5 py-2 text-[12px] font-medium transition-colors"
                  style={{
                    color:
                      aiProviderMode === "custom_api" ? "var(--purple)" : "var(--text-secondary)",
                  }}
                >
                  {aiProviderMode === "custom_api" && (
                    <motion.span
                      layoutId="onboarding-ai-provider"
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

              {aiProviderMode === "codex_cli" ? (
                <div className="space-y-3">
                  <CodexLoginPanel
                    compact
                    status={codexStatus}
                    onStatusChange={(next) => {
                      setCodexStatus(next);
                      if (next.configuredModel) {
                        setCodexModel((prev) => prev || next.configuredModel);
                      }
                    }}
                    onSwitchToCustomApi={() => setAiProviderMode("custom_api")}
                  />

                  <div
                    className="grid grid-cols-1 gap-3 rounded-xl border p-3.5 sm:grid-cols-2"
                    style={{
                      backgroundColor: "var(--bg-elevated)",
                      borderColor: "var(--border-subtle)",
                    }}
                  >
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
                        onChange={(m) => setCodexModel(m)}
                      />
                    </div>

                    <div>
                      <label
                        className="mb-1.5 block text-[12px] font-medium"
                        style={{ color: "var(--text-secondary)" }}
                      >
                        {tr("默认推理深度 (Reasoning Effort)", "Default Reasoning Effort")}
                      </label>
                      <div className="grid grid-cols-4 gap-1">
                        {EFFORT_ITEMS.map((opt) => {
                          const active = codexEffort === opt.value;
                          return (
                            <button
                              key={opt.value}
                              type="button"
                              onClick={() => setCodexEffort(opt.value)}
                              className="rounded-lg border py-1.5 text-center text-[11.5px] font-medium transition-colors"
                              style={{
                                backgroundColor: active ? "var(--accent-soft)" : "var(--bg-surface)",
                                borderColor: active ? "var(--accent)" : "var(--border-subtle)",
                                color: active ? "var(--accent)" : "var(--text-secondary)",
                              }}
                            >
                              {opt.label}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  </div>
                </div>
              ) : aiProviderMode === "antigravity_cli" ? (
                <div className="space-y-3">
                  <div
                    className="rounded-xl border p-3.5"
                    style={{
                      backgroundColor: "var(--bg-elevated)",
                      borderColor: agyStatus?.authenticated
                        ? "var(--emerald-border)"
                        : "var(--border-subtle)",
                    }}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span
                          className="text-[12.5px] font-semibold"
                          style={{ color: "var(--text-primary)" }}
                        >
                          Antigravity CLI (agy)
                        </span>
                        <Badge
                          variant={agyStatus?.authenticated ? "emerald" : "amber"}
                          size="xs"
                          dot
                        >
                          {agyStatus?.authenticated
                            ? tr("已登录 Google", "Google Signed In")
                            : agyStatus?.binaryExists
                              ? tr("未登录", "Not Signed In")
                              : tr("未安装 agy", "agy Not Found")}
                        </Badge>
                      </div>
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          disabled={launchingAgyLogin}
                          onClick={() => void handleLaunchAgyLogin()}
                          className="orion-btn-primary px-2.5 py-1 text-[11.5px]"
                        >
                          {launchingAgyLogin ? (
                            <Loader2 className="h-3 w-3 animate-spin" />
                          ) : (
                            <KeyRound className="h-3 w-3" />
                          )}
                          {tr("终端登录 Google", "Sign In with Google")}
                        </button>
                        <button
                          type="button"
                          disabled={checkingAgy}
                          onClick={() => void handleRefreshAgyStatus()}
                          className="orion-btn-secondary px-2 py-1 text-[11.5px]"
                          title={tr("刷新登录态与模型列表", "Refresh status & models")}
                        >
                          <RefreshCw className={cn("h-3 w-3", checkingAgy && "animate-spin")} />
                        </button>
                      </div>
                    </div>
                    <p className="mt-1.5 text-[11.5px]" style={{ color: "var(--text-muted)" }}>
                      {agyStatus?.authSummary ||
                        tr(
                          "使用官方 Antigravity CLI 登录个人 Google 账号，无需手填 API Key 即可使用 Gemini 模型；也可切换到「自定义 API」使用 Google Gemini API Key。",
                          "Sign in via official Antigravity CLI to use Gemini models with your Google account, or switch to Custom API for a Gemini API key.",
                        )}
                    </p>
                  </div>

                  <div
                    className="grid grid-cols-1 gap-3 rounded-xl border p-3.5 sm:grid-cols-2"
                    style={{
                      backgroundColor: "var(--bg-elevated)",
                      borderColor: "var(--border-subtle)",
                    }}
                  >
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
                        onChange={(m) => setAgyModel(m)}
                      />
                    </div>

                    <div>
                      <label
                        className="mb-1.5 block text-[12px] font-medium"
                        style={{ color: "var(--text-secondary)" }}
                      >
                        {tr("默认推理深度 (Reasoning Effort)", "Default Reasoning Effort")}
                      </label>
                      <div className="grid grid-cols-4 gap-1">
                        {EFFORT_ITEMS.map((opt) => {
                          const active = codexEffort === opt.value;
                          return (
                            <button
                              key={opt.value}
                              type="button"
                              onClick={() => setCodexEffort(opt.value)}
                              className="rounded-lg border py-1.5 text-center text-[11.5px] font-medium transition-colors"
                              style={{
                                backgroundColor: active ? "var(--emerald-soft)" : "var(--bg-surface)",
                                borderColor: active ? "var(--emerald)" : "var(--border-subtle)",
                                color: active ? "var(--emerald)" : "var(--text-secondary)",
                              }}
                            >
                              {opt.label}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  </div>
                </div>
              ) : (
                <CustomApiConfigPanel
                  compact
                  baseUrl={customApiBaseUrl}
                  onBaseUrlChange={setCustomApiBaseUrl}
                  apiKeyInput={customApiKeyInput}
                  onApiKeyInputChange={setCustomApiKeyInput}
                  apiKeySet={customApiKeySet}
                  onClearApiKey={handleClearOnboardingCustomKey}
                  model={customApiModel}
                  onModelChange={setCustomApiModel}
                  savedModels={customApiSavedModels}
                  onSavedModelsChange={setCustomApiSavedModels}
                />
              )}

              {/* Close-to-tray preference */}
              <div
                className="flex items-center justify-between gap-3 rounded-xl border p-3.5"
                style={{ borderColor: "var(--border-subtle)" }}
              >
                <div>
                  <div
                    className="text-[13px] font-semibold"
                    style={{ color: "var(--text-primary)" }}
                  >
                    {tr("关闭窗口时最小化到系统托盘", "Minimize to system tray on close")}
                  </div>
                  <p className="mt-0.5 text-[11.5px]" style={{ color: "var(--text-muted)" }}>
                    {tr(
                      "隐藏至系统托盘，点击托盘图标恢复",
                      "Hide to the tray instead of quitting; click the tray icon to restore",
                    )}
                  </p>
                </div>
                <label className="relative inline-flex cursor-pointer items-center">
                  <input
                    type="checkbox"
                    checked={closeToTray}
                    onChange={(e) => setCloseToTray(e.target.checked)}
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

              {/* Built-in open-source capabilities note */}
              <div
                className="flex items-center gap-2 rounded-xl px-3.5 py-2 text-[12px]"
                style={{
                  backgroundColor: "var(--emerald-soft)",
                  border: "1px solid var(--emerald-border)",
                  color: "var(--emerald)",
                }}
              >
                <CheckCircle2 className="h-4 w-4 shrink-0" />
                <span>
                  {tr(
                    "内置多源学术搜索、OA PDF 下载与 12 份实验 SOP 模板。",
                    "Includes multi-source academic search, open-access PDF download, and 12 lab SOP templates.",
                  )}
                </span>
              </div>
            </motion.div>
          )}
        </AnimatePresence>
      </div>

      {/* Footer */}
      <div
        className="flex items-center justify-between gap-3 px-6 py-3.5"
        style={{
          borderTop: "1px solid var(--border-subtle)",
          backgroundColor: "var(--bg-elevated)",
        }}
      >
        <div>
          {step > 0 ? (
            <button
              type="button"
              disabled={isBusy}
              onClick={() => goToStep((step - 1) as WizardStep)}
              className="orion-btn-secondary px-3.5 py-1.5 text-[12.5px]"
            >
              <ArrowLeft className="h-3.5 w-3.5" />
              {tr("上一步", "Back")}
            </button>
          ) : (
            <span className="text-[11.5px]" style={{ color: "var(--text-muted)" }}>
              {tr("后续可随时在「设置中心」修改", "You can change these anytime in Settings")}
            </span>
          )}
        </div>

        <div className="flex items-center gap-2">
          {step === 0 ? (
            <button
              type="button"
              onClick={() => goToStep(1)}
              className="orion-btn-primary px-4 py-1.5 text-[12.5px]"
            >
              {tr("下一步", "Next")}
              <ArrowRight className="h-3.5 w-3.5" />
            </button>
          ) : step === 1 ? (
            <>
              {lineName.trim() ? (
                <>
                  <button
                    type="button"
                    disabled={isBusy}
                    onClick={() => goToStep(2)}
                    className="orion-btn-ghost px-3 py-1.5 text-[12px]"
                  >
                    {tr("不保存，直接继续", "Continue without saving")}
                  </button>
                  <button
                    type="button"
                    disabled={isBusy}
                    onClick={() => void handleNextFromResearchLines()}
                    className="orion-btn-primary px-4 py-1.5 text-[12.5px]"
                  >
                    {addingTopic ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Check className="h-3.5 w-3.5" />
                    )}
                    {tr("添加并继续", "Add & Next")}
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  disabled={isBusy}
                  onClick={() => goToStep(2)}
                  className="orion-btn-primary px-4 py-1.5 text-[12.5px]"
                >
                  {topics.length === 0
                    ? tr("跳过，下一步", "Skip & Next")
                    : tr("下一步", "Next")}
                  <ArrowRight className="h-3.5 w-3.5" />
                </button>
              )}
            </>
          ) : (
            <button
              type="button"
              disabled={isBusy}
              onClick={() => void handleFinish(false)}
              className="orion-btn-primary px-4 py-1.5 text-[13px]"
            >
              {saving ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Check className="h-3.5 w-3.5" />
              )}
              {tr("进入工作台", "Get Started")}
            </button>
          )}
        </div>
      </div>
    </SpringModal>
  );
}
