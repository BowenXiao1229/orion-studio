import { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertCircle,
  BookPlus,
  Bot,
  Check,
  Copy,
  Crop,
  Lightbulb,
  Loader2,
  RotateCcw,
  Send,
  Square,
  Wrench,
  X,
  ZoomIn,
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
  convertAssetUrl,
  ideaCreate,
  isTauriRuntime,
  listenCodexDone,
  listenCodexError,
  listenCodexEvent,
  settingsGetAll,
  zoteroCreateNote,
} from "../../lib/tauri";
import { AiModelSelector } from "../AiModelSelector";
import {
  AnimatedNumber,
  EASE_OUT_EXPO,
  RevealBox,
  SpringModal,
  motion,
  useReducedMotion,
} from "../Motion";
import { renderMarkdownHtml } from "../scholars/useOrionTheme";
import type { PdfQuotePayload } from "./PdfReaderPane";

interface CodexChatPaneProps {
  detail: ZoteroItemDetail | null;
  pendingQuote: PdfQuotePayload | null;
  onClearQuote: () => void;
  onZoteroMutated: () => Promise<void>;
  widthPx: number;
}

const TEXT_QUICK_PROMPTS = [
  "核心创新与局限",
  "实验设计与统计",
  "对比课题切入点",
  "翻译并精解段落",
] as const;

const IMAGE_QUICK_PROMPTS = [
  "解读此图含义与结论",
  "分析图中数据与显著性",
  "拆解实验流程与对照",
] as const;

const DEFAULT_IMAGE_PROMPT = "请结合论文上下文解读这张框选区域的内容。";

function resolveClipImageSrc(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (
    trimmed.startsWith("data:") ||
    trimmed.startsWith("http://") ||
    trimmed.startsWith("https://") ||
    trimmed.startsWith("asset:") ||
    trimmed.startsWith("blob:")
  ) {
    return trimmed;
  }
  return convertAssetUrl(trimmed);
}

