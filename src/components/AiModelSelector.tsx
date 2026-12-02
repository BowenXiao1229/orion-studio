import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { motion } from "motion/react";
import {
  AlertCircle,
  Check,
  ChevronDown,
  Cpu,
  Globe,
  Loader2,
  Plus,
  RefreshCw,
  Search,
  Settings,
  Sparkles,
  Terminal,
  X,
} from "lucide-react";
import type { AiModelOption, AiProviderMode } from "../types/orion";
import {
  agyRefreshModels,
  aiGetStatus,
  aiListModels,
  codexGetStatus,
  isTauriRuntime,
  settingsGetAll,
  settingsUpdate,
} from "../lib/tauri";
import { MotionCollapse, MotionPopover, ORION_SPRING_PILL } from "./Motion";
import { cn } from "./SharedUi";
import { useI18n } from "./I18nContext";

export interface AiModelSelectorProps {
  /** Currently selected model slug */
  value: string;
  /** Called when user picks or enters a model slug */
  onChange: (modelId: string) => void;
  /** Optional explicit provider lock; if omitted, follows global activeProvider and allows quick switch */
  provider?: AiProviderMode;
  /** Allow switching global AI provider right inside the dropdown (default true when provider prop is omitted) */
  allowProviderSwitch?: boolean;
  /** Compact inline pill vs full-width form field */
  variant?: "inline" | "field";
  /** Popover horizontal alignment */
  align?: "left" | "right";
  disabled?: boolean;
  /** Automatically save newly typed custom model slugs to app_settings (default true) */
  persistManualModel?: boolean;
  /** Persist selected model globally as default model when changed (default false) */
  persistSelection?: boolean;
  placeholder?: string;
  className?: string;
  /** Optional shortcut to jump to Settings */
  onOpenSettings?: () => void;
}

const SOURCE_LABELS: Record<string, readonly [string, string]> = {
  cache: ["本地", "Local"],
  discovered: ["已识别", "Detected"],
  config: ["默认", "Default"],
  manual: ["手动", "Manual"],
  preset: ["推荐", "Preset"],
};

const FALLBACK_GPT_MODELS: AiModelOption[] = [
  {
    id: "gpt-5.4",
    label: "GPT-5.4",
    provider: "codex_cli",
    source: "preset",
    supportedEfforts: ["low", "medium", "high", "xhigh"],
  },
  {
    id: "gpt-5.3-codex",
    label: "GPT-5.3 Codex",
    provider: "codex_cli",
    source: "preset",
    supportedEfforts: ["low", "medium", "high", "xhigh"],
  },
  {
    id: "gpt-5.2-codex",
    label: "GPT-5.2 Codex",
    provider: "codex_cli",
    source: "preset",
    supportedEfforts: ["low", "medium", "high"],
  },
  {
    id: "gpt-5-mini",
    label: "GPT-5 Mini",
    provider: "codex_cli",
    source: "preset",
    supportedEfforts: ["low", "medium", "high"],
  },
  {
    id: "o3",
    label: "o3",
    provider: "codex_cli",
    source: "preset",
    supportedEfforts: ["low", "medium", "high"],
  },
];

const FALLBACK_AGY_MODELS: AiModelOption[] = [
  {
    id: "gemini-4-hydrogen-medium",
    label: "Gemini 4 Hydrogen (Medium)",
    provider: "antigravity_cli",
    source: "preset",
    supportedEfforts: ["low", "medium", "high"],
  },
  {
    id: "gemini-4-hydrogen-high",
    label: "Gemini 4 Hydrogen (High)",
    provider: "antigravity_cli",
    source: "preset",
    supportedEfforts: ["low", "medium", "high"],
  },
  {
    id: "gemini-4-hydrogen-low",
    label: "Gemini 4 Hydrogen (Low)",
    provider: "antigravity_cli",
    source: "preset",
    supportedEfforts: ["low", "medium", "high"],
  },
  {
    id: "gemini-4-carbon-medium",
    label: "Gemini 4 Carbon (Medium)",
    provider: "antigravity_cli",
    source: "preset",
    supportedEfforts: ["low", "medium", "high"],
  },
  {
    id: "gemini-4-carbon-high",
    label: "Gemini 4 Carbon (High)",
    provider: "antigravity_cli",
    source: "preset",
    supportedEfforts: ["low", "medium", "high"],
  },
  {
    id: "gemini-4-neon-medium",
    label: "Gemini 4 Neon (Medium)",
    provider: "antigravity_cli",
    source: "preset",
    supportedEfforts: ["low", "medium", "high"],
  },
  {
    id: "gemini-4-neon-high",
    label: "Gemini 4 Neon (High)",
    provider: "antigravity_cli",
    source: "preset",
    supportedEfforts: ["low", "medium", "high"],
  },
];

