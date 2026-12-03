import { useEffect, useRef, useState } from "react";
import {
  AlertCircle,
  CheckCircle2,
  Database,
  Loader2,
  Play,
  Radar,
  Square,
  Wrench,
  X,
} from "lucide-react";
import type { CodexUsage, ResearchTopic } from "../../types/orion";
import {
  aiGetStatus,
  codexCancel,
  isTauriRuntime,
  listenCodexDone,
  listenCodexError,
  listenCodexEvent,
  scholarRunCodexPatrol,
} from "../../lib/tauri";
import { AiModelSelector } from "../AiModelSelector";
import { useI18n } from "../I18nContext";
import { AnimatedNumber, SpringDrawer } from "../Motion";
import { renderMarkdownHtml } from "./useOrionTheme";

interface PatrolStreamDrawerProps {
  open: boolean;
  onClose: () => void;
  topics: ResearchTopic[];
  onPatrolFinished: () => Promise<void>;
}

export function PatrolStreamDrawer({
  open,
  onClose,
  topics,
  onPatrolFinished,
}: PatrolStreamDrawerProps) {
  const { tr } = useI18n();
  const trRef = useRef(tr);
  trRef.current = tr;

  const [daysBack, setDaysBack] = useState<number>(14);
  const [selectedModel, setSelectedModel] = useState<string>("");
  const [activeProvider, setActiveProvider] = useState<string>("codex_cli");
  const [useMcp, setUseMcp] = useState<boolean>(false);
  const [selectedTopicIds, setSelectedTopicIds] = useState<string[]>([]);

  const [running, setRunning] = useState(false);
  const [runId, setRunId] = useState<string | null>(null);
  const [statusLogs, setStatusLogs] = useState<string[]>([]);
  const [markdown, setMarkdown] = useState("");
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [usage, setUsage] = useState<CodexUsage | null>(null);
  const [durationMs, setDurationMs] = useState<number | null>(null);

  const activeRunIdRef = useRef<string | null>(null);
  const activeSessionKeyRef = useRef<string | null>(null);
  const awaitingRunRef = useRef<boolean>(false);

  useEffect(() => {
    if (!open || !isTauriRuntime()) return;
    let active = true;
    const syncModel = () => {
      void aiGetStatus()
        .then((st) => {
          if (!active) return;
          setSelectedModel(st.activeModel || "");
          setActiveProvider(st.activeProvider || "codex_cli");
        })
        .catch(() => {});
    };
    syncModel();
    window.addEventListener("orion:ai-updated", syncModel);
    return () => {
      active = false;
      window.removeEventListener("orion:ai-updated", syncModel);
    };
  }, [open]);

  useEffect(() => {
    let disposed = false;
    let unlistenEv: (() => void) | null = null;
    let unlistenDone: (() => void) | null = null;
    let unlistenErr: (() => void) | null = null;

    const matchesCurrentPatrol = (evRunId: string, evSessionKey: string) => {
      if (activeRunIdRef.current && evRunId === activeRunIdRef.current) return true;
      if (activeSessionKeyRef.current && evSessionKey === activeSessionKeyRef.current) return true;
      if (awaitingRunRef.current && evSessionKey.startsWith("patrol:")) return true;
      return false;
    };

    void (async () => {
      const u1 = await listenCodexEvent((ev) => {
        if (!matchesCurrentPatrol(ev.runId, ev.sessionKey)) return;
        if (ev.kind === "message_delta" && ev.text) {
          setMarkdown((prev) => prev + ev.text);
        } else if (ev.kind === "message" && ev.text) {
          setMarkdown(ev.text);
        } else if (ev.kind === "tool_start") {
          setStatusLogs((prev) => [
            ...prev.slice(-12),
            trRef.current("原生检索: {name}", "Native search: {name}", {
              name: ev.toolName || trRef.current("多源学术库", "Multi-source DB"),
            }),
          ]);
        } else if (ev.kind === "tool_end") {
          setStatusLogs((prev) => [
            ...prev.slice(-12),
            trRef.current("检索完成: {name}", "Search done: {name}", {
              name: ev.toolName || trRef.current("多源学术库", "Multi-source DB"),
            }),
          ]);
        } else if (ev.kind === "thinking" && ev.text) {
          setStatusLogs((prev) => [
            ...prev.slice(-12),
            trRef.current("分析中: {text}", "Analyzing: {text}", {
              text: ev.text!.slice(0, 70),
            }),
          ]);
        } else if (ev.kind === "status" && ev.status) {
          setStatusLogs((prev) => [...prev.slice(-12), ev.status!]);
        } else if (ev.kind === "usage" && ev.usage) {
          setUsage(ev.usage);
        }
      });
      if (disposed) {
        u1();
        return;
      }
      unlistenEv = u1;

      const u2 = await listenCodexDone((payload) => {
        if (!matchesCurrentPatrol(payload.runId, payload.sessionKey)) return;
        if (payload.finalText) {
          setMarkdown(payload.finalText);
        }
        if (payload.usage) setUsage(payload.usage);
        setDurationMs(payload.durationMs);
        setRunning(false);
        awaitingRunRef.current = false;
        activeRunIdRef.current = null;
        activeSessionKeyRef.current = null;
        void onPatrolFinished();
      });
      if (disposed) {
        u2();
        return;
      }
      unlistenDone = u2;

      const u3 = await listenCodexError((payload) => {
        if (!matchesCurrentPatrol(payload.runId, payload.sessionKey)) return;
        setErrorMsg(
          payload.cancelled
            ? trRef.current("巡检已手动终止", "Patrol stopped by user")
            : payload.message || payload.code,
        );
        setRunning(false);
        awaitingRunRef.current = false;
        activeRunIdRef.current = null;
        activeSessionKeyRef.current = null;
      });
      if (disposed) {
        u3();
        return;
      }
      unlistenErr = u3;
    })();

    return () => {
      disposed = true;
      unlistenEv?.();
      unlistenDone?.();
      unlistenErr?.();
    };
  }, [onPatrolFinished]);

  async function handleStartPatrol() {
    setErrorMsg(null);
    setMarkdown("");
    setStatusLogs([
      tr(
        "正在通过内置多源学术引擎与 {model} 启动巡检...",
        "Starting patrol via built-in multi-source engine & {model}...",
        { model: selectedModel || tr("AI 模型", "AI model") },
      ),
    ]);
    setUsage(null);
    setDurationMs(null);
    setRunning(true);
    awaitingRunRef.current = true;

    try {
      const handle = await scholarRunCodexPatrol({
        daysBack,
        useMcp: activeProvider === "codex_cli" ? useMcp : false,
        topicIds: selectedTopicIds.length > 0 ? selectedTopicIds : undefined,
        model: selectedModel || null,
      });
      setRunId(handle.runId);
      activeRunIdRef.current = handle.runId;
      activeSessionKeyRef.current = handle.sessionKey;
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
      setRunning(false);
      awaitingRunRef.current = false;
    }
  }

  async function handleCancel() {
    if (!runId) return;
    try {
      await codexCancel(runId);
    } catch {
      // Ignore cancel race
    }
  }

  function toggleTopicId(id: string) {
    setSelectedTopicIds((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id],
    );
  }

  return (
    <SpringDrawer
      open={open}
      onClose={onClose}
      panelClassName="flex h-full w-full max-w-2xl flex-col border-l border-[var(--border-strong)] bg-[var(--bg-surface)] shadow-2xl"
    >
      {/* Header */}
        <div className="flex items-center justify-between border-b border-[var(--border-subtle)] px-5 py-4">
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-[var(--accent-soft)] text-[var(--accent)]">
              <Radar className={`h-4 w-4 ${running ? "animate-spin" : ""}`} />
            </div>
            <div>
              <h2 className="text-sm font-semibold text-[var(--text-primary)]">
                {tr("深度学术巡检", "Deep Academic Patrol")}
              </h2>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Config Bar */}
        <div className="space-y-3 border-b border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-5 py-3.5">
          <div className="flex flex-wrap items-center justify-between gap-2.5">
            <div className="flex flex-wrap items-center gap-2">
              <div className="flex items-center gap-1.5 text-xs">
                <span className="text-[var(--text-muted)]">{tr("回溯范围:", "Lookback:")}</span>
                {[7, 14, 30, 90].map((d) => (
                  <button
                    key={d}
                    type="button"
                    disabled={running}
                    onClick={() => setDaysBack(d)}
                    className={`rounded-md px-2 py-1 text-xs font-medium transition-colors ${
                      daysBack === d
                        ? "bg-[var(--accent)] text-white"
                        : "border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)]"
                    }`}
                  >
                    {tr("近 {d} 天", "{d}d", { d })}
                  </button>
                ))}
              </div>
            </div>

            {running ? (
              <button
                type="button"
                onClick={() => void handleCancel()}
                className="inline-flex items-center gap-1.5 rounded-lg bg-red-500/90 px-3.5 py-1.5 text-xs font-medium text-white hover:bg-red-500"
              >
                <Square className="h-3 w-3 fill-current" />
                {tr("停止巡检", "Stop Patrol")}
              </button>
            ) : (
              <button
                type="button"
                onClick={() => void handleStartPatrol()}
                className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent)] px-4 py-1.5 text-xs font-medium text-white hover:opacity-90"
              >
                <Play className="h-3.5 w-3.5 fill-current" />
                {tr("立即开始巡检", "Start Patrol")}
              </button>
            )}
          </div>

          {/* Model Selector + Built-in Native RAG Badge & Optional Local Codex MCP Toggle */}
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <span className="text-[11px] text-[var(--text-muted)]">{tr("巡检模型:", "Model:")}</span>
              <AiModelSelector
                variant="inline"
                align="left"
                value={selectedModel}
                disabled={running}
                onChange={setSelectedModel}
              />
            </div>

            <div className="flex flex-wrap items-center gap-2.5">
              {activeProvider === "codex_cli" && (
                <label
                  className="inline-flex cursor-pointer items-center gap-1.5 text-[11.5px] text-[var(--text-secondary)]"
                  title={tr(
                    "在内置 6 源 Native RAG 基础上，可选启用本地 Codex MCP（如 academic-search / Scopus / Zotero）辅助核验",
                    "Optionally enable local Codex MCP tools (e.g., academic-search / Scopus / Zotero) alongside the built-in 6-source Native RAG",
                  )}
                >
                  <input
                    type="checkbox"
                    disabled={running}
                    checked={useMcp}
                    onChange={(e) => setUseMcp(e.target.checked)}
                    className="accent-[var(--accent)]"
                  />
                  <span>{tr("启用本地 Codex MCP", "Local Codex MCP")}</span>
                </label>
              )}

              <span
                className="inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-[11px] font-medium"
                style={{
                  backgroundColor: "var(--emerald-soft)",
                  borderColor: "var(--emerald-border)",
                  color: "var(--emerald)",
                }}
                title="PubMed · Europe PMC · OpenAlex · CrossRef · arXiv · bioRxiv"
              >
                <Database className="h-3 w-3 shrink-0" />
                <span>{tr("Native RAG · 6 源", "Native RAG · 6 Sources")}</span>
              </span>
            </div>
          </div>

          {topics.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-[11px] text-[var(--text-muted)]">{tr("聚焦主题:", "Focus Topics:")}</span>
              {topics.map((t) => {
                const active = selectedTopicIds.includes(t.id);
                return (
                  <button
                    key={t.id}
                    type="button"
                    disabled={running}
                    onClick={() => toggleTopicId(t.id)}
                    className={`rounded-md border px-2 py-0.5 text-[11px] transition-colors ${
                      active
                        ? "border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--accent)]"
                        : "border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)]"
                    }`}
                  >
                    {t.name}
                  </button>
                );
              })}
            </div>
          )}
        </div>

        {/* Live Output Body */}
        <div className="flex-1 overflow-y-auto px-5 py-4">
          {statusLogs.length > 0 && (
            <div className="mb-3 flex flex-wrap items-center gap-1.5">
              {statusLogs.slice(-4).map((log, i) => (
                <span
                  key={`${log}-${i}`}
                  className="inline-flex items-center gap-1 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-0.5 text-[11px] text-[var(--text-secondary)]"
                >
                  {running && i === Math.min(statusLogs.length, 4) - 1 ? (
                    <Loader2 className="h-3 w-3 animate-spin text-[var(--accent)]" />
                  ) : (
                    <Wrench className="h-3 w-3 text-[var(--text-muted)]" />
                  )}
                  {log}
                </span>
              ))}
            </div>
          )}

          {errorMsg && (
            <div className="mb-4 flex items-start gap-2 rounded-xl border border-red-500/35 bg-red-500/10 p-3 text-xs text-[var(--danger,#ef4444)]">
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
              <span>{errorMsg}</span>
            </div>
          )}

          {markdown ? (
            <div
              className="orion-markdown text-xs"
              dangerouslySetInnerHTML={{ __html: renderMarkdownHtml(markdown) }}
            />
          ) : (
            <div className="flex h-64 flex-col items-center justify-center text-center text-xs text-[var(--text-muted)]">
              {running ? (
                <>
                  <Loader2 className="mb-2 h-6 w-6 animate-spin text-[var(--accent)]" />
                  {tr("巡检中 ({model})...", "Patrolling ({model})...", {
                    model: selectedModel || "AI",
                  })}
                </>
              ) : (
                <>
                  <Radar className="mb-2 h-7 w-7 opacity-40" />
                  {tr("选择时间窗口与模型后开始巡检", "Choose a time window and model to start patrol")}
                </>
              )}
            </div>
          )}
        </div>

        {/* Footer metrics */}
        {(usage || durationMs !== null) && (
          <div className="flex items-center justify-between border-t border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-5 py-2.5 text-[11px] text-[var(--text-muted)]">
            <span className="inline-flex items-center gap-1 text-[var(--emerald,#10b981)]">
              <CheckCircle2 className="h-3.5 w-3.5" />
              {tr("巡检完成", "Patrol complete")}
              {durationMs !== null ? ` · ${(durationMs / 1000).toFixed(1)}s` : ""}
            </span>
            {usage && (
              <span className="tabular-nums">
                {tr("Tokens: 输入", "Tokens: In")}{" "}
                <AnimatedNumber value={usage.inputTokens} localeString /> · {tr("输出", "Out")}{" "}
                <AnimatedNumber value={usage.outputTokens} localeString />
              </span>
            )}
          </div>
        )}
    </SpringDrawer>
  );
}
