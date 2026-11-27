import { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertCircle,
  BookPlus,
  Bot,
  Check,
  Copy,
  Lightbulb,
  Loader2,
  RotateCcw,
  Send,
  Sparkles,
  Square,
  Wrench,
  X,
} from "lucide-react";
import type {
  AiProviderStatus,
  CodexUsage,
  ReasoningEffort,
  ZoteroItemDetail,
  ZoteroMessage,
} from "../../types/orion";
import {
  aiGetStatus,
  codexCancel,
  codexGetPaperSession,
  codexResetPaperSession,
  codexSendPaperMessage,
  ideaCreate,
  isTauriRuntime,
  listenCodexDone,
  listenCodexError,
  listenCodexEvent,
  settingsGetAll,
  zoteroCreateNote,
} from "../../lib/tauri";
import { AiModelSelector } from "../AiModelSelector";
import { AnimatedNumber } from "../Motion";
import { renderMarkdownHtml } from "../scholars/useOrionTheme";
import type { PdfQuotePayload } from "./PdfReaderPane";

interface CodexChatPaneProps {
  detail: ZoteroItemDetail | null;
  pendingQuote: PdfQuotePayload | null;
  onClearQuote: () => void;
  onZoteroMutated: () => Promise<void>;
  widthPx: number;
}

const QUICK_PROMPTS = [
  "提炼核心创新与局限",
  "拆解实验设计与统计方法",
  "对比我当前课题找切入点",
  "翻译并精解选中段落",
] as const;