function normalizeProvider(raw?: string | null): AiProviderMode {
  const v = (raw ?? "").trim().toLowerCase();
  if (v === "custom_api") return "custom_api";
  if (v === "antigravity_cli" || v === "agy" || v === "gemini_cli") {
    return "antigravity_cli";
  }
  return "codex_cli";
}

export function AiModelSelector({
  value,
  onChange,
  provider: lockedProvider,
  allowProviderSwitch,
  variant = "inline",
  align = "left",
  disabled = false,
  persistManualModel = true,
  persistSelection = false,
  placeholder,
  className,
  onOpenSettings,
}: AiModelSelectorProps) {
  const { tr } = useI18n();
  const selectorUid = useId();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const manualInputRef = useRef<HTMLInputElement | null>(null);

  const [open, setOpen] = useState(false);
  const [detectedProvider, setDetectedProvider] = useState<AiProviderMode>(
    lockedProvider ?? "codex_cli",
  );
  const activeProvider: AiProviderMode = lockedProvider ?? detectedProvider;
  const canSwitchProvider = allowProviderSwitch ?? !lockedProvider;

  const [fetchedModels, setFetchedModels] = useState<AiModelOption[]>(() =>
    isTauriRuntime()
      ? []
      : lockedProvider === "antigravity_cli"
        ? FALLBACK_AGY_MODELS
        : FALLBACK_GPT_MODELS,
  );
  const [loadingModels, setLoadingModels] = useState(false);
  const [switchingProvider, setSwitchingProvider] = useState(false);
  const [discoveryFailed, setDiscoveryFailed] = useState(false);
  const [discoveryError, setDiscoveryError] = useState<string | null>(null);

  const [searchQuery, setSearchQuery] = useState("");
  const [manualOpen, setManualOpen] = useState(false);
  const [manualDraft, setManualDraft] = useState("");
  const [savingManual, setSavingManual] = useState(false);

  const fetchModelsFor = useCallback(
    async (overrideProvider?: AiProviderMode, forceRefresh = false) => {
      if (!isTauriRuntime()) {
        const target = overrideProvider ?? lockedProvider ?? "codex_cli";
        setFetchedModels(target === "antigravity_cli" ? FALLBACK_AGY_MODELS : FALLBACK_GPT_MODELS);
        setDiscoveryFailed(false);
        return;
      }

      setLoadingModels(true);
      setDiscoveryError(null);
      try {
        let targetProvider: AiProviderMode = overrideProvider ?? lockedProvider ?? "codex_cli";
        if (!overrideProvider && !lockedProvider) {
          try {
            const st = await aiGetStatus();
            targetProvider = normalizeProvider(st.activeProvider);
            setDetectedProvider(targetProvider);
          } catch {
            // fallback to settings
            try {
              const s = await settingsGetAll();
              targetProvider = normalizeProvider(s.aiProviderMode);
              setDetectedProvider(targetProvider);
            } catch {
              targetProvider = "codex_cli";
            }
          }
        }

        const res =
          targetProvider === "antigravity_cli" && forceRefresh
            ? await agyRefreshModels()
            : await aiListModels({ provider: targetProvider });
        const list = res?.models ?? [];

        if (targetProvider === "custom_api") {
          setFetchedModels(list);
          const failed = !res?.discoveryOk || list.length === 0;
          setDiscoveryFailed(failed);
          setDiscoveryError(res?.error || null);
          if (failed) {
            setManualOpen(true);
          }
        } else if (targetProvider === "antigravity_cli") {
          setDiscoveryFailed(false);
          setDiscoveryError(res?.error || null);
          setFetchedModels(list.length > 0 ? list : FALLBACK_AGY_MODELS);
        } else {
          setDiscoveryFailed(false);
          if (list.length > 0) {
            setFetchedModels(list);
          } else {
            setFetchedModels(FALLBACK_GPT_MODELS);
          }
        }
      } catch (err) {
        const target = overrideProvider ?? lockedProvider ?? detectedProvider;
        if (target === "custom_api") {
          setFetchedModels([]);
          setDiscoveryFailed(true);
          setDiscoveryError(err instanceof Error ? err.message : String(err));
          setManualOpen(true);
        } else if (target === "antigravity_cli") {
          setDiscoveryFailed(false);
          setFetchedModels(FALLBACK_AGY_MODELS);
        } else {
          try {
            const st = await codexGetStatus();
            const list = [...FALLBACK_GPT_MODELS];
            if (st.configuredModel && !list.some((m) => m.id === st.configuredModel)) {
              list.unshift({
                id: st.configuredModel,
                label: st.configuredModel,
                provider: "codex_cli",
                source: "config",
                supportedEfforts: ["low", "medium", "high", "xhigh"],
              });
            }
            setFetchedModels(list);
          } catch {
            setFetchedModels(FALLBACK_GPT_MODELS);
          }
        }
      } finally {
        setLoadingModels(false);
      }
    },
    [lockedProvider, detectedProvider],
  );

  useEffect(() => {
    void fetchModelsFor(lockedProvider);
    const onUpdated = () => void fetchModelsFor(lockedProvider);
    window.addEventListener("orion:ai-updated", onUpdated);
    window.addEventListener("orion:settings-updated", onUpdated);
    return () => {
      window.removeEventListener("orion:ai-updated", onUpdated);
      window.removeEventListener("orion:settings-updated", onUpdated);
    };
  }, [fetchModelsFor, lockedProvider]);

  // Close popover on outside click / Escape
  useEffect(() => {
    if (!open) return;
    const onMouseDown = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setOpen(false);
      }
    };
    window.addEventListener("mousedown", onMouseDown);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("mousedown", onMouseDown);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open]);

  useEffect(() => {
    if (open && manualOpen) {
      const id = window.setTimeout(() => manualInputRef.current?.focus(), 40);
      return () => window.clearTimeout(id);
    }
  }, [open, manualOpen]);

  const mergedModels = useMemo(() => {
    const map = new Map<string, AiModelOption>();
    for (const m of fetchedModels) {
      const id = m.id.trim();
      if (!id) continue;
      if (!map.has(id)) {
        map.set(id, { ...m, id, label: m.label || id });
      }
    }
    const active = value.trim();
    if (active && !map.has(active)) {
      map.set(active, {
        id: active,
        label: active,
        provider: activeProvider,
        source: "manual",
        supportedEfforts: [],
      });
    }
    return Array.from(map.values());
  }, [fetchedModels, value, activeProvider]);

  const filteredModels = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return mergedModels;
    return mergedModels.filter(
      (m) => m.id.toLowerCase().includes(q) || m.label.toLowerCase().includes(q),
    );
  }, [mergedModels, searchQuery]);

  const handleSwitchProvider = async (nextProvider: AiProviderMode) => {
    if (nextProvider === activeProvider || !canSwitchProvider || switchingProvider) return;
    setSwitchingProvider(true);
    setDetectedProvider(nextProvider);
    setSearchQuery("");
    try {
      if (isTauriRuntime()) {
        const updated = await settingsUpdate({ ai_provider_mode: nextProvider });
        const nextModel =
          nextProvider === "custom_api"
            ? updated.customApiModel || updated.customApiSavedModels?.[0] || ""
            : nextProvider === "antigravity_cli"
              ? updated.agyModel || updated.agySavedModels?.[0] || "gemini-4-hydrogen-medium"
              : updated.codexModel || "gpt-5.4";
        onChange(nextModel);
        window.dispatchEvent(new Event("orion:ai-updated"));
      }
      await fetchModelsFor(nextProvider);
    } catch {
      // ignore
    } finally {
      setSwitchingProvider(false);
    }
  };

  const handleSelectModel = async (modelId: string) => {
    const clean = modelId.trim();
    if (!clean) return;
    onChange(clean);
    setOpen(false);
    setSearchQuery("");

    if (persistSelection && isTauriRuntime()) {
      try {
        const key =
          activeProvider === "custom_api"
            ? "custom_api_model"
            : activeProvider === "antigravity_cli"
              ? "agy_model"
              : "codex_model";
        await settingsUpdate({ [key]: clean });
        window.dispatchEvent(new Event("orion:ai-updated"));
      } catch {
        // Non-fatal
      }
    }
  };

  const handleSaveManualModel = async (e?: React.FormEvent) => {
    e?.preventDefault();
    const trimmed = manualDraft.trim();
    if (!trimmed) return;

    setSavingManual(true);
    try {
      if (persistManualModel && isTauriRuntime()) {
        const currentSettings = await settingsGetAll();
        if (activeProvider === "custom_api") {
          const existingList = currentSettings.customApiSavedModels ?? [];
          const nextList = Array.from(new Set([trimmed, ...existingList]));
          const updates: Record<string, string> = {
            custom_api_saved_models_json: JSON.stringify(nextList),
          };
          if (persistSelection) {
            updates.custom_api_model = trimmed;
          }
          await settingsUpdate(updates);
        } else if (activeProvider === "antigravity_cli") {
          const existingList = currentSettings.agySavedModels ?? [];
          const nextList = Array.from(new Set([trimmed, ...existingList]));
          const updates: Record<string, string> = {
            agy_saved_models_json: JSON.stringify(nextList),
          };
          if (persistSelection) {
            updates.agy_model = trimmed;
          }
          await settingsUpdate(updates);
        } else {
          const existingList = currentSettings.codexSavedModels ?? [];
          const nextList = Array.from(new Set([trimmed, ...existingList]));
          const updates: Record<string, string> = {
            codex_saved_models_json: JSON.stringify(nextList),
          };
          if (persistSelection) {
            updates.codex_model = trimmed;
          }
          await settingsUpdate(updates);
        }
        window.dispatchEvent(new Event("orion:ai-updated"));
      }

      setFetchedModels((prev) => {
        if (prev.some((m) => m.id === trimmed)) return prev;
        return [
          {
            id: trimmed,
            label: trimmed,
            provider: activeProvider,
            source: "manual",
            supportedEfforts: [],
          },
          ...prev,
        ];
      });
      onChange(trimmed);
      setManualDraft("");
      setManualOpen(false);
      setOpen(false);
    } catch {
      onChange(trimmed);
      setManualDraft("");
      setOpen(false);
    } finally {
      setSavingManual(false);
    }
  };

  const handleRemoveManualModel = async (e: React.MouseEvent, modelId: string) => {
    e.stopPropagation();
    setFetchedModels((prev) => prev.filter((m) => !(m.id === modelId && m.source === "manual")));
    if (!isTauriRuntime()) return;
    try {
      const currentSettings = await settingsGetAll();
      if (activeProvider === "custom_api") {
        const nextList = (currentSettings.customApiSavedModels ?? []).filter(
          (item) => item !== modelId,
        );
        await settingsUpdate({ custom_api_saved_models_json: JSON.stringify(nextList) });
      } else if (activeProvider === "antigravity_cli") {
        const nextList = (currentSettings.agySavedModels ?? []).filter(
          (item) => item !== modelId,
        );
        await settingsUpdate({ agy_saved_models_json: JSON.stringify(nextList) });
      } else {
        const nextList = (currentSettings.codexSavedModels ?? []).filter(
          (item) => item !== modelId,
        );
        await settingsUpdate({ codex_saved_models_json: JSON.stringify(nextList) });
      }
      window.dispatchEvent(new Event("orion:ai-updated"));
    } catch {
      // ignore
    }
  };

  const isCustomApi = activeProvider === "custom_api";
  const isAgy = activeProvider === "antigravity_cli";
  const resolvedPlaceholder = placeholder ?? tr("选择 AI 模型...", "Select AI model...");
  const displayValue = value.trim() || resolvedPlaceholder;
  const isField = variant === "field";

  const providerBadgeColor = isCustomApi
    ? "var(--purple)"
    : isAgy
      ? "var(--emerald)"
      : "var(--accent)";
  const providerBadgeBg = isCustomApi
    ? "var(--purple-soft)"
    : isAgy
      ? "var(--emerald-soft)"
      : "var(--accent-soft)";
  const providerTitle = isCustomApi
    ? tr("自定义 API", "Custom API")
    : isAgy
      ? "Gemini (Antigravity)"
      : "Codex GPT";

  const formatSourceLabel = (source: string) => {
    const pair = SOURCE_LABELS[source];
    return pair ? tr(pair[0], pair[1]) : source;
  };

  return (
    <div ref={containerRef} className={cn("relative inline-block", isField && "w-full", className)}>
      {/* Trigger Button */}
      <button
        type="button"
        disabled={disabled}
        onClick={() => setOpen((v) => !v)}
        title={tr(
          "当前{provider}模型：{model}（点击快速切换）",
          "Active {provider} model: {model} (click to switch)",
          {
            provider: providerTitle,
            model: value || tr("默认", "Default"),
          },
        )}
        className={cn(
          "flex items-center justify-between gap-1.5 border transition-colors outline-none disabled:cursor-not-allowed disabled:opacity-50",
          isField
            ? "h-9 w-full rounded-lg px-2.5 text-[12.5px]"
            : "h-7 max-w-[215px] rounded-lg px-2 text-[11px]",
        )}
        style={{
          backgroundColor: isField ? "var(--bg-input)" : "var(--bg-canvas)",
          borderColor: open ? "var(--accent)" : "var(--border-subtle)",
          color: "var(--text-primary)",
        }}
      >
        <span className="flex min-w-0 items-center gap-1.5">
          <span
            className={cn(
              "inline-flex shrink-0 items-center gap-0.5 rounded px-1 py-0.5 font-medium leading-none",
              isField ? "text-[10.5px]" : "text-[9.5px]",
            )}
            style={{
              backgroundColor: providerBadgeBg,
              color: providerBadgeColor,
            }}
          >
            {isCustomApi ? (
              <Globe className="h-2.5 w-2.5" />
            ) : isAgy ? (
              <Sparkles className="h-2.5 w-2.5" />
            ) : (
              <Terminal className="h-2.5 w-2.5" />
            )}
            {isCustomApi ? "API" : isAgy ? "Gemini" : "GPT"}
          </span>
          <span className={cn("truncate font-mono", !value.trim() && "font-sans opacity-60")}>
            {displayValue}
          </span>
        </span>
        <ChevronDown
          className={cn("h-3.5 w-3.5 shrink-0 transition-transform", open && "rotate-180")}
          style={{ color: "var(--text-muted)" }}
        />
      </button>

      {/* Dropdown Popover */}
      <MotionPopover
        open={open}
        className={cn(
          "orion-glass-popover absolute z-50 mt-1.5 overflow-hidden rounded-xl",
          isField ? "w-full min-w-[292px]" : "w-[308px]",
          align === "right" ? "right-0" : "left-0",
        )}
      >
        {/* Optional Compact Provider Switcher Bar */}
        {canSwitchProvider && (
          <div
            className="flex items-center justify-between gap-2 px-2.5 py-2"
            style={{
              backgroundColor: "var(--glass-inset-bg)",
              borderBottom: "1px solid var(--glass-inset-border)",
            }}
          >
            <div
              className="grid flex-1 grid-cols-3 gap-1 rounded-lg border p-0.5"
              style={{ borderColor: "var(--border-subtle)", backgroundColor: "var(--bg-canvas)" }}
            >
              <button
                type="button"
                data-ripple="true"
                disabled={switchingProvider}
                onClick={() => void handleSwitchProvider("codex_cli")}
                className="relative inline-flex items-center justify-center gap-1 rounded-md py-1 text-[11px] font-medium transition-colors"
                style={{
                  color: activeProvider === "codex_cli" ? "var(--accent)" : "var(--text-muted)",
                }}
              >
                {activeProvider === "codex_cli" && (
                  <motion.span
                    layoutId={`ai-selector-provider-${selectorUid}`}
                    transition={ORION_SPRING_PILL}
                    className="pointer-events-none absolute inset-0 rounded-md"
                    style={{ backgroundColor: "var(--accent-soft)" }}
                  />
                )}
                <Terminal className="relative z-10 h-3 w-3" />
                <span className="relative z-10">GPT</span>
              </button>
              <button
                type="button"
                data-ripple="true"
                disabled={switchingProvider}
                onClick={() => void handleSwitchProvider("antigravity_cli")}
                className="relative inline-flex items-center justify-center gap-1 rounded-md py-1 text-[11px] font-medium transition-colors"
                style={{
                  color: isAgy ? "var(--emerald)" : "var(--text-muted)",
                }}
              >
                {isAgy && (
                  <motion.span
                    layoutId={`ai-selector-provider-${selectorUid}`}
                    transition={ORION_SPRING_PILL}
                    className="pointer-events-none absolute inset-0 rounded-md"
                    style={{ backgroundColor: "var(--emerald-soft)" }}
                  />
                )}
                <Sparkles className="relative z-10 h-3 w-3" />
                <span className="relative z-10">Gemini</span>
              </button>
              <button
                type="button"
                data-ripple="true"
                disabled={switchingProvider}
                onClick={() => void handleSwitchProvider("custom_api")}
                className="relative inline-flex items-center justify-center gap-1 rounded-md py-1 text-[11px] font-medium transition-colors"
                style={{
                  color: isCustomApi ? "var(--purple)" : "var(--text-muted)",
                }}
              >
                {isCustomApi && (
                  <motion.span
                    layoutId={`ai-selector-provider-${selectorUid}`}
                    transition={ORION_SPRING_PILL}
                    className="pointer-events-none absolute inset-0 rounded-md"
                    style={{ backgroundColor: "var(--purple-soft)" }}
                  />
                )}
                <Globe className="relative z-10 h-3 w-3" />
                <span className="relative z-10">API</span>
              </button>
            </div>
          </div>
        )}

          {/* Header Bar */}
          <div
            className="flex items-center justify-between gap-2 px-2.5 py-2"
            style={{ borderBottom: "1px solid var(--border-subtle)" }}
          >
            {mergedModels.length > 5 ? (
              <div className="relative flex-1">
                <Search
                  className="pointer-events-none absolute top-1/2 left-2 h-3 w-3 -translate-y-1/2"
                  style={{ color: "var(--text-muted)" }}
                />
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder={
                    isCustomApi
                      ? tr("筛选 API 模型...", "Filter API models...")
                      : isAgy
                        ? tr("筛选 Gemini 模型...", "Filter Gemini models...")
                        : tr("筛选 GPT 模型...", "Filter GPT models...")
                  }
                  className="h-6 w-full rounded-md border bg-transparent pr-2 pl-6 text-[11.5px] outline-none"
                  style={{
                    borderColor: "var(--border-subtle)",
                    color: "var(--text-primary)",
                  }}
                />
              </div>
            ) : (
              <span
                className="flex items-center gap-1.5 text-[11px] font-medium"
                style={{ color: "var(--text-secondary)" }}
              >
                <Cpu className="h-3 w-3" style={{ color: providerBadgeColor }} />
                {isCustomApi
                  ? tr("切换自定义 API 模型", "Switch Custom API Model")
                  : isAgy
                    ? tr("切换 Gemini 模型", "Switch Gemini Model")
                    : tr("切换 Codex GPT 模型", "Switch Codex GPT Model")}
              </span>
            )}
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => void fetchModelsFor(activeProvider, true)}
                disabled={loadingModels}
                title={
                  isCustomApi
                    ? tr("重新自动识别 API 模型列表", "Re-discover models from API")
                    : isAgy
                      ? tr("实时刷新 Antigravity 可用 Gemini 模型", "Refresh available Gemini models via agy")
                      : tr("从本机 Codex 缓存刷新模型列表", "Refresh models from local Codex cache")
                }
                className="rounded-md p-1 transition-colors hover:bg-[var(--bg-hover)]"
                style={{ color: "var(--text-muted)" }}
              >
                <RefreshCw className={cn("h-3 w-3", loadingModels && "animate-spin")} />
              </button>
              {onOpenSettings && (
                <button
                  type="button"
                  onClick={() => {
                    setOpen(false);
                    onOpenSettings();
                  }}
                  title={tr("打开 AI 引擎设置", "Open AI Engine Settings")}
                  className="rounded-md p-1 transition-colors hover:bg-[var(--bg-hover)]"
                  style={{ color: "var(--text-muted)" }}
                >
                  <Settings className="h-3 w-3" />
                </button>
              )}
            </div>
          </div>

          {/* Custom API discovery fallback notice */}
          <MotionCollapse open={isCustomApi && discoveryFailed}>
            <div
              className="flex items-start gap-1.5 px-2.5 py-2 text-[11px]"
              style={{
                backgroundColor: "var(--amber-soft)",
                borderBottom: "1px solid var(--amber-border)",
                color: "var(--amber)",
              }}
            >
              <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span>
                {tr(
                  "未能自动识别模型列表，请在下方手动填写模型名称",
                  "Could not auto-discover models. Enter a model ID below.",
                )}
                {discoveryError ? ` (${discoveryError.slice(0, 60)})` : ""}
              </span>
            </div>
          </MotionCollapse>

          {/* Model Options List */}
          <div className="max-h-52 overflow-y-auto p-1">
            {loadingModels && mergedModels.length === 0 ? (
              <div
                className="flex items-center justify-center gap-1.5 py-5 text-[11.5px]"
                style={{ color: "var(--text-muted)" }}
              >
                <Loader2 className="h-3.5 w-3.5 animate-spin" style={{ color: "var(--accent)" }} />
                {isCustomApi
                  ? tr("正在自动识别模型列表...", "Discovering available models...")
                  : isAgy
                    ? tr("正在读取 Antigravity Gemini 模型...", "Loading Antigravity Gemini models...")
                    : tr("正在读取本机 Codex 模型...", "Loading local Codex models...")}
              </div>
            ) : filteredModels.length === 0 ? (
              <div
                className="px-3 py-4 text-center text-[11.5px]"
                style={{ color: "var(--text-muted)" }}
              >
                {searchQuery.trim()
                  ? tr("未匹配到 “{q}”", 'No models matching "{q}"', { q: searchQuery.trim() })
                  : tr("暂无候选模型，请在下方手动输入模型 ID", "No models available. Enter a model ID below.")}
              </div>
            ) : (
              filteredModels.map((m) => {
                const selected = m.id === value;
                return (
                  <button
                    key={m.id}
                    type="button"
                    onClick={() => void handleSelectModel(m.id)}
                    className="group flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12px] transition-colors"
                    style={{
                      backgroundColor: selected ? "var(--accent-soft)" : "transparent",
                      color: selected ? "var(--accent)" : "var(--text-primary)",
                    }}
                    onMouseEnter={(e) => {
                      if (!selected) e.currentTarget.style.backgroundColor = "var(--bg-hover)";
                    }}
                    onMouseLeave={(e) => {
                      if (!selected) e.currentTarget.style.backgroundColor = "transparent";
                    }}
                  >
                    <div className="flex min-w-0 items-center gap-1.5">
                      <span className="flex h-3.5 w-3.5 shrink-0 items-center justify-center">
                        {selected && <Check className="h-3.5 w-3.5" />}
                      </span>
                      <div className="min-w-0">
                        <div className="truncate font-mono text-[11.5px]">{m.id}</div>
                        {m.label && m.label !== m.id && (
                          <div
                            className="truncate text-[10px]"
                            style={{ color: "var(--text-muted)" }}
                          >
                            {m.label}
                          </div>
                        )}
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      <span
                        className="rounded px-1 py-0.5 text-[9.5px]"
                        style={{
                          backgroundColor: "var(--bg-elevated)",
                          color: "var(--text-muted)",
                        }}
                      >
                        {formatSourceLabel(m.source)}
                      </span>
                      {m.source === "manual" && (
                        <span
                          role="button"
                          tabIndex={-1}
                          onClick={(e) => void handleRemoveManualModel(e, m.id)}
                          title={tr("移除常用模型", "Remove saved model")}
                          className="rounded p-0.5 opacity-0 transition-opacity group-hover:opacity-100 hover:bg-red-500/15 hover:text-[var(--danger)]"
                        >
                          <X className="h-3 w-3" />
                        </span>
                      )}
                    </div>
                  </button>
                );
              })
            )}
          </div>

          {/* Inline Manual Model Entry Footer (always available, auto-expanded on custom_api fallback) */}
          <div
            className="p-2"
            style={{
              borderTop: "1px solid var(--glass-inset-border)",
              backgroundColor: "var(--glass-inset-bg)",
            }}
          >
            {manualOpen || isCustomApi ? (
              <div className="space-y-1.5">
                <div className="flex items-center justify-between text-[11px]">
                  <span style={{ color: "var(--text-secondary)" }}>
                    {isCustomApi
                      ? tr("手动填写模型名称", "Enter model ID manually")
                      : isAgy
                        ? tr("输入自定义 Gemini 模型 ID", "Enter custom Gemini model ID")
                        : tr("输入自定义 GPT 模型 ID", "Enter custom GPT model ID")}
                  </span>
                  {!isCustomApi && (
                    <button
                      type="button"
                      onClick={() => setManualOpen(false)}
                      className="text-[10.5px] hover:underline"
                      style={{ color: "var(--text-muted)" }}
                    >
                      {tr("收起", "Hide")}
                    </button>
                  )}
                </div>
                <div className="flex gap-1.5">
                  <input
                    ref={manualInputRef}
                    type="text"
                    value={manualDraft}
                    onChange={(e) => setManualDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        void handleSaveManualModel();
                      }
                    }}
                    placeholder={
                      isCustomApi
                        ? tr("如 gpt-4o / gemini-2.5-flash / deepseek-chat", "e.g., gpt-4o / gemini-2.5-flash")
                        : isAgy
                          ? tr("例如 gemini-4-hydrogen-medium", "e.g., gemini-4-hydrogen-medium")
                          : tr("例如 gpt-5.4 / o3", "e.g., gpt-5.4 / o3")
                    }
                    className="orion-input h-7 flex-1 px-2 font-mono text-[11.5px]"
                  />
                  <button
                    type="button"
                    disabled={savingManual || !manualDraft.trim()}
                    onClick={() => void handleSaveManualModel()}
                    className="orion-btn-primary h-7 shrink-0 px-2.5 text-[11px]"
                  >
                    {savingManual ? <Loader2 className="h-3 w-3 animate-spin" /> : tr("使用", "Use")}
                  </button>
                </div>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => setManualOpen(true)}
                className="flex w-full items-center justify-center gap-1.5 rounded-lg py-1 text-[11.5px] font-medium transition-colors hover:bg-[var(--bg-hover)]"
                style={{ color: "var(--accent)" }}
              >
                <Plus className="h-3.5 w-3.5" />
                {tr("手动输入模型 ID...", "Enter model ID manually...")}
              </button>
            )}
          </div>
      </MotionPopover>
    </div>
  );
}
