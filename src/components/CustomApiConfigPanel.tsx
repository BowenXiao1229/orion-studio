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

  const handleDiscoverModels = async () => {
    if (!isTauriRuntime()) {
      toast.warning("请在桌面端运行以连接 API 发现模型");
      return;
    }
    if (!baseUrl.trim()) {
      toast.warning("请先填写 Base URL");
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
        setDiscoveryMessage(`已自动识别 ${allModels.length} 个可用模型，点击下方列表即可选用。`);
        if (!model.trim() && allModels[0]?.id) {
          onModelChange(allModels[0].id);
        }
        toast.success(`自动识别到 ${allModels.length} 个模型`);
      } else {
        setDiscoveredModels([]);
        setDiscoveryState("fallback");
        const detail = res.error ? `（${res.error}）` : "";
        setDiscoveryMessage(`未能自动识别模型列表，请手动填写模型名称${detail}`);
        toast.warning("未能自动识别模型列表，请手动填写模型名称");
        focusManualInput();
      }
    } catch (err) {
      setDiscoveredModels([]);
      setDiscoveryState("fallback");
      const msg = getErrorMessage(err);
      setDiscoveryMessage(`未能自动识别模型列表，请手动填写模型名称（${msg}）`);
      toast.warning("未能自动识别模型列表，请手动填写模型名称");
      focusManualInput();
    } finally {
      setDiscovering(false);
    }
  };

  const handleTestConnection = async () => {
    if (!isTauriRuntime()) {
      toast.warning("请在桌面端运行以测试连接");
      return;
    }
    if (!baseUrl.trim()) {
      toast.warning("请先填写 Base URL");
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
        setDiscoveryMessage(`连接成功并自动识别 ${res.models.length} 个模型。`);
        if (!model.trim() && res.models[0]?.id) {
          onModelChange(res.models[0].id);
        }
      } else if (!res.discoveryOk) {
        setDiscoveryState("fallback");
        setDiscoveryMessage("未能自动识别模型列表，请手动填写模型名称（支持直接调用对话接口）。");
        if (!model.trim()) focusManualInput();
      }

      if (res.ok) {
        toast.success(res.message || `连接测试通过 (${res.latencyMs}ms)`);
      } else {
        toast.error(res.message || "API 连接测试失败");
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
      toast.error(msg, "连接测试失败");
    } finally {
      setTesting(false);
    }
  };

  const handleSaveToCommonModels = async () => {
    const clean = model.trim();
    if (!clean) {
      toast.warning("请先在输入框填写模型名称");
      focusManualInput();
      return;
    }
    const nextList = Array.from(new Set([clean, ...savedModels]));
    onSavedModelsChange(nextList);
    if (onSaveManualModel) {
      await onSaveManualModel(clean, nextList);
    } else {
      toast.success(`已将 ${clean} 加入常用模型列表`);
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
          快速预设（OpenAI 兼容接口）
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
                {preset.label}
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
            支持自动补全 /v1，兼容官方、中转站与本地 Ollama
          </p>
        </div>

        <div>
          <div className="mb-1.5 flex items-center justify-between gap-2">
            <label
              className="text-[12px] font-medium"
              style={{ color: "var(--text-secondary)" }}
            >
              API Key（只写不回显{isLocalOllama ? " · Ollama 可留空" : ""}）
            </label>
            {apiKeySet && (
              <div className="flex items-center gap-1.5">
                <Badge variant="emerald" size="xs">
                  <KeyRound className="h-2.5 w-2.5" />
                  已保存
                </Badge>
                {onClearApiKey && (
                  <button
                    type="button"
                    disabled={clearingKey}
                    onClick={() => void handleClearKeyClick()}
                    className="text-[11px] hover:underline disabled:opacity-50"
                    style={{ color: "var(--danger)" }}
                  >
                    {clearingKey ? "清除中..." : "清除密钥"}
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
                ? "已安全保存（留空保持不变，输入将覆盖）"
                : isLocalOllama
                  ? "本地 Ollama 可留空"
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
          自动识别模型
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
          测试连接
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
                已自动识别 <AnimatedNumber value={discoveredModels.length} className="font-semibold" /> 个可用模型
                {modelSearch.trim() ? (
                  <>
                    {" · 匹配 "}
                    <AnimatedNumber value={filteredDiscovered.length} />
                  </>
                ) : (
                  "，点击下方列表即可选用"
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
                placeholder="筛选识别的模型..."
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
                未找到匹配 “{modelSearch.trim()}” 的模型，可直接在下方手动填写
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
            <span>{discoveryMessage || "未能自动识别模型列表，请手动填写模型名称"}</span>
          </div>
        </MotionCollapse>

        <div className="flex items-center justify-between gap-2">
          <label
            className="text-[12px] font-semibold"
            style={{ color: "var(--text-primary)" }}
          >
            手动填写模型名称 (Model ID) *
          </label>
          <span className="text-[11px]" style={{ color: "var(--text-muted)" }}>
            支持任意接口模型名，无需依赖 /models 列表
          </span>
        </div>

        <div className="flex flex-wrap gap-2 sm:flex-nowrap">
          <input
            ref={manualModelInputRef}
            type="text"
            value={model}
            onChange={(e) => onModelChange(e.target.value)}
            placeholder="例如：gpt-4o / deepseek-chat / claude-sonnet-4 / llama3.1:8b"
            className="orion-input flex-1 px-3 py-2 font-mono text-[12.5px]"
          />
          <button
            type="button"
            disabled={!model.trim()}
            onClick={() => void handleSaveToCommonModels()}
            className="orion-btn-secondary shrink-0 px-3 py-2 text-[12px]"
          >
            <Plus className="h-3.5 w-3.5" />
            保存到常用模型
          </button>
        </div>

        {/* Saved Common Models Chips */}
        {savedModels.length > 0 && (
          <div className="pt-1">
            <div className="mb-1.5 text-[11px]" style={{ color: "var(--text-muted)" }}>
              已保存常用模型（<AnimatedNumber value={savedModels.length} /> 个 · 点击一键切换）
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
                      aria-label={`移除常用模型 ${item}`}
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