export function CodexChatPane({
  detail,
  pendingQuote,
  onClearQuote,
  onZoteroMutated,
  widthPx,
}: CodexChatPaneProps) {
  const reducedMotion = useReducedMotion();
  const itemKey = detail?.summary.key ?? null;

  const [aiStatus, setAiStatus] = useState<AiProviderStatus | null>(null);
  const [messages, setMessages] = useState<ZoteroMessage[]>([]);
  const [loadingSession, setLoadingSession] = useState(false);

  // Per-session controls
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

  // Action feedback & image lightbox
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [savedNoteIds, setSavedNoteIds] = useState<Set<string>>(new Set());
  const [savedIdeaIds, setSavedIdeaIds] = useState<Set<string>>(new Set());
  const [actionToast, setActionToast] = useState<string | null>(null);
  const [lightboxImageSrc, setLightboxImageSrc] = useState<string | null>(null);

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
    }, 3000);
  }, []);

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

  useEffect(() => {
    if (pendingQuote) {
      textareaRef.current?.focus();
    }
  }, [pendingQuote]);

  useEffect(() => {
    scrollBottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages.length, streamText, streamStatus]);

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
          setStreamStatus(ev.text ? `思考：${ev.text.slice(0, 60)}` : "思考中...");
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
              quotedImagePath: null,
              usage: payload.usage,
              createdAt: new Date().toISOString(),
            };
            return [...prev, assistantMsg];
          });
        }
        setStreamText("");
        setStreamUsage(payload.usage);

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
          payload.cancelled ? "已停止生成" : payload.message || `错误 (${payload.code})`,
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
    const quote = pendingQuote;
    const rawText = (customPrompt ?? input).trim();
    const textToSend = rawText || (quote?.imageDataUrl ? DEFAULT_IMAGE_PROMPT : "");
    if (!textToSend) return;

    if (!customPrompt) setInput("");
    if (quote) onClearQuote();

    setErrorMsg(null);
    setStreamText("");
    setStreamUsage(null);
    setStreamStatus(`正在调用 ${modelName || "AI"}...`);
    setStreaming(true);

    const tempUser: ZoteroMessage = {
      id: `user-${Date.now()}`,
      sessionId: `zotero:${itemKey}`,
      role: "user",
      content: textToSend,
      quotedText: quote?.text?.trim() ? quote.text : null,
      quotedPage: quote?.page ?? null,
      quotedImagePath: quote?.imageDataUrl ?? null,
      usage: null,
      createdAt: new Date().toISOString(),
    };
    setMessages((prev) => [...prev, tempUser]);

    try {
      const handle = await codexSendPaperMessage({
        zoteroItemKey: itemKey,
        attachmentKey: detail.summary.primaryPdfKey,
        message: textToSend,
        quotedText: quote?.text?.trim() ? quote.text : null,
        quotedPage: quote?.page ?? null,
        quotedImageBase64: quote?.imageDataUrl ?? null,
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
      showToast("已开启新会话");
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
        title: `伴读笔记 · ${detail.summary.title.slice(0, 30)}`,
        contentMarkdownOrHtml: html,
        isHtml: true,
        tags: ["AI-Note", "Orion-Studio"],
      });
      setSavedNoteIds((prev) => new Set(prev).add(msg.id));
      showToast(created.syncStatus === "pending" ? "已加入写回队列" : "已写入 Zotero 笔记");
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
        researchLine: detail.summary.tags[0] || "",
        tags: ["文献伴读", ...detail.summary.tags.slice(0, 2)],
        source: "Zotero 伴读",
        priority: "medium",
        linkedZoteroKey: itemKey,
      });
      setSavedIdeaIds((prev) => new Set(prev).add(msg.id));
      showToast("已转存 Idea");
    } catch (err) {
      showToast(`转存失败：${err instanceof Error ? err.message : String(err)}`);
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

  const hasImageQuote = Boolean(pendingQuote?.imageDataUrl);
  const quickPrompts = hasImageQuote ? IMAGE_QUICK_PROMPTS : TEXT_QUICK_PROMPTS;
  const canSend = Boolean(itemKey && (input.trim().length > 0 || hasImageQuote));

  return (
    <aside
      style={{ width: `${widthPx}px` }}
      className="flex h-full shrink-0 flex-col border-l border-[var(--border-subtle)] bg-[var(--bg-surface)]"
    >
      {/* Compact Header */}
      <div className="space-y-2 border-b border-[var(--border-subtle)] px-3.5 py-2.5">
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <span
              title={aiStatus?.summary || "AI 引擎"}
              className={`h-2 w-2 shrink-0 rounded-full ${healthDot}`}
            />
            <span className="truncate text-xs font-semibold text-[var(--text-primary)]">
              AI 伴读
            </span>
          </div>

          <button
            type="button"
            disabled={!itemKey || streaming}
            onClick={() => void handleResetSession()}
            title="新建当前论文会话"
            className="inline-flex shrink-0 items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2 py-1 text-[11px] text-[var(--text-secondary)] hover:border-[var(--accent)] hover:text-[var(--text-primary)] disabled:opacity-45"
          >
            <RotateCcw className="h-3 w-3" />
            新会话
          </button>
        </div>

        {/* Model + Reasoning Effort */}
        <div className="flex items-center justify-between gap-2">
          <AiModelSelector
            variant="inline"
            align="left"
            value={modelName}
            disabled={streaming}
            onChange={(m) => {
              setModelName(m);
              showToast(`模型已切换为 ${m}`);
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
            <label className="inline-flex cursor-pointer items-center gap-1.5 text-[var(--text-secondary)]">
              <input
                type="checkbox"
                disabled={streaming}
                checked={useMcp}
                onChange={(e) => setUseMcp(e.target.checked)}
                className="accent-[var(--accent)]"
              />
              <span>MCP 工具</span>
            </label>

            <label className="inline-flex cursor-pointer items-center gap-1.5 text-[var(--text-secondary)]">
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

      <RevealBox show={Boolean(actionToast)}>
        {actionToast && (
          <div className="border-b border-emerald-500/30 bg-emerald-500/10 px-3.5 py-1.5 text-[11px] text-[var(--emerald,#10b981)]">
            {actionToast}
          </div>
        )}
      </RevealBox>

      {/* Messages Feed */}
      <div className="flex-1 space-y-3 overflow-y-auto px-3.5 py-3">
        {!itemKey ? (
          <div className="flex h-full flex-col items-center justify-center text-center text-xs text-[var(--text-muted)]">
            <Bot className="mb-2 h-7 w-7 opacity-30" />
            选择文献后开始提问
          </div>
        ) : loadingSession ? (
          <div className="flex h-36 items-center justify-center gap-2 text-xs text-[var(--text-muted)]">
            <Loader2 className="h-4 w-4 animate-spin text-[var(--accent)]" />
            加载会话...
          </div>
        ) : (
          <>
            {messages.length === 0 && !streaming && (
              <div className="flex flex-col items-center justify-center py-10 text-center text-xs text-[var(--text-muted)]">
                划选文字或直接框选图像即可提问
              </div>
            )}

            {messages.map((msg) => {
              const isUser = msg.role === "user";
              if (isUser) {
                const imgSrc = resolveClipImageSrc(msg.quotedImagePath);
                return (
                  <motion.div
                    key={msg.id}
                    initial={reducedMotion ? false : { opacity: 0, y: 6 }}
                    animate={{ opacity: 1, y: 0 }}
                    transition={{ duration: 0.18, ease: EASE_OUT_EXPO }}
                    className="flex flex-col items-end"
                  >
                    <div className="max-w-[92%] rounded-2xl rounded-tr-sm bg-[var(--accent)] px-3.5 py-2.5 text-xs leading-relaxed text-white shadow-xs">
                      {imgSrc && (
                        <div className="mb-2 overflow-hidden rounded-lg border border-white/20 bg-white/95 p-1">
                          <button
                            type="button"
                            onClick={() => setLightboxImageSrc(imgSrc)}
                            title="点击查看大图"
                            className="group relative block w-full overflow-hidden rounded"
                          >
                            <img
                              src={imgSrc}
                              alt="PDF 框选区域"
                              className="mx-auto max-h-44 w-auto object-contain"
                            />
                            <span className="absolute right-1.5 bottom-1.5 inline-flex items-center gap-0.5 rounded bg-slate-950/70 px-1.5 py-0.5 text-[10px] text-white opacity-0 transition-opacity group-hover:opacity-100">
                              <ZoomIn className="h-2.5 w-2.5" />
                              {msg.quotedPage ? `P.${msg.quotedPage}` : "大图"}
                            </span>
                          </button>
                        </div>
                      )}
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
                  </motion.div>
                );
              }

              const noteSaved = savedNoteIds.has(msg.id);
              const ideaSaved = savedIdeaIds.has(msg.id);
              const copied = copiedId === msg.id;

              return (
                <motion.div
                  key={msg.id}
                  initial={reducedMotion ? false : { opacity: 0, y: 6 }}
                  animate={{ opacity: 1, y: 0 }}
                  transition={{ duration: 0.2, ease: EASE_OUT_EXPO }}
                  className="rounded-2xl rounded-tl-sm border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3.5"
                >
                  <div
                    className="orion-markdown text-xs"
                    dangerouslySetInnerHTML={{ __html: renderMarkdownHtml(msg.content) }}
                  />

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
                        {noteSaved ? "已写入" : "写回笔记"}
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
                </motion.div>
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
                    生成中...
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
        {/* Quick Prompts */}
        <div className="flex flex-wrap gap-1.5">
          {quickPrompts.map((chip) => (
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

        {/* Quote / Cropped Image Context Chip */}
        <RevealBox show={Boolean(pendingQuote)}>
          {pendingQuote && (
            <div className="flex items-start justify-between gap-2 rounded-lg border border-[var(--accent)]/40 bg-[var(--accent-soft)] p-2 text-[11px] text-[var(--text-primary)]">
              <div className="flex min-w-0 flex-1 items-center gap-2">
                {pendingQuote.imageDataUrl && (
                  <button
                    type="button"
                    onClick={() => setLightboxImageSrc(pendingQuote.imageDataUrl!)}
                    title="查看大图"
                    className="shrink-0 overflow-hidden rounded border border-black/15 bg-white"
                  >
                    <img
                      src={pendingQuote.imageDataUrl}
                      alt="框选图像"
                      className="h-12 max-w-[96px] object-contain"
                    />
                  </button>
                )}
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1 font-semibold text-[var(--accent)]">
                    {pendingQuote.imageDataUrl && <Crop className="h-3 w-3" />}
                    <span>
                      {pendingQuote.imageDataUrl ? "框选" : "引用"} P.{pendingQuote.page}
                    </span>
                  </div>
                  {pendingQuote.text && (
                    <div className="mt-0.5 line-clamp-2 text-[var(--text-secondary)]">
                      “{pendingQuote.text}”
                    </div>
                  )}
                </div>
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
        </RevealBox>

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
              !itemKey
                ? "请先选择一篇文献"
                : hasImageQuote
                  ? "提问这张框选图（直接 Enter 解读）..."
                  : "输入问题（Enter 发送）..."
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
              disabled={!canSend}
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
            输入 <AnimatedNumber value={streamUsage.inputTokens} localeString /> · 输出{" "}
            <AnimatedNumber value={streamUsage.outputTokens} localeString /> tok
          </div>
        )}
      </div>

      {/* Full-size Image Preview Lightbox */}
      <SpringModal
        open={Boolean(lightboxImageSrc)}
        onClose={() => setLightboxImageSrc(null)}
        panelClassName="relative max-h-[86vh] max-w-[88vw] overflow-hidden rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)] p-3 shadow-2xl"
      >
        {lightboxImageSrc && (
          <>
            <button
              type="button"
              onClick={() => setLightboxImageSrc(null)}
              className="absolute top-2.5 right-2.5 z-10 rounded-lg bg-black/55 p-1.5 text-white hover:bg-black/75"
            >
              <X className="h-4 w-4" />
            </button>
            <img
              src={lightboxImageSrc}
              alt="框选图像大图"
              className="max-h-[80vh] max-w-[82vw] rounded-lg bg-white object-contain"
            />
          </>
        )}
      </SpringModal>
    </aside>
  );
}
