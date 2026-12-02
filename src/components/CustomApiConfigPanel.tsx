import { useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  Check,
  CheckCircle2,
  KeyRound,
  Loader2,
  Plus,
  PlugZap,
  RefreshCw,
  Search,
  Sparkles,
  X,
} from "lucide-react";
import type { AiModelOption, CustomApiTestResponse } from "../types/orion";
import { aiListModels, aiTestCustomApi, isTauriRuntime } from "../lib/tauri";
import { Badge, cn, getErrorMessage } from "./SharedUi";
import { AnimatedNumber, MotionCollapse } from "./Motion";
import { useToast } from "./ToastContext";
import { useI18n } from "./I18nContext";

export interface CustomApiPreset {
  id: string;
  label: string;
  baseUrl: string;
  suggestedModel: string;
  keyOptional?: boolean;
}

export const CUSTOM_API_PRESETS: CustomApiPreset[] = [
  {
    id: "openai",
    label: "OpenAI",
    baseUrl: "https://api.openai.com/v1",
    suggestedModel: "gpt-4o",
  },
  {
    id: "gemini",
    label: "Google Gemini",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
    suggestedModel: "gemini-2.5-flash",
  },
  {
    id: "deepseek",
    label: "DeepSeek",
    baseUrl: "https://api.deepseek.com/v1",
    suggestedModel: "deepseek-chat",
  },
  {
    id: "openrouter",
    label: "OpenRouter",
    baseUrl: "https://openrouter.ai/api/v1",
    suggestedModel: "openai/gpt-4o",
  },
  {
    id: "siliconflow",
    label: "SiliconFlow",
    baseUrl: "https://api.siliconflow.cn/v1",
    suggestedModel: "Qwen/Qwen2.5-72B-Instruct",
  },
  {
    id: "ollama",
    label: "Ollama 本地",
    baseUrl: "http://localhost:11434/v1",
    suggestedModel: "llama3.1:8b",
    keyOptional: true,
  },
  {
    id: "relay",
    label: "自定义中转",
    baseUrl: "",
    suggestedModel: "gpt-4o",
  },
];

export interface CustomApiConfigPanelProps {
  baseUrl: string;
  onBaseUrlChange: (url: string) => void;
  apiKeyInput: string;
  onApiKeyInputChange: (val: string) => void;
  apiKeySet: boolean;
  onClearApiKey?: () => Promise<void> | void;
  model: string;
  onModelChange: (model: string) => void;
  savedModels: string[];
  onSavedModelsChange: (models: string[]) => void;
  /** Optional callback to immediately persist a newly added manual model to settings */
  onSaveManualModel?: (modelId: string, nextSavedModels: string[]) => Promise<void> | void;
  compact?: boolean;
  className?: string;
}

