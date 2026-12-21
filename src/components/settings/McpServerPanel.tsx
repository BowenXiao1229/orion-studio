import { useCallback, useEffect, useState } from "react";
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  FolderOpen,
  Plug,
  RefreshCw,
  Save,
  Sparkles,
  Terminal,
  Wand2,
} from "lucide-react";
import type {
  HarnessItemStatus,
  McpHarnessId,
  McpServerStatus,
  McpTransportMode,
} from "../../types/omicwork";
import {
  copyTextToClipboard,
  omicworkMcpGetStatus,
  omicworkMcpInstallHarness,
  omicworkMcpUpdateConfig,
  omicworkOpenPath,
} from "../../lib/omicworkApi";
import { isTauriRuntime } from "../../lib/tauri";
import { useI18n } from "../I18nContext";
import { useToast } from "../ToastContext";
import { Badge, cn, getErrorMessage } from "../SharedUi";
import { MotionCollapse, PulseDot } from "../Motion";
import { OmicWorkLogo } from "../omicwork/OmicWorkLogo";
import {
  SETTINGS_INPUT_MONO_CLASS,
  SettingsButton,
  SettingsCard,
  SettingsNotice,
  SettingsRow,
  SettingsToggle,
} from "./SettingsPrimitives";

export interface McpServerPanelProps {
  className?: string;
}

function dispatchMcpUpdatedEvent() {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent("orion:omicwork-mcp-updated"));
  }
}

