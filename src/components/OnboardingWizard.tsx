import { useEffect, useState } from "react";
import { getVersion } from "@tauri-apps/api/app";
import { AnimatePresence, motion } from "motion/react";
import {
  ArrowLeft,
  ArrowRight,
  Check,
  CheckCircle2,
  Globe,
  Loader2,
  Moon,
  Sun,
  Terminal,
  User,
  X,
} from "lucide-react";
import type {
  AiProviderMode,
  AppSettings,
  CodexStatus,
  ReasoningEffort,
} from "../types/orion";
import { codexGetStatus, isTauriRuntime, settingsUpdate } from "../lib/tauri";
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

type WizardStep = 0 | 1;

const EFFORT_ITEMS: Array<{ value: ReasoningEffort; label: string }> = [
  { value: "low", label: "low" },
  { value: "medium", label: "medium" },
  { value: "high", label: "high" },
  { value: "xhigh", label: "xhigh" },
];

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
  const [saving, setSaving] = useState(false);
  const [appVersion, setAppVersion] = useState("1.5.2");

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

  // Step 2: Dual AI Provider & Desktop Preferences
  const [aiProviderMode, setAiProviderMode] = useState<AiProviderMode>("codex_cli");
  const [codexStatus, setCodexStatus] = useState<CodexStatus | null>(null);
  const [codexModel, setCodexModel] = useState("");
  const [codexEffort, setCodexEffort] = useState<ReasoningEffort>("medium");

  const [customApiBaseUrl, setCustomApiBaseUrl] = useState("");
  const [customApiKeyInput, setCustomApiKeyInput] = useState("");
  const [customApiKeySet, setCustomApiKeySet] = useState(false);
  const [customApiModel, setCustomApiModel] = useState("");
  const [customApiSavedModels, setCustomApiSavedModels] = useState<string[]>([]);

  const [closeToTray, setCloseToTray] = useState(true);

  useEffect(() => {
    if (!open) return;
    setStep(0);
    if (initialSettings) {
      setUserName(initialSettings.userName || "");
      setUserAffiliation(initialSettings.userAffiliation || "");
      setAiProviderMode(
        initialSettings.aiProviderMode === "custom_api" ? "custom_api" : "codex_cli",
      );
      setCodexModel(initialSettings.codexModel || "");
      setCodexEffort(initialSettings.codexEffort || "medium");
      setCustomApiBaseUrl(initialSettings.customApiBaseUrl || "");
      setCustomApiKeyInput("");
      setCustomApiKeySet(Boolean(initialSettings.customApiKeySet));
      setCustomApiModel(initialSettings.customApiModel || "");
      setCustomApiSavedModels(initialSettings.customApiSavedModels ?? []);
      setCloseToTray(initialSettings.closeToTray ?? true);
    }
    if (isTauriRuntime()) {
      codexGetStatus()
        .then((st) => {
          setCodexStatus(st);
          if (st.configuredModel) {
            setCodexModel((prev) => prev || st.configuredModel);
          }
        })
        .catch(() => {});
    }
  }, [open, initialSettings]);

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

  const boardPreviewTitle = userName.trim() || "Orion Studio";

  return (
    <SpringModal
      open={open}
      closeOnBackdrop={false}
      closeOnEscape={false}
      backdropStyle={{ backgroundColor: "rgba(5, 7, 11, 0.72)", backdropFilter: "blur(5px)" }}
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
            disabled={saving}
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
          className="flex items-center gap-2 px-6 py-2.5"
          style={{
            backgroundColor: "var(--bg-elevated)",
            borderBottom: "1px solid var(--border-subtle)",
          }}
        >
          {[
            { idx: 0 as WizardStep, label: tr("1. 科研署名与外观", "1. Profile & Appearance") },
            { idx: 1 as WizardStep, label: tr("2. AI 推理引擎与偏好", "2. AI Engine & Preferences") },
          ].map((item, i) => {
            const active = step === item.idx;
            const passed = step > item.idx;
            return (
              <button
                key={item.idx}
                type="button"
                data-ripple="true"
                onClick={() => setStep(item.idx)}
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
                  {i === 0 && (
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
                initial={{ opacity: 0, x: -10 }}
                animate={{ opacity: 1, x: 0 }}
                exit={{ opacity: 0, x: -10 }}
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
                        {tr("深色科研舱", "Dark Mode")}
                      </div>
                      <div className="text-[11px]" style={{ color: "var(--text-muted)" }}>
                        {tr("PhD Studio 高密度暗色", "PhD Studio high-density dark")}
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
                        {tr("浅色实验笔记", "Light Mode")}
                      </div>
                      <div className="text-[11px]" style={{ color: "var(--text-muted)" }}>
                        {tr("ScholarFlow 清爽亮色", "ScholarFlow crisp light")}
                      </div>
                    </div>
                  </button>
                </div>
              </div>
            </motion.div>
          ) : (
            <motion.div
              key="onboarding-step-1"
              initial={{ opacity: 0, x: 10 }}
              animate={{ opacity: 1, x: 0 }}
              exit={{ opacity: 0, x: 10 }}
              transition={{ duration: 0.18, ease: ORION_EASE_OUT_EXPO }}
              className="space-y-4"
            >
              {/* Dual Provider Segmented Switcher */}
              <div
                className="grid grid-cols-1 gap-1.5 rounded-xl border p-1 sm:grid-cols-2"
                style={{
                  backgroundColor: "var(--bg-canvas)",
                  borderColor: "var(--border-subtle)",
                }}
              >
                <button
                  type="button"
                  data-ripple="true"
                  onClick={() => setAiProviderMode("codex_cli")}
                  className="relative flex items-center justify-center gap-1.5 rounded-lg px-3 py-2 text-[12.5px] font-medium transition-colors"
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
                  <Terminal className="relative z-10 h-3.5 w-3.5" />
                  <span className="relative z-10">
                    {tr("GPT (ChatGPT / Codex 登录)", "GPT (ChatGPT / Codex)")}
                  </span>
                </button>

                <button
                  type="button"
                  data-ripple="true"
                  onClick={() => setAiProviderMode("custom_api")}
                  className="relative flex items-center justify-center gap-1.5 rounded-lg px-3 py-2 text-[12.5px] font-medium transition-colors"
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
                  <Globe className="relative z-10 h-3.5 w-3.5" />
                  <span className="relative z-10">
                    {tr("自定义 API (OpenAI 兼容)", "Custom API (OpenAI-Compatible)")}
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
                  <div className="text-[13px] font-semibold" style={{ color: "var(--text-primary)" }}>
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
                disabled={saving}
                onClick={() => setStep(0)}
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
                onClick={() => setStep(1)}
                className="orion-btn-primary px-4 py-1.5 text-[12.5px]"
              >
                {tr("下一步", "Next")}
                <ArrowRight className="h-3.5 w-3.5" />
              </button>
            ) : (
              <button
                type="button"
                disabled={saving}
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