export function CustomApiConfigPanel({
  baseUrl,
  onBaseUrlChange,
  apiKeyInput,
  onApiKeyInputChange,
  apiKeySet,
  onClearApiKey,
  model,
  onModelChange,
  savedModels,
  onSavedModelsChange,
  onSaveManualModel,
  compact = false,
  className,
}: CustomApiConfigPanelProps) {
  const toast = useToast();
  const { tr } = useI18n();
  const manualModelInputRef = useRef<HTMLInputElement | null>(null);

  const [discovering, setDiscovering] = useState(false);
  const [testing, setTesting] = useState(false);
  const [discoveredModels, setDiscoveredModels] = useState<AiModelOption[]>([]);
  const [discoveryState, setDiscoveryState] = useState<"idle" | "ok" | "fallback">("idle");
  const [discoveryMessage, setDiscoveryMessage] = useState<string | null>(null);
  const [modelSearch, setModelSearch] = useState("");
  const [testResult, setTestResult] = useState<CustomApiTestResponse | null>(null);
  const [clearingKey, setClearingKey] = useState(false);

  const isLocalOllama =
    baseUrl.toLowerCase().includes("localhost:11434") ||
    baseUrl.toLowerCase().includes("127.0.0.1:11434");

  const activePresetId = useMemo(() => {
    const norm = baseUrl.trim().replace(/\/+$/, "").toLowerCase();
    if (!norm) return "relay";
    const found = CUSTOM_API_PRESETS.find(
      (p) => p.baseUrl && p.baseUrl.replace(/\/+$/, "").toLowerCase() === norm,
    );
    return found ? found.id : "relay";
  }, [baseUrl]);

  const filteredDiscovered = useMemo(() => {
    const q = modelSearch.trim().toLowerCase();
    if (!q) return discoveredModels;
    return discoveredModels.filter(
      (m) => m.id.toLowerCase().includes(q) || m.label.toLowerCase().includes(q),
    );
  }, [discoveredModels, modelSearch]);

  const focusManualInput = () => {
    window.setTimeout(() => {
      manualModelInputRef.current?.focus();
      manualModelInputRef.current?.select();
    }, 40);
  };

  const handleSelectPreset = (preset: CustomApiPreset) => {
    if (preset.id === "relay") {
      onBaseUrlChange("");
    } else {
      onBaseUrlChange(preset.baseUrl);
      if (!model.trim()) {
        onModelChange(preset.suggestedModel);
      }
    }
    setDiscoveryState("idle");
    setDiscoveryMessage(null);
    setTestResult(null);
  };

  const getPresetLabel = (preset: CustomApiPreset): string => {
    if (preset.id === "ollama") return tr("Ollama 本地", "Ollama Local");
    if (preset.id === "relay") return tr("自定义中转", "Custom Proxy");
    return preset.label;
  };

  const handleDiscoverModels = async () => {
    if (!isTauriRuntime()) {
      toast.warning(
        tr(
          "请在桌面端运行以连接 API 发现模型",
          "Run in the desktop app to discover models from your API",
        ),
      );
      return;
    }
    if (!baseUrl.trim()) {
      toast.warning(tr("请先填写 Base URL", "Please enter a Base URL first"));
      return;
    }
    setDiscovering(true);
    setDiscoveryMessage(null);
    try {
      const res = await aiListModels({
        provider: "custom_api",
        baseUrl: baseUrl.trim(),
        apiKey: apiKeyInput.trim() || undefined,
      });

      const remoteModels = (res.models ?? []).filter((m) => m.source === "discovered");
      const allModels = remoteModels.length > 0 ? remoteModels : res.models ?? [];

      if (res.discoveryOk && allModels.length > 0) {
        setDiscoveredModels(allModels);
        setDiscoveryState("ok");
        setDiscoveryMessage(
          tr(
            "已自动识别 {count} 个可用模型，点击下方列表即可选用。",
            "Detected {count} available models. Click one below to select it.",
            { count: allModels.length },
          ),
        );
        if (!model.trim() && allModels[0]?.id) {
          onModelChange(allModels[0].id);
        }
        toast.success(
          tr("自动识别到 {count} 个模型", "Detected {count} models", { count: allModels.length }),
        );
      } else {
        setDiscoveredModels([]);
        setDiscoveryState("fallback");
        const detail = res.error ? ` (${res.error})` : "";
        setDiscoveryMessage(
          `${tr(
            "未能自动识别模型列表，请手动填写模型名称",
            "Could not auto-discover models. Enter a model ID manually.",
          )}${detail}`,
        );
        toast.warning(
          tr(
            "未能自动识别模型列表，请手动填写模型名称",
            "Could not auto-discover models. Enter a model ID manually.",
          ),
        );
        focusManualInput();
      }
    } catch (err) {
      setDiscoveredModels([]);
      setDiscoveryState("fallback");
      const msg = getErrorMessage(err);
      setDiscoveryMessage(
        `${tr(
          "未能自动识别模型列表，请手动填写模型名称",
          "Could not auto-discover models. Enter a model ID manually.",
        )} (${msg})`,
      );
      toast.warning(
        tr(
          "未能自动识别模型列表，请手动填写模型名称",
          "Could not auto-discover models. Enter a model ID manually.",
        ),
      );
      focusManualInput();
    } finally {
      setDiscovering(false);
    }
  };

  const handleTestConnection = async () => {
    if (!isTauriRuntime()) {
      toast.warning(tr("请在桌面端运行以测试连接", "Run in the desktop app to test connection"));
      return;
    }
    if (!baseUrl.trim()) {
      toast.warning(tr("请先填写 Base URL", "Please enter a Base URL first"));
      return;
    }
    setTesting(true);
    setTestResult(null);
    try {
      const res = await aiTestCustomApi({
        baseUrl: baseUrl.trim(),
        apiKey: apiKeyInput.trim() || undefined,
        model: model.trim() || undefined,
      });
      setTestResult(res);

      if (res.discoveryOk && res.models && res.models.length > 0) {
        setDiscoveredModels(res.models);
        setDiscoveryState("ok");
        setDiscoveryMessage(
          tr(
            "连接成功并自动识别 {count} 个模型。",
            "Connected and detected {count} models.",
            { count: res.models.length },
          ),
        );
        if (!model.trim() && res.models[0]?.id) {
          onModelChange(res.models[0].id);
        }
      } else if (!res.discoveryOk) {
        setDiscoveryState("fallback");
        setDiscoveryMessage(
          tr(
            "未能自动识别模型列表，请手动填写模型名称（支持直接调用对话接口）。",
            "Could not auto-discover models. Enter a model ID manually (direct chat calls still work).",
          ),
        );
        if (!model.trim()) focusManualInput();
      }

      if (res.ok) {
        toast.success(
          res.message ||
            tr("连接测试通过 ({ms}ms)", "Connection verified ({ms}ms)", { ms: res.latencyMs }),
        );
      } else {
        toast.error(res.message || tr("API 连接测试失败", "API connection test failed"));
      }
    } catch (err) {
      const msg = getErrorMessage(err);
      setTestResult({
        ok: false,
        discoveryOk: false,
        models: [],
        latencyMs: 0,
        message: msg,
      });
      toast.error(msg, tr("连接测试失败", "Connection test failed"));
    } finally {
      setTesting(false);
    }
  };

  const handleSaveToCommonModels = async () => {
    const clean = model.trim();
    if (!clean) {
      toast.warning(tr("请先在输入框填写模型名称", "Enter a model ID first"));
      focusManualInput();
      return;
    }
    const nextList = Array.from(new Set([clean, ...savedModels]));
    onSavedModelsChange(nextList);
    if (onSaveManualModel) {
      await onSaveManualModel(clean, nextList);
    } else {
      toast.success(
        tr("已将 {model} 加入常用模型列表", "Added {model} to saved models", { model: clean }),
      );
    }
  };

  const handleRemoveSavedModel = (target: string) => {
    const nextList = savedModels.filter((m) => m !== target);
    onSavedModelsChange(nextList);
  };

  const handleClearKeyClick = async () => {
    if (!onClearApiKey) return;
    setClearingKey(true);
    try {
      await onClearApiKey();
    } finally {
      setClearingKey(false);
    }
  };

  const highlightManual = discoveryState === "fallback";

  return (
    <div
      className={cn(
        "space-y-4 rounded-xl border",
        compact ? "p-3.5" : "p-4",
        className,
      )}
      style={{
        backgroundColor: "var(--bg-elevated)",
        borderColor: "var(--border-subtle)",
      }}
    >
      {/* 1. Quick Provider Presets */}
      <div>
        <div className="mb-1.5 text-[11.5px] font-medium" style={{ color: "var(--text-secondary)" }}>
          {tr("快速预设（OpenAI 兼容接口）", "Quick Presets (OpenAI-Compatible)")}
        </div>
        <div className="flex flex-wrap gap-1.5">
          {CUSTOM_API_PRESETS.map((preset) => {
            const active = activePresetId === preset.id;
            return (
              <button
                key={preset.id}
                type="button"
                onClick={() => handleSelectPreset(preset)}
                className="rounded-lg border px-2.5 py-1 text-[11.5px] font-medium transition-colors"
                style={{
                  backgroundColor: active ? "var(--accent-soft)" : "var(--bg-surface)",
                  borderColor: active ? "var(--accent)" : "var(--border-subtle)",
                  color: active ? "var(--accent)" : "var(--text-secondary)",
                }}
              >
                {getPresetLabel(preset)}
              </button>
            );
          })}
        </div>
      </div>

      {/* 2. Base URL & API Key */}
      <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
        <div>
          <label
            className="mb-1.5 block text-[12px] font-medium"
            style={{ color: "var(--text-secondary)" }}
          >
            API Base URL *
          </label>
          <input
            type="url"
            value={baseUrl}
            onChange={(e) => onBaseUrlChange(e.target.value)}
            placeholder="https://api.openai.com/v1"
            className="orion-input w-full px-3 py-2 font-mono text-[12.5px]"
          />
          <p className="mt-1 text-[11px]" style={{ color: "var(--text-muted)" }}>
            {tr(
              "支持自动补全 /v1，兼容官方、中转站与本地 Ollama",
              "Auto-appends /v1; works with official endpoints, proxies, and local Ollama",
            )}
          </p>
        </div>

        <div>
          <div className="mb-1.5 flex items-center justify-between gap-2">
            <label
              className="text-[12px] font-medium"
              style={{ color: "var(--text-secondary)" }}
            >
              {isLocalOllama
                ? tr("API Key（只写不回显 · Ollama 可留空）", "API Key (write-only · optional for Ollama)")
                : tr("API Key（只写不回显）", "API Key (write-only)")}
            </label>
            {apiKeySet && (
              <div className="flex items-center gap-1.5">
                <Badge variant="emerald" size="xs">
                  <KeyRound className="h-2.5 w-2.5" />
                  {tr("已保存", "Saved")}
                </Badge>
                {onClearApiKey && (
                  <button
                    type="button"
                    disabled={clearingKey}
                    onClick={() => void handleClearKeyClick()}
                    className="text-[11px] hover:underline disabled:opacity-50"
                    style={{ color: "var(--danger)" }}
                  >
                    {clearingKey ? tr("清除中...", "Clearing...") : tr("清除密钥", "Clear Key")}
                  </button>
                )}
              </div>
            )}
          </div>
          <input
            type="password"
            value={apiKeyInput}
            onChange={(e) => onApiKeyInputChange(e.target.value)}
            autoComplete="new-password"
            placeholder={
              apiKeySet
                ? tr("已安全保存（留空保持不变，输入将覆盖）", "Saved securely (leave blank to keep)")
                : isLocalOllama
                  ? tr("本地 Ollama 可留空", "Optional for local Ollama")
                  : "sk-..."
            }
            className="orion-input w-full px-3 py-2 font-mono text-[12.5px]"
          />
        </div>
      </div>

      {/* 3. Auto-Discovery & Test Connection Action Bar */}
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          disabled={discovering || !baseUrl.trim()}
          onClick={() => void handleDiscoverModels()}
          className="orion-btn-secondary px-3 py-1.5 text-[12px]"
        >
          {discovering ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          ) : (
            <RefreshCw className="h-3.5 w-3.5" />
          )}
          {tr("自动识别模型", "Discover Models")}
        </button>

        <button
          type="button"
          disabled={testing || !baseUrl.trim()}
          onClick={() => void handleTestConnection()}
          className="orion-btn-secondary px-3 py-1.5 text-[12px]"
        >
          {testing ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          ) : (
            <PlugZap className="h-3.5 w-3.5" />
          )}
          {tr("测试连接", "Test Connection")}
        </button>

        {testResult && (
          <span
            className="inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-[11.5px]"
            style={{
              backgroundColor: testResult.ok ? "var(--emerald-soft)" : "var(--danger-soft)",
              borderColor: testResult.ok ? "var(--emerald-border)" : "var(--danger-border)",
              color: testResult.ok ? "var(--emerald)" : "var(--danger)",
            }}
          >
            {testResult.ok ? (
              <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
            ) : (
              <AlertCircle className="h-3.5 w-3.5 shrink-0" />
            )}
            <span>
              {testResult.message}
              {testResult.latencyMs > 0 && (
                <>
                  {" ("}
                  <AnimatedNumber value={testResult.latencyMs} suffix="ms" />
                  {")"}
                </>
              )}
            </span>
          </span>
        )}
      </div>

      {/* 4. Auto-Discovered Models Picker (when discovery succeeds & non-empty) */}
      <MotionCollapse open={discoveryState === "ok" && discoveredModels.length > 0}>
        <div
          className="space-y-2 rounded-xl border p-3"
          style={{
            backgroundColor: "var(--bg-surface)",
            borderColor: "var(--emerald-border)",
          }}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span
              className="inline-flex items-center gap-1.5 text-[12px] font-medium"
              style={{ color: "var(--emerald)" }}
            >
              <Sparkles className="h-3.5 w-3.5" />
              <span>
                {tr("已自动识别 ", "Detected ")}
                <AnimatedNumber value={discoveredModels.length} className="font-semibold" />
                {tr(" 个可用模型", " available models")}
                {modelSearch.trim() ? (
                  <>
                    {tr(" · 匹配 ", " · matching ")}
                    <AnimatedNumber value={filteredDiscovered.length} />
                  </>
                ) : (
                  tr("，点击下方列表即可选用", " — click one below to select")
                )}
              </span>
            </span>
            <div className="relative w-48">
              <Search
                className="pointer-events-none absolute top-1/2 left-2.5 h-3 w-3 -translate-y-1/2"
                style={{ color: "var(--text-muted)" }}
              />
              <input
                type="text"
                value={modelSearch}
                onChange={(e) => setModelSearch(e.target.value)}
                placeholder={tr("筛选识别的模型...", "Filter detected models...")}
                className="orion-input h-7 w-full pr-2 pl-7 text-[11.5px]"
              />
            </div>
          </div>

          <div className="max-h-40 grid grid-cols-1 gap-1 overflow-y-auto pr-1 sm:grid-cols-2">
            {filteredDiscovered.map((m) => {
              const selected = model.trim() === m.id;
              return (
                <button
                  key={m.id}
                  type="button"
                  data-ripple="true"
                  onClick={() => onModelChange(m.id)}
                  className="flex items-center justify-between gap-1.5 rounded-lg border px-2.5 py-1.5 text-left font-mono text-[11.5px] transition-colors"
                  style={{
                    backgroundColor: selected ? "var(--accent-soft)" : "var(--bg-elevated)",
                    borderColor: selected ? "var(--accent)" : "var(--border-subtle)",
                    color: selected ? "var(--accent)" : "var(--text-primary)",
                  }}
                >
                  <span className="truncate">{m.id}</span>
                  {selected && <Check className="h-3.5 w-3.5 shrink-0" />}
                </button>
              );
            })}
            {filteredDiscovered.length === 0 && (
              <div className="col-span-full py-2 text-center text-[11.5px]" style={{ color: "var(--text-muted)" }}>
                {tr(
                  "未找到匹配 “{q}” 的模型，可直接在下方手动填写",
                  'No models matching "{q}". Enter a model ID below.',
                  { q: modelSearch.trim() },
                )}
              </div>
            )}
          </div>
        </div>
      </MotionCollapse>

      {/* 5. CRITICAL Manual Model Input Fallback (ALWAYS available; prominently highlighted on failure) */}
      <div
        className="space-y-2 rounded-xl border p-3.5 transition-all"
        style={{
          backgroundColor: highlightManual ? "var(--amber-soft)" : "var(--bg-surface)",
          borderColor: highlightManual ? "var(--amber)" : "var(--border-subtle)",
          boxShadow: highlightManual ? "0 0 0 2px var(--amber-soft)" : undefined,
        }}
      >
        <MotionCollapse open={highlightManual}>
          <div className="flex items-start gap-2 pb-1 text-[12px] font-medium" style={{ color: "var(--amber)" }}>
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
            <span>
              {discoveryMessage ||
                tr(
                  "未能自动识别模型列表，请手动填写模型名称",
                  "Could not auto-discover models. Enter a model ID manually.",
                )}
            </span>
          </div>
        </MotionCollapse>

        <div className="flex items-center justify-between gap-2">
          <label
            className="text-[12px] font-semibold"
            style={{ color: "var(--text-primary)" }}
          >
            {tr("手动填写模型名称 (Model ID) *", "Model ID *")}
          </label>
          <span className="text-[11px]" style={{ color: "var(--text-muted)" }}>
            {tr("支持任意模型名", "Any model ID supported")}
          </span>
        </div>

        <div className="flex flex-wrap gap-2 sm:flex-nowrap">
          <input
            ref={manualModelInputRef}
            type="text"
            value={model}
            onChange={(e) => onModelChange(e.target.value)}
            placeholder={tr(
              "例如：gpt-4o / deepseek-chat / claude-sonnet-4 / llama3.1:8b",
              "e.g., gpt-4o / deepseek-chat / claude-sonnet-4 / llama3.1:8b",
            )}
            className="orion-input flex-1 px-3 py-2 font-mono text-[12.5px]"
          />
          <button
            type="button"
            disabled={!model.trim()}
            onClick={() => void handleSaveToCommonModels()}
            className="orion-btn-secondary shrink-0 px-3 py-2 text-[12px]"
          >
            <Plus className="h-3.5 w-3.5" />
            {tr("保存到常用模型", "Save Model")}
          </button>
        </div>

        {/* Saved Common Models Chips */}
        {savedModels.length > 0 && (
          <div className="pt-1">
            <div className="mb-1.5 text-[11px]" style={{ color: "var(--text-muted)" }}>
              {tr("已保存常用模型（", "Saved models (")}
              <AnimatedNumber value={savedModels.length} />
              {tr(" 个 · 点击一键切换）", " · click to switch)")}
            </div>
            <div className="flex flex-wrap gap-1.5">
              {savedModels.map((item) => {
                const active = model.trim() === item;
                return (
                  <span
                    key={item}
                    className="inline-flex items-center gap-1 rounded-lg border px-2 py-0.5 font-mono text-[11.5px] transition-colors"
                    style={{
                      backgroundColor: active ? "var(--accent-soft)" : "var(--bg-elevated)",
                      borderColor: active ? "var(--accent)" : "var(--border-subtle)",
                      color: active ? "var(--accent)" : "var(--text-primary)",
                    }}
                  >
                    <button
                      type="button"
                      onClick={() => onModelChange(item)}
                      className="hover:underline"
                    >
                      {item}
                    </button>
                    <button
                      type="button"
                      onClick={() => handleRemoveSavedModel(item)}
                      className="opacity-65 hover:opacity-100"
                      aria-label={tr("移除常用模型 {item}", "Remove saved model {item}", { item })}
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </span>
                );
              })}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