export function CodexChatPane({
  detail,
  pendingQuote,
  onClearQuote,
  onZoteroMutated,
  widthPx,
}: CodexChatPaneProps) {
  const itemKey = detail?.summary.key ?? null;

  const [aiStatus, setAiStatus] = useState<AiProviderStatus | null>(null);
  const [messages, setMessages] = useState<ZoteroMessage[]>([]);
  const [loadingSession, setLoadingSession] = useState(false);

  // Per-session controls (Model directly selectable in header!)
  const [effort, setEffort] = useState<ReasoningEffort>("medium");
  const [useMcp, setUseMcp] = useState<boolean>(false);
  const [enableWebSearch, setEnableWebSearch] = useState<boolean>(false);
  const [modelName, setModelName] = useState<string>("");

  // Streaming state
  const [input, setInput] = useState("");
  const [streaming, setStreaming] = useState(false);
  const [activeRunId, setActiveRunId] = useState<string | null>(null);
  const [streamText, setStreamText] = useState("");
  const [streamStatus, setStreamStatus] = useState<string | null>(null);
  const [streamUsage, setStreamUsage] = useState<CodexUsage | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Action feedback states
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [savedNoteIds, setSavedNoteIds] = useState<Set<string>>(new Set());
  const [savedIdeaIds, setSavedIdeaIds] = useState<Set<string>>(new Set());
  const [actionToast, setActionToast] = useState<string | null>(null);

  const activeRunIdRef = useRef<string | null>(null);
  const itemKeyRef = useRef<string | null>(null);
  const lastProviderRef = useRef<string | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const scrollBottomRef = useRef<HTMLDivElement | null>(null);

  itemKeyRef.current = itemKey;

  const showToast = useCallback((msg: string) => {
    setActionToast(msg);
    window.setTimeout(() => {
      setActionToast((curr) => (curr === msg ? null : curr));
    }, 3200);
  }, []);

  // Sync unified AI status & refresh model when provider switches (or before a paper session is loaded)
  useEffect(() => {
    if (!isTauriRuntime()) return;
    const syncStatusAndDefaults = () => {
      void aiGetStatus()
        .then((st) => {
          setAiStatus(st);
          const providerChanged =
            lastProviderRef.current !== null && lastProviderRef.current !== st.activeProvider;
          lastProviderRef.current = st.activeProvider;
          if (providerChanged || !itemKeyRef.current) {
            setModelName(st.activeModel || "");
          }
        })
        .catch(() => {
          setAiStatus(null);
        });

      void settingsGetAll()
        .then((s) => {
          if (itemKeyRef.current) return;
          if (
            s.codexEffort === "low" ||
            s.codexEffort === "medium" ||
            s.codexEffort === "high" ||
            s.codexEffort === "xhigh"
          ) {
            setEffort(s.codexEffort);
          }
          setUseMcp(Boolean(s.codexUseMcp));
        })
        .catch(() => {});
    };
    syncStatusAndDefaults();
    window.addEventListener("orion:ai-updated", syncStatusAndDefaults);
    return () => window.removeEventListener("orion:ai-updated", syncStatusAndDefaults);
  }, []);

  // Load persisted session when paper changes
  const refreshSession = useCallback(async (key: string) => {
    setLoadingSession(true);
    setErrorMsg(null);
    setStreamText("");
    setStreamStatus(null);
    try {
      const sess = await codexGetPaperSession(key);
      if (itemKeyRef.current !== key) return;
      setMessages(sess.messages);
      if (sess.model) setModelName(sess.model);
      if (
        sess.reasoningEffort === "low" ||
        sess.reasoningEffort === "medium" ||
        sess.reasoningEffort === "high" ||
        sess.reasoningEffort === "xhigh"
      ) {
        setEffort(sess.reasoningEffort);
      }
      setUseMcp(sess.useMcp);
    } catch (err) {
      if (itemKeyRef.current === key) {
        setErrorMsg(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (itemKeyRef.current === key) setLoadingSession(false);
    }
  }, []);

  useEffect(() => {
    setStreaming(false);
    setActiveRunId(null);
    activeRunIdRef.current = null;
    setStreamText("");
    setStreamStatus(null);
    setStreamUsage(null);
    setErrorMsg(null);
    if (!itemKey) {
      setMessages([]);
      return;
    }
    void refreshSession(itemKey);
  }, [itemKey, refreshSession]);

  // Focus composer when user triggers "问 Codex" from PDF highlight
  useEffect(() => {
    if (pendingQuote) {
      textareaRef.current?.focus();
    }
  }, [pendingQuote]);

  // Auto-scroll messages
  useEffect(() => {
    scrollBottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages.length, streamText, streamStatus]);

  // Subscribe to Codex streaming events strictly filtered by sessionKey === "zotero:" + itemKey
  useEffect(() => {
    let disposed = false;
    let unEv: (() => void) | null = null;
    let unDone: (() => void) | null = null;
    let unErr: (() => void) | null = null;

    void (async () => {
      const u1 = await listenCodexEvent((ev) => {
        const expectedSession = itemKeyRef.current ? `zotero:${itemKeyRef.current}` : "";
        if (!expectedSession || ev.sessionKey !== expectedSession) return;
        if (activeRunIdRef.current && ev.runId !== activeRunIdRef.current) return;

        if (ev.kind === "message_delta" && ev.text) {
          setStreamText((prev) => prev + ev.text);
          setStreamStatus(null);
        } else if (ev.kind === "message" && ev.text) {
          setStreamText(ev.text);
          setStreamStatus(null);
        } else if (ev.kind === "thinking") {
          setStreamStatus(ev.text ? `思考中：${ev.text.slice(0, 60)}` : "Codex 深度推理中...");
        } else if (ev.kind === "tool_start") {
          setStreamStatus(`调用工具：${ev.toolName || "MCP"}`);
        } else if (ev.kind === "tool_end") {
          setStreamStatus(`工具返回：${ev.toolName || "MCP"}`);
        } else if (ev.kind === "status" && ev.status) {
          setStreamStatus(ev.status);
        } else if (ev.kind === "usage" && ev.usage) {
          setStreamUsage(ev.usage);
        }
      });
      if (disposed) {
        u1();
        return;
      }
      unEv = u1;

      const u2 = await listenCodexDone((payload) => {
        const expectedSession = itemKeyRef.current ? `zotero:${itemKeyRef.current}` : "";
        if (!expectedSession || payload.sessionKey !== expectedSession) return;
        if (activeRunIdRef.current && payload.runId !== activeRunIdRef.current) return;

        setStreaming(false);
        setActiveRunId(null);
        activeRunIdRef.current = null;
        setStreamStatus(null);

        const finalContent = payload.finalText;
        if (finalContent) {
          setMessages((prev) => {
            const assistantMsg: ZoteroMessage = {
              id: `assistant-${payload.runId}`,
              sessionId: payload.sessionKey,
              role: "assistant",
              content: finalContent,
              quotedText: null,
              quotedPage: null,
              usage: payload.usage,
              createdAt: new Date().toISOString(),
            };
            return [...prev, assistantMsg];
          });
        }
        setStreamText("");
        setStreamUsage(payload.usage);

        // Refresh persisted DB session so message IDs & metadata match backend
        if (itemKeyRef.current) {
          const capturedKey = itemKeyRef.current;
          void codexGetPaperSession(capturedKey)
            .then((sess) => {
              if (itemKeyRef.current === capturedKey) {
                setMessages(sess.messages);
              }
            })
            .catch(() => {});
        }
      });
      if (disposed) {
        u2();
        return;
      }
      unDone = u2;

      const u3 = await listenCodexError((payload) => {
        const expectedSession = itemKeyRef.current ? `zotero:${itemKeyRef.current}` : "";
        if (!expectedSession || payload.sessionKey !== expectedSession) return;
        if (activeRunIdRef.current && payload.runId !== activeRunIdRef.current) return;

        setStreaming(false);
        setActiveRunId(null);
        activeRunIdRef.current = null;
        setStreamStatus(null);
        setErrorMsg(
          payload.cancelled ? "已停止生成" : payload.message || `Codex 错误 (${payload.code})`,
        );
      });
      if (disposed) {
        u3();
        return;
      }
      unErr = u3;
    })();

    return () => {
      disposed = true;
      unEv?.();
      unDone?.();
      unErr?.();
    };
  }, []);

  async function handleSend(customPrompt?: string) {
    if (!detail || !itemKey || streaming) return;
    const textToSend = (customPrompt ?? input).trim();
    if (!textToSend) return;

    const quote = pendingQuote;
    if (!customPrompt) setInput("");
    if (quote) onClearQuote();

    setErrorMsg(null);
    setStreamText("");
    setStreamUsage(null);
    setStreamStatus(`正在调用 ${modelName || "Codex"}...`);
    setStreaming(true);

    // Optimistic user bubble
    const tempUser: ZoteroMessage = {
      id: `user-${Date.now()}`,
      sessionId: `zotero:${itemKey}`,
      role: "user",
      content: textToSend,
      quotedText: quote?.text ?? null,
      quotedPage: quote?.page ?? null,
      usage: null,
      createdAt: new Date().toISOString(),
    };
    setMessages((prev) => [...prev, tempUser]);

    try {
      const handle = await codexSendPaperMessage({
        zoteroItemKey: itemKey,
        attachmentKey: detail.summary.primaryPdfKey,
        message: textToSend,
        quotedText: quote?.text ?? null,
        quotedPage: quote?.page ?? null,
        useMcp,
        enableWebSearch,
        model: modelName || null,
        reasoningEffort: effort,
      });
      setActiveRunId(handle.runId);
      activeRunIdRef.current = handle.runId;
    } catch (err) {
      setStreaming(false);
      setStreamStatus(null);
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleCancel() {
    if (!activeRunId) return;
    try {
      await codexCancel(activeRunId);
    } catch {
      // noop
    }
  }

  async function handleResetSession() {
    if (!itemKey || streaming) return;
    try {
      await codexResetPaperSession(itemKey);
      setMessages([]);
      setStreamText("");
      setErrorMsg(null);
      showToast("已开启本文献的新 Codex 会话");
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleWriteBackNote(msg: ZoteroMessage) {
    if (!detail || !itemKey) return;
    try {
      const html = renderMarkdownHtml(msg.content);
      const created = await zoteroCreateNote({
        parentItemKey: itemKey,
        title: `Codex 伴读笔记 · ${detail.summary.title.slice(0, 30)}`,
        contentMarkdownOrHtml: html,
        isHtml: true,
        tags: ["Codex-AI", "Orion-Studio"],
      });
      setSavedNoteIds((prev) => new Set(prev).add(msg.id));
      showToast(
        created.syncStatus === "pending"
          ? "已加入 Zotero 回写队列（关闭 Zotero 后一键同步）"
          : "已直写为 Zotero 子笔记",
      );
      await onZoteroMutated();
    } catch (err) {
      showToast(`回写笔记失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async function handleSaveMessageIdea(msg: ZoteroMessage) {
    if (!detail || !itemKey) return;
    try {
      await ideaCreate({
        title: `伴读洞察 · ${detail.summary.title.slice(0, 42)}`,
        content: `${msg.content}\n\n---\n关联文献：${detail.summary.title} (${detail.summary.year || ""})`,
        status: "inbox",
        researchLine: detail.summary.tags[0] || "文献伴读",
        tags: ["Codex 伴读", ...detail.summary.tags.slice(0, 2)],
        source: "Codex PDF 伴读",
        priority: "medium",
        linkedZoteroKey: itemKey,
      });
      setSavedIdeaIds((prev) => new Set(prev).add(msg.id));
      showToast("已转存至想法记录");
    } catch (err) {
      showToast(`转存 Idea 失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async function handleCopyMessage(msg: ZoteroMessage) {
    try {
      await navigator.clipboard.writeText(msg.content);
      setCopiedId(msg.id);
      window.setTimeout(() => {
        setCopiedId((curr) => (curr === msg.id ? null : curr));
      }, 1800);
    } catch {
      showToast("复制失败");
    }
  }

  const isCustomApi = aiStatus?.activeProvider === "custom_api";
  const healthDot = aiStatus
    ? aiStatus.ready
      ? "bg-emerald-500"
      : "bg-amber-400"
    : "bg-slate-400";

  return (
    <aside
      style={{ width: `${widthPx}px` }}
      className="flex h-full shrink-0 flex-col border-l border-[var(--border-subtle)] bg-[var(--bg-surface)]"
    >
      {/* Header: AI Health + Direct Model Dropdown + Effort + Optional Codex MCP + New Session */}
      <div className="space-y-2 border-b border-[var(--border-subtle)] px-3.5 py-2.5">
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <span
              title={aiStatus?.summary || "AI 引擎状态"}
              className={`h-2 w-2 shrink-0 rounded-full ${healthDot}`}
            />
            <span className="truncate text-xs font-semibold text-[var(--text-primary)]">
              AI 文献伴读
            </span>
          </div>

          <button
            type="button"
            disabled={!itemKey || streaming}
            onClick={() => void handleResetSession()}
            title="清空当前论文会话上下文并开启新会话"
            className="inline-flex shrink-0 items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2 py-1 text-[11px] text-[var(--text-secondary)] hover:border-[var(--accent)] hover:text-[var(--text-primary)] disabled:opacity-45"
          >
            <RotateCcw className="h-3 w-3" />
            新会话
          </button>
        </div>

        {/* Inline AI Model Dropdown Selector */}
        <div className="flex items-center justify-between gap-2">
          <AiModelSelector
            variant="inline"
            align="left"
            value={modelName}
            disabled={streaming}
            onChange={(m) => {
              setModelName(m);
              showToast(`伴读模型已切换为 ${m}`);
            }}
            className="min-w-0 flex-1"
          />

          <div className="flex shrink-0 items-center gap-1 text-[11px]">
            <span className="text-[var(--text-muted)]">深度</span>
            <select
              value={effort}
              disabled={streaming}
              onChange={(e) => setEffort(e.target.value as ReasoningEffort)}
              className="h-7 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-1.5 text-[11px] text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
            >
              <option value="low">low</option>
              <option value="medium">medium</option>
              <option value="high">high</option>
              <option value="xhigh">xhigh</option>
            </select>
          </div>
        </div>

        {!isCustomApi && (
          <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
            <label
              className="inline-flex cursor-pointer items-center gap-1.5 text-[var(--text-secondary)]"
              title="可选：允许 Codex CLI 调用您在 ~/.codex 中自配的本地 MCP 工具"
            >
              <input
                type="checkbox"
                disabled={streaming}
                checked={useMcp}
                onChange={(e) => setUseMcp(e.target.checked)}
                className="accent-[var(--accent)]"
              />
              <span>启用自配 MCP 工具</span>
            </label>

            <label
              className="inline-flex cursor-pointer items-center gap-1.5 text-[var(--text-secondary)]"
              title="开启 Codex 联网搜索（--search）核查最新文献与引用"
            >
              <input
                type="checkbox"
                disabled={streaming}
                checked={enableWebSearch}
                onChange={(e) => setEnableWebSearch(e.target.checked)}
                className="accent-[var(--accent)]"
              />
              <span>联网检索</span>
            </label>
          </div>
        )}
      </div>

      {actionToast && (
        <div className="border-b border-emerald-500/30 bg-emerald-500/10 px-3.5 py-1.5 text-[11px] text-[var(--emerald,#10b981)]">
          {actionToast}
        </div>
      )}

      {/* Messages Feed */}
      <div className="flex-1 space-y-3 overflow-y-auto px-3.5 py-3">
        {!itemKey ? (
          <div className="flex h-full flex-col items-center justify-center text-center text-xs text-[var(--text-muted)]">
            <Bot className="mb-2 h-8 w-8 opacity-35" />
            选择文献后，Codex 将自动注入论文元数据与正文上下文并保持独立持久会话。
          </div>
        ) : loadingSession ? (
          <div className="flex h-36 items-center justify-center gap-2 text-xs text-[var(--text-muted)]">
            <Loader2 className="h-4 w-4 animate-spin text-[var(--accent)]" />
            恢复历史伴读会话...
          </div>
        ) : (
          <>
            {messages.length === 0 && !streaming && (
              <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3.5 text-xs">
                <div className="flex items-center gap-1.5 font-semibold text-[var(--text-primary)]">
                  <Sparkles className="h-3.5 w-3.5 text-[var(--accent)]" />
                  已绑定当前文献上下文
                </div>
                <p className="mt-1 leading-relaxed text-[var(--text-muted)]">
                  在左侧 PDF 中划选任意段落点击「问 Codex」，或上方直接切换 GPT 模型后点击下方快捷指令开始精读。
                </p>
              </div>
            )}

            {messages.map((msg) => {
              const isUser = msg.role === "user";
              if (isUser) {
                return (
                  <div key={msg.id} className="flex flex-col items-end">
                    <div className="max-w-[92%] rounded-2xl rounded-tr-sm bg-[var(--accent)] px-3.5 py-2.5 text-xs leading-relaxed text-white shadow-xs">
                      {msg.quotedText && (
                        <div className="mb-2 rounded-lg bg-black/20 px-2.5 py-1.5 text-[11px] leading-snug text-white/90">
                          <div className="font-semibold opacity-80">
                            引用{msg.quotedPage ? ` P.${msg.quotedPage}` : ""}
                          </div>
                          <div className="mt-0.5 line-clamp-3">“{msg.quotedText}”</div>
                        </div>
                      )}
                      <div className="whitespace-pre-wrap">{msg.content}</div>
                    </div>
                  </div>
                );
              }

              const noteSaved = savedNoteIds.has(msg.id);
              const ideaSaved = savedIdeaIds.has(msg.id);
              const copied = copiedId === msg.id;

              return (
                <div
                  key={msg.id}
                  className="rounded-2xl rounded-tl-sm border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3.5"
                >
                  <div
                    className="orion-markdown text-xs"
                    dangerouslySetInnerHTML={{ __html: renderMarkdownHtml(msg.content) }}
                  />

                  {/* Usage + 3 Action Buttons */}
                  <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-subtle)] pt-2">
                    <div className="flex flex-wrap items-center gap-1">
                      <button
                        type="button"
                        onClick={() => void handleWriteBackNote(msg)}
                        className={`inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium transition-colors ${
                          noteSaved
                            ? "bg-emerald-500/15 text-[var(--emerald,#10b981)]"
                            : "bg-[var(--bg-elevated)] text-[var(--text-secondary)] hover:text-[var(--accent)]"
                        }`}
                      >
                        {noteSaved ? <Check className="h-3 w-3" /> : <BookPlus className="h-3 w-3" />}
                        {noteSaved ? "已写入笔记" : "回写 Zotero 笔记"}
                      </button>

                      <button
                        type="button"
                        onClick={() => void handleSaveMessageIdea(msg)}
                        className={`inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium transition-colors ${
                          ideaSaved
                            ? "bg-emerald-500/15 text-[var(--emerald,#10b981)]"
                            : "bg-[var(--bg-elevated)] text-[var(--text-secondary)] hover:text-amber-400"
                        }`}
                      >
                        {ideaSaved ? <Check className="h-3 w-3" /> : <Lightbulb className="h-3 w-3" />}
                        {ideaSaved ? "已存 Idea" : "转存 Idea"}
                      </button>

                      <button
                        type="button"
                        onClick={() => void handleCopyMessage(msg)}
                        className="inline-flex items-center gap-1 rounded-md bg-[var(--bg-elevated)] px-2 py-1 text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                      >
                        {copied ? <Check className="h-3 w-3 text-emerald-400" /> : <Copy className="h-3 w-3" />}
                        {copied ? "已复制" : "复制"}
                      </button>
                    </div>

                    {msg.usage && (
                      <span className="text-[10px] tabular-nums text-[var(--text-muted)]">
                        {msg.usage.inputTokens + msg.usage.outputTokens} tok
                      </span>
                    )}
                  </div>
                </div>
              );
            })}

            {/* Live Streaming Assistant Bubble */}
            {streaming && (
              <div className="rounded-2xl rounded-tl-sm border border-[var(--accent)]/40 bg-[var(--bg-canvas)] p-3.5">
                {streamStatus && (
                  <div className="mb-2 inline-flex items-center gap-1.5 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-0.5 text-[11px] text-[var(--accent)]">
                    {streamStatus.startsWith("调用工具") ? (
                      <Wrench className="h-3 w-3 animate-pulse" />
                    ) : (
                      <Loader2 className="h-3 w-3 animate-spin" />
                    )}
                    {streamStatus}
                  </div>
                )}
                {streamText ? (
                  <div
                    className="orion-markdown text-xs"
                    dangerouslySetInnerHTML={{ __html: renderMarkdownHtml(streamText) }}
                  />
                ) : (
                  <div className="flex items-center gap-2 text-xs text-[var(--text-muted)]">
                    <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--accent)]" />
                    Codex 正在阅读并生成回复...
                  </div>
                )}
              </div>
            )}

            {errorMsg && (
              <div className="flex items-start gap-2 rounded-xl border border-red-500/35 bg-red-500/10 p-2.5 text-xs text-[var(--danger,#ef4444)]">
                <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                <span>{errorMsg}</span>
              </div>
            )}

            <div ref={scrollBottomRef} />
          </>
        )}
      </div>

      {/* Bottom Composer Area */}
      <div className="shrink-0 space-y-2 border-t border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
        {/* Quick Academic Prompt Chips */}
        <div className="flex flex-wrap gap-1.5">
          {QUICK_PROMPTS.map((chip) => (
            <button
              key={chip}
              type="button"
              disabled={!itemKey || streaming}
              onClick={() => void handleSend(chip)}
              className="rounded-full border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1 text-[11px] text-[var(--text-secondary)] transition-colors hover:border-[var(--accent)] hover:text-[var(--accent)] disabled:opacity-40"
            >
              {chip}
            </button>
          ))}
        </div>

        {/* Quote Context Chip from PDF Selection */}
        {pendingQuote && (
          <div className="flex items-start justify-between gap-2 rounded-lg border border-[var(--accent)]/40 bg-[var(--accent-soft)] px-2.5 py-1.5 text-[11px] text-[var(--text-primary)]">
            <div className="min-w-0">
              <span className="font-semibold text-[var(--accent)]">
                引用 P.{pendingQuote.page}:
              </span>{" "}
              <span className="line-clamp-2 text-[var(--text-secondary)]">
                “{pendingQuote.text}”
              </span>
            </div>
            <button
              type="button"
              onClick={onClearQuote}
              className="shrink-0 rounded p-0.5 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        )}

        {/* Multiline Input + Send / Stop Button */}
        <div className="flex items-end gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-2 focus-within:border-[var(--accent)]">
          <textarea
            ref={textareaRef}
            rows={2}
            disabled={!itemKey}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                void handleSend();
              }
            }}
            placeholder={
              itemKey
                ? `向 ${modelName || "Codex"} 提问这篇论文（Enter 发送，Shift+Enter 换行）...`
                : "请先在左侧选择一篇文献"
            }
            className="max-h-32 min-h-[44px] flex-1 resize-none bg-transparent text-xs leading-relaxed text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none"
          />

          {streaming ? (
            <button
              type="button"
              onClick={() => void handleCancel()}
              title="停止生成"
              className="inline-flex h-8 shrink-0 items-center gap-1 rounded-lg bg-red-500/90 px-3 text-xs font-medium text-white hover:bg-red-500"
            >
              <Square className="h-3 w-3 fill-current" />
              停止
            </button>
          ) : (
            <button
              type="button"
              disabled={!itemKey || !input.trim()}
              onClick={() => void handleSend()}
              className="inline-flex h-8 shrink-0 items-center gap-1 rounded-lg bg-[var(--accent)] px-3 text-xs font-semibold text-white transition-opacity hover:opacity-90 disabled:opacity-40"
            >
              <Send className="h-3.5 w-3.5" />
              发送
            </button>
          )}
        </div>

        {streamUsage && (
          <div className="text-right text-[10px] tabular-nums text-[var(--text-muted)]">
            上次消耗: 输入 <AnimatedNumber value={streamUsage.inputTokens} localeString /> · 输出{" "}
            <AnimatedNumber value={streamUsage.outputTokens} localeString /> tokens
          </div>
        )}
      </div>
    </aside>
  );
}