export function McpServerPanel({ className }: McpServerPanelProps) {
  const { tr } = useI18n();
  const toast = useToast();

  const [status, setStatus] = useState<McpServerStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  // HTTP config draft
  const [httpEnabledDraft, setHttpEnabledDraft] = useState(true);
  const [portDraft, setPortDraft] = useState("47891");
  const [savingConfig, setSavingConfig] = useState(false);

  // Harness setup options
  const [transport, setTransport] = useState<McpTransportMode>("stdio");
  const [installSkill, setInstallSkill] = useState(true);
  const [installingHarness, setInstallingHarness] = useState<McpHarnessId | null>(null);
  const [expandedSnippet, setExpandedSnippet] = useState<Record<string, boolean>>({});
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const loadStatus = useCallback(async () => {
    if (!isTauriRuntime()) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setLoadError(null);
    try {
      const st = await omicworkMcpGetStatus();
      setStatus(st);
      setHttpEnabledDraft(st.httpEnabled);
      setPortDraft(String(st.httpPort || 47891));
    } catch (err) {
      setLoadError(getErrorMessage(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadStatus();
  }, [loadStatus]);

  const handleCopy = async (text: string, key: string, message: string) => {
    const ok = await copyTextToClipboard(text);
    if (ok) {
      setCopiedKey(key);
      toast.success(message);
      window.setTimeout(() => {
        setCopiedKey((cur) => (cur === key ? null : cur));
      }, 1800);
    } else {
      toast.error(tr("复制失败", "Copy failed"));
    }
  };

  const handleSaveHttpConfig = async (overrideEnabled?: boolean) => {
    if (!isTauriRuntime() || savingConfig) return;
    const enabled = overrideEnabled ?? httpEnabledDraft;
    const parsedPort = Number.parseInt(portDraft.trim(), 10);
    if (!Number.isFinite(parsedPort) || parsedPort < 1024 || parsedPort > 65535) {
      toast.error(tr("请输入 1024–65535 之间的有效端口号", "Enter a valid port between 1024 and 65535"));
      return;
    }
    setSavingConfig(true);
    try {
      const updated = await omicworkMcpUpdateConfig({
        httpEnabled: enabled,
        httpPort: parsedPort,
      });
      setStatus(updated);
      setHttpEnabledDraft(updated.httpEnabled);
      setPortDraft(String(updated.httpPort));
      dispatchMcpUpdatedEvent();
      toast.success(
        updated.httpRunning
          ? tr("内置 Streamable HTTP MCP 已运行在 :{port}", "Streamable HTTP MCP running on :{port}", {
              port: updated.httpPort,
            })
          : tr("已更新 MCP 配置", "MCP configuration saved"),
      );
    } catch (err) {
      toast.error(getErrorMessage(err), tr("更新 MCP 服务配置失败", "Failed to update MCP server"));
    } finally {
      setSavingConfig(false);
    }
  };

  const handleInstallHarness = async (harness: McpHarnessId) => {
    if (!isTauriRuntime() || installingHarness) return;
    setInstallingHarness(harness);
    try {
      const res = await omicworkMcpInstallHarness({
        harness,
        transport,
        installSkill,
      });
      if (res.status) {
        setStatus(res.status);
      } else {
        await loadStatus();
      }
      dispatchMcpUpdatedEvent();
      toast.success(res.message || tr("已写入 MCP 配置", "Harness configuration updated"));
    } catch (err) {
      toast.error(getErrorMessage(err), tr("一键写入配置失败", "Failed to configure harness"));
    } finally {
      setInstallingHarness(null);
    }
  };

  const harnessItems: Array<{ id: McpHarnessId; info: HarnessItemStatus; desc: string }> = status
    ? [
        {
          id: "antigravity",
          info: status.harnessStatus.antigravity,
          desc: tr(
            "写入 Antigravity 全局 MCP 配置文件，保留原有所有 MCP 服务配置",
            "Merges cleanly into Antigravity MCP config without touching other servers",
          ),
        },
        {
          id: "codex",
          info: status.harnessStatus.codex,
          desc: tr(
            "写入 ~/.codex/config.toml 的 [mcp_servers.orion_omicwork] 配置块",
            "Upserts [mcp_servers.orion_omicwork] in ~/.codex/config.toml safely",
          ),
        },
        {
          id: "claude",
          info: status.harnessStatus.claude,
          desc: tr(
            "写入 ~/.claude.json 的 mcpServers.orion_omicwork 配置项",
            "Merges into mcpServers.orion_omicwork in ~/.claude.json",
          ),
        },
      ]
    : [];

  return (
    <div className={cn("space-y-4", className)}>
      {/* 1. Dual-Mode MCP Server Status */}
      <SettingsCard
        title={tr("OmicWork 双模 MCP 服务", "OmicWork Dual-Mode MCP Server")}
        description={tr(
          "支持独立 orion-mcp Stdio 进程（关闭 Orion Studio 仍可由外部 AI 读写）与内置本地 Streamable HTTP 端点（127.0.0.1 实时推送 UI 刷新）。",
          "Provides both a standalone orion-mcp stdio binary (works even when the GUI is closed) and an embedded localhost Streamable HTTP endpoint for instant UI live updates.",
        )}
        icon={<OmicWorkLogo size={16} />}
        iconTone="emerald"
        badge={
          loading ? (
            <Badge variant="muted" size="xs">
              {tr("检测中...", "Checking...")}
            </Badge>
          ) : status?.httpRunning ? (
            <Badge variant="emerald" size="xs" dot>
              {tr("HTTP 运行中 :{port}", "HTTP Live :{port}", { port: status.httpPort })}
            </Badge>
          ) : (
            <Badge variant="amber" size="xs" dot>
              {tr("HTTP 未运行", "HTTP Stopped")}
            </Badge>
          )
        }
        actions={
          <SettingsButton
            variant="ghost"
            size="xs"
            loading={loading}
            icon={<RefreshCw className="h-3.5 w-3.5" />}
            onClick={() => void loadStatus()}
          >
            {tr("刷新状态", "Refresh")}
          </SettingsButton>
        }
      >
        {loadError && (
          <SettingsNotice tone="danger" icon={<AlertTriangle className="h-3.5 w-3.5" />}>
            {loadError}
          </SettingsNotice>
        )}

        {status?.lastError && (
          <SettingsNotice tone="danger" icon={<AlertTriangle className="h-3.5 w-3.5" />}>
            {tr("HTTP MCP 启动异常：{msg}", "HTTP MCP Error: {msg}", { msg: status.lastError })}
          </SettingsNotice>
        )}

        {/* Streamable HTTP Toggle & Port */}
        <SettingsRow
          title={tr("内置本地 Streamable HTTP MCP", "Embedded Streamable HTTP MCP")}
          description={tr(
            "仅监听 127.0.0.1 回环地址（含 Host/Origin DNS 重绑定防护），同时接收 orion-mcp stdio 的实时 UI 刷新通知。",
            "Binds strictly to 127.0.0.1 with Host/Origin DNS-rebinding guard and receives live UI refresh pings from orion-mcp stdio.",
          )}
          icon={<Plug className="h-3.5 w-3.5" />}
          badge={
            status?.httpRunning && (
              <span className="inline-flex items-center gap-1.5 font-mono text-[11px]" style={{ color: "var(--emerald)" }}>
                <PulseDot size={6} active color="var(--emerald)" />
                {status.httpUrl}
              </span>
            )
          }
          control={
            <SettingsToggle
              checked={httpEnabledDraft}
              disabled={savingConfig || !isTauriRuntime()}
              ariaLabel={tr("开关内置 HTTP MCP 服务", "Toggle embedded HTTP MCP server")}
              onChange={(checked) => {
                setHttpEnabledDraft(checked);
                void handleSaveHttpConfig(checked);
              }}
            />
          }
        />

        {/* Port + URL Controls */}
        <div
          className="flex flex-wrap items-end gap-2.5 rounded-xl border p-3.5"
          style={{
            backgroundColor: "var(--bg-elevated)",
            borderColor: "var(--border-subtle)",
          }}
        >
          <div className="w-32">
            <label
              htmlFor="omicwork-mcp-port"
              className="mb-1 block text-[11.5px] font-medium"
              style={{ color: "var(--text-secondary)" }}
            >
              {tr("本地端口", "Local Port")}
            </label>
            <input
              id="omicwork-mcp-port"
              type="number"
              min={1024}
              max={65535}
              value={portDraft}
              onChange={(e) => setPortDraft(e.target.value)}
              className={SETTINGS_INPUT_MONO_CLASS}
            />
          </div>

          <div className="min-w-[200px] flex-1">
            <div className="mb-1 text-[11.5px] font-medium" style={{ color: "var(--text-secondary)" }}>
              {tr("Streamable HTTP 端点 URL", "Streamable HTTP Endpoint URL")}
            </div>
            <div
              className="flex h-9 items-center justify-between gap-2 rounded-lg border px-3 font-mono text-[12px]"
              style={{
                backgroundColor: "var(--bg-input)",
                borderColor: "var(--border-subtle)",
                color: "var(--text-primary)",
              }}
            >
              <span className="truncate">
                {status?.httpUrl || `http://127.0.0.1:${portDraft || "47891"}/mcp`}
              </span>
              <button
                type="button"
                className="orion-btn-ghost h-6 px-1.5 text-[11px]"
                onClick={() =>
                  void handleCopy(
                    status?.httpUrl || `http://127.0.0.1:${portDraft || "47891"}/mcp`,
                    "http-url",
                    tr("已复制 MCP HTTP 地址", "Copied MCP HTTP URL"),
                  )
                }
              >
                {copiedKey === "http-url" ? (
                  <Check className="h-3.5 w-3.5" style={{ color: "var(--emerald)" }} />
                ) : (
                  <Copy className="h-3.5 w-3.5" />
                )}
              </button>
            </div>
          </div>

          <SettingsButton
            variant="primary"
            size="md"
            loading={savingConfig}
            icon={<Save className="h-3.5 w-3.5" />}
            onClick={() => void handleSaveHttpConfig()}
          >
            {tr("保存并重启", "Save & Restart")}
          </SettingsButton>
        </div>

        {/* Standalone Stdio Binary Info */}
        <div
          className="rounded-xl border p-3.5"
          style={{
            backgroundColor: "var(--bg-elevated)",
            borderColor: "var(--border-subtle)",
          }}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Terminal className="h-3.5 w-3.5" style={{ color: "var(--accent)" }} />
              <span className="text-[12.5px] font-medium" style={{ color: "var(--text-primary)" }}>
                {tr("独立 Stdio 可执行程序 (orion-mcp)", "Standalone Stdio Binary (orion-mcp)")}
              </span>
              {status?.stdioBinaryExists ? (
                <Badge variant="emerald" size="xs" dot>
                  {tr("已就绪", "Ready")}
                </Badge>
              ) : (
                <Badge variant="amber" size="xs">
                  {tr("未检测到二进制文件", "Binary Not Found")}
                </Badge>
              )}
            </div>

            {status?.stdioBinaryPath && (
              <div className="flex items-center gap-1.5">
                <SettingsButton
                  variant="secondary"
                  size="xs"
                  icon={
                    copiedKey === "stdio-path" ? (
                      <Check className="h-3 w-3" style={{ color: "var(--emerald)" }} />
                    ) : (
                      <Copy className="h-3 w-3" />
                    )
                  }
                  onClick={() =>
                    void handleCopy(
                      status.stdioBinaryPath,
                      "stdio-path",
                      tr("已复制 orion-mcp 路径", "Copied orion-mcp binary path"),
                    )
                  }
                >
                  {tr("复制路径", "Copy Path")}
                </SettingsButton>
                {status.stdioBinaryExists && (
                  <SettingsButton
                    variant="ghost"
                    size="xs"
                    icon={<FolderOpen className="h-3 w-3" />}
                    onClick={() => void omicworkOpenPath(status.stdioBinaryPath, true)}
                  >
                    {tr("定位", "Reveal")}
                  </SettingsButton>
                )}
              </div>
            )}
          </div>
          <div
            className="mt-2 truncate rounded-lg border px-2.5 py-1.5 font-mono text-[11.5px] select-all"
            style={{
              backgroundColor: "var(--bg-input)",
              borderColor: "var(--border-subtle)",
              color: "var(--text-secondary)",
            }}
            title={status?.stdioBinaryPath || ""}
          >
            {status?.stdioBinaryPath || tr("检测中...", "Resolving...")}
          </div>
        </div>
      </SettingsCard>

      {/* 2. One-Click Harness Setup */}
      <SettingsCard
        title={tr("一键接入外部 AI 客户端 (Harness Setup)", "One-Click AI Harness Setup")}
        description={tr(
          "自动合并写入 Antigravity、Codex CLI 与 Claude Code 的本地 MCP 配置，并可选同步安装新版 /omicwork Skill。",
          "Safely merges orion_omicwork into Antigravity, Codex CLI, and Claude Code configs, with optional /omicwork Skill installation.",
        )}
        icon={<Wand2 className="h-3.5 w-3.5" />}
        iconTone="purple"
      >
        {/* Transport & Skill controls */}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="orion-segment">
            <button
              type="button"
              data-active={transport === "stdio" ? "true" : "false"}
              className="orion-segment-item px-3 py-1.5 text-[12px]"
              onClick={() => setTransport("stdio")}
            >
              {tr("Stdio (orion-mcp · 推荐，关闭 GUI 仍可用)", "Stdio (orion-mcp · Recommended)")}
            </button>
            <button
              type="button"
              data-active={transport === "http" ? "true" : "false"}
              className="orion-segment-item px-3 py-1.5 text-[12px]"
              onClick={() => setTransport("http")}
            >
              {tr("Streamable HTTP (127.0.0.1)", "Streamable HTTP (127.0.0.1)")}
            </button>
          </div>

          <label className="inline-flex cursor-pointer items-center gap-2 text-[12px]">
            <input
              type="checkbox"
              checked={installSkill}
              onChange={(e) => setInstallSkill(e.target.checked)}
              className="h-3.5 w-3.5 rounded"
            />
            <span style={{ color: "var(--text-secondary)" }}>
              {tr("同时安装/更新 /omicwork Skill", "Also install/update /omicwork Skill")}
            </span>
          </label>
        </div>

        {/* Harness Cards */}
        <div className="space-y-2.5">
          {harnessItems.map(({ id, info, desc }) => {
            const snippet = transport === "stdio" ? info.stdioSnippet : info.httpSnippet;
            const snippetOpen = Boolean(expandedSnippet[id]);
            const isInstalling = installingHarness === id;

            return (
              <div
                key={id}
                className="rounded-xl border p-3.5"
                style={{
                  backgroundColor: "var(--bg-elevated)",
                  borderColor: info.configured ? "var(--emerald-border)" : "var(--border-subtle)",
                }}
              >
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span
                        className="text-[13.5px] font-semibold"
                        style={{ color: "var(--text-primary)" }}
                      >
                        {info.displayName}
                      </span>
                      {info.configured ? (
                        <Badge variant="emerald" size="xs" dot>
                          {tr("已配置", "Configured")}
                          {info.configuredTransport ? ` · ${info.configuredTransport}` : ""}
                        </Badge>
                      ) : (
                        <Badge variant="muted" size="xs">
                          {tr("未配置", "Not Configured")}
                        </Badge>
                      )}
                      {info.skillInstalled && (
                        <Badge variant="accent" size="xs">
                          <Sparkles className="h-2.5 w-2.5" />
                          Skill
                        </Badge>
                      )}
                    </div>
                    <p className="mt-1 text-[11.5px]" style={{ color: "var(--text-secondary)" }}>
                      {desc}
                    </p>
                    <div
                      className="mt-1 truncate font-mono text-[11px]"
                      style={{ color: "var(--text-muted)" }}
                      title={info.configPath}
                    >
                      {info.configPath}
                    </div>
                  </div>

                  <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                    <SettingsButton
                      variant="primary"
                      size="xs"
                      loading={isInstalling}
                      disabled={Boolean(installingHarness) || !isTauriRuntime()}
                      icon={<Wand2 className="h-3 w-3" />}
                      onClick={() => void handleInstallHarness(id)}
                    >
                      {tr("一键写入配置", "One-Click Write")}
                    </SettingsButton>
                    <SettingsButton
                      variant="secondary"
                      size="xs"
                      icon={
                        copiedKey === `snippet-${id}` ? (
                          <Check className="h-3 w-3" style={{ color: "var(--emerald)" }} />
                        ) : (
                          <Copy className="h-3 w-3" />
                        )
                      }
                      onClick={() =>
                        void handleCopy(
                          snippet,
                          `snippet-${id}`,
                          tr("已复制 {name} 配置片段", "Copied {name} snippet", {
                            name: info.displayName,
                          }),
                        )
                      }
                    >
                      {tr("复制片段", "Copy Snippet")}
                    </SettingsButton>
                    <SettingsButton
                      variant="ghost"
                      size="xs"
                      icon={
                        snippetOpen ? (
                          <ChevronUp className="h-3 w-3" />
                        ) : (
                          <ChevronDown className="h-3 w-3" />
                        )
                      }
                      onClick={() =>
                        setExpandedSnippet((prev) => ({ ...prev, [id]: !prev[id] }))
                      }
                    >
                      {tr("预览", "Preview")}
                    </SettingsButton>
                  </div>
                </div>

                <MotionCollapse open={snippetOpen}>
                  <pre
                    className="mt-3 overflow-x-auto rounded-lg border p-3 font-mono text-[11.5px] leading-relaxed select-all"
                    style={{
                      backgroundColor: "var(--bg-input)",
                      borderColor: "var(--border-subtle)",
                      color: "var(--text-primary)",
                    }}
                  >
                    {snippet}
                  </pre>
                </MotionCollapse>
              </div>
            );
          })}
        </div>
      </SettingsCard>
    </div>
  );
}

export default McpServerPanel;
