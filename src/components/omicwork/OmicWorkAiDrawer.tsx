import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  BookmarkPlus,
  Check,
  Copy,
  FileCheck2,
  Loader2,
  MessageSquare,
  Play,
  Send,
  Sparkles,
  Square,
  Trash2,
  Wrench,
  X,
} from "lucide-react";
import type { AiProviderStatus, CodexUsage } from "../../types/orion";
import type {
  OmicWorkAiStreamEvent,
  OmicWorkAiTaskInput,
  OmicWorkAiTaskKind,
  OmicWorkMilestoneDraft,
  OmicWorkSessionDetail,
} from "../../types/omicwork";
import {
  copyTextToClipboard,
  extractSessionDetail,
  listenOmicWorkAiStream,
  omicworkApplyMilestoneDraft,
  omicworkCancelAiTask,
  omicworkRunAiTask,
} from "../../lib/omicworkApi";
import { aiGetStatus, isTauriRuntime } from "../../lib/tauri";
import { AiModelSelector } from "../AiModelSelector";
import { useI18n } from "../I18nContext";
import { useTheme } from "../ThemeContext";
import { useToast } from "../ToastContext";
import { ActivePill, AnimatePresence, motion, useReducedMotion } from "../Motion";
import { MarkdownView, cn, getErrorMessage } from "../SharedUi";
import type { SaveNotePayload } from "./NotesTab";

export interface OmicWorkAiTriggerParams {
  taskKind: OmicWorkAiTaskKind;
  userPrompt?: string;
  focusDecisionId?: string;
  focusMilestoneId?: string;
}

export interface OmicWorkAiTrigger extends OmicWorkAiTriggerParams {
  nonce: number;
}

export interface OmicWorkAiDrawerProps {
  open: boolean;
  session: OmicWorkSessionDetail;
  pendingTrigger: OmicWorkAiTrigger | null;
  onTriggerHandled: (nonce: number) => void;
  onClose: () => void;
  onSaveNote: (payload: SaveNotePayload) => Promise<boolean>;
  onMilestoneApplied: (updatedSession: OmicWorkSessionDetail, milestoneId: string) => void;
  onJumpToResults: (milestoneId?: string) => void;
}

interface AiRunEntry {
  id: string;
  taskKind: OmicWorkAiTaskKind;
  prompt: string;
  focusDecisionId?: string;
  focusMilestoneId?: string;
  text: string;
  streaming: boolean;
  statusText: string | null;
  isTool: boolean;
  error: string | null;
  cancelled: boolean;
  provider?: string;
  model?: string;
  usage?: CodexUsage | null;
  durationMs?: number;
  milestoneDraft?: OmicWorkMilestoneDraft | null;
  appliedMilestoneId?: string | null;
  createdAt: string;
}

const WIDTH_STORAGE_KEY = "orion.omicwork.aiDrawerWidth.v1";
const MIN_WIDTH = 340;
const MAX_WIDTH = 680;
const DEFAULT_WIDTH = 420;
const DRAWER_EASE: [number, number, number, number] = [0.22, 1, 0.36, 1];

const TASK_TABS: Array<{
  id: OmicWorkAiTaskKind;
  labelZh: string;
  labelEn: string;
}> = [
  { id: "summarize_step", labelZh: "阶段总结", labelEn: "Step summary" },
  { id: "organize_milestone", labelZh: "整理阶段解读", labelEn: "Milestone draft" },
  { id: "ask", labelZh: "会话问答", labelEn: "Session Q&A" },
];

const ASK_QUICK_PROMPTS_ZH = [
  "梳理当前关键风险与待确认点",
  "汇总已完成结果与上游依赖",
  "给出下一步分析建议",
] as const;

const ASK_QUICK_PROMPTS_EN = [
  "Summarize key risks & open questions",
  "Outline completed results & dependencies",
  "Suggest next analysis steps",
] as const;

function loadSavedWidth(): number {
  try {
    const raw = window.localStorage.getItem(WIDTH_STORAGE_KEY);
    const parsed = raw ? Number(raw) : NaN;
    if (Number.isFinite(parsed) && parsed >= MIN_WIDTH && parsed <= MAX_WIDTH) {
      return parsed;
    }
  } catch {
    // Ignore storage access errors
  }
  return DEFAULT_WIDTH;
}

function defaultPromptForTask(
  taskKind: OmicWorkAiTaskKind,
  isEn: boolean,
  focusDecisionId?: string,
  focusMilestoneId?: string,
): string {
  if (taskKind === "summarize_step") {
    if (isEn) {
      return focusDecisionId
        ? `Summarize the current progress focusing on decision ${focusDecisionId}, key findings, and open items.`
        : "Summarize the current analysis progress, decided choices, key results, and pending items.";
    }
    return focusDecisionId
      ? `请结合决策 ${focusDecisionId} 总结当前分析阶段进展、核心结论与待确认事项。`
      : "请总结当前分析阶段的核心进展、已确认决策、主要结果与待处理事项。";
  }
  if (taskKind === "organize_milestone") {
    if (isEn) {
      return focusMilestoneId
        ? `Organize a plain-language 4-section milestone draft updating ${focusMilestoneId}, citing existing workspace paths.`
        : "Organize the latest completed step into a plain-language 4-section milestone draft with a structured JSON block for saving.";
    }
    return focusMilestoneId
      ? `请围绕里程碑 ${focusMilestoneId} 整理为 4 段白话阶段解读草稿，引用工作区已有图表/表格路径，并附带可保存的结构化 JSON。`
      : "请将当前最新完成的分析步骤整理为 4 段白话阶段解读草稿，引用已有结果路径，并在末尾附带可一键保存的结构化 JSON。";
  }
  return "";
}

function taskLabel(kind: OmicWorkAiTaskKind, isEn: boolean): string {
  const item = TASK_TABS.find((t) => t.id === kind);
  if (!item) return kind;
  return isEn ? item.labelEn : item.labelZh;
}

export function OmicWorkAiDrawer({
  open,
  session,
  pendingTrigger,
  onTriggerHandled,
  onClose,
  onSaveNote,
  onMilestoneApplied,
  onJumpToResults,
}: OmicWorkAiDrawerProps) {
  const { tr, isEn } = useI18n();
  const { resolvedTheme } = useTheme();
  const toast = useToast();
  const reducedMotion = useReducedMotion();

  const [widthPx, setWidthPx] = useState<number>(() => loadSavedWidth());
  const [resizing, setResizing] = useState(false);

  const [activeTask, setActiveTask] = useState<OmicWorkAiTaskKind>("summarize_step");
  const [entriesByKey, setEntriesByKey] = useState<Record<string, AiRunEntry[]>>({});

  // Context focus chips (optional)
  const [focusDecisionId, setFocusDecisionId] = useState<string | undefined>(undefined);
  const [focusMilestoneId, setFocusMilestoneId] = useState<string | undefined>(undefined);

  // Composer drafts per task tab
  const [drafts, setDrafts] = useState<Record<OmicWorkAiTaskKind, string>>({
    summarize_step: "",
    organize_milestone: "",
    ask: "",
  });

  // AI provider & model (follows Orion Studio unified AI settings)
  const [aiStatus, setAiStatus] = useState<AiProviderStatus | null>(null);
  const [modelName, setModelName] = useState("");
  const lastProviderRef = useRef<string | null>(null);

  // Active streaming run tracking
  const [activeRequestId, setActiveRequestId] = useState<string | null>(null);
  const [activeRunTask, setActiveRunTask] = useState<OmicWorkAiTaskKind | null>(null);
  const activeRunRef = useRef<{ requestId: string; sessionId: string; taskKind: OmicWorkAiTaskKind } | null>(null);
  const finalizedIdsRef = useRef<Set<string>>(new Set());
  const listenerReadyRef = useRef<Promise<void> | null>(null);
  const lastHandledNonceRef = useRef<number | null>(null);
  const sessionIdRef = useRef<string>(session.id);
  const isEnRef = useRef(isEn);
  const trRef = useRef(tr);
  const toastRef = useRef(toast);

  sessionIdRef.current = session.id;
  isEnRef.current = isEn;
  trRef.current = tr;
  toastRef.current = toast;

  // Action feedback states
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [savingNoteId, setSavingNoteId] = useState<string | null>(null);
  const [savedNoteIds, setSavedNoteIds] = useState<Set<string>>(new Set());
  const [applyingDraftId, setApplyingDraftId] = useState<string | null>(null);

  const feedScrollRef = useRef<HTMLDivElement | null>(null);

  const bucketKey = `${session.id}:${activeTask}`;
  const currentEntries = useMemo(
    () => entriesByKey[bucketKey] ?? [],
    [entriesByKey, bucketKey],
  );
  const isStreaming = Boolean(activeRequestId);

  const updateEntry = useCallback(
    (
      sessionId: string,
      taskKind: OmicWorkAiTaskKind,
      requestId: string,
      updater: (prev: AiRunEntry) => AiRunEntry,
    ) => {
      const key = `${sessionId}:${taskKind}`;
      setEntriesByKey((prev) => {
        const list = prev[key];
        if (!list) return prev;
        const idx = list.findIndex((item) => item.id === requestId);
        if (idx === -1) return prev;
        const nextList = list.slice();
        nextList[idx] = updater(list[idx]);
        return { ...prev, [key]: nextList };
      });
    },
    [],
  );

  // Sync unified Orion Studio AI status & selected model
  useEffect(() => {
    if (!isTauriRuntime()) return;
    const sync = () => {
      void aiGetStatus()
        .then((st) => {
          setAiStatus(st);
          const providerChanged =
            lastProviderRef.current !== null && lastProviderRef.current !== st.activeProvider;
          lastProviderRef.current = st.activeProvider;
          if (providerChanged) {
            setModelName(st.activeModel || "");
          } else {
            setModelName((curr) => curr || st.activeModel || "");
          }
        })
        .catch(() => {
          setAiStatus(null);
        });
    };
    sync();
    window.addEventListener("orion:ai-updated", sync);
    window.addEventListener("orion:settings-updated", sync);
    return () => {
      window.removeEventListener("orion:ai-updated", sync);
      window.removeEventListener("orion:settings-updated", sync);
    };
  }, []);

  // Subscribe to OmicWork AI streaming events once per drawer lifecycle
  useEffect(() => {
    if (!isTauriRuntime()) return;
    let disposed = false;
    let unlisten: (() => void) | null = null;

    const handleStreamEvent = (ev: OmicWorkAiStreamEvent) => {
      const active = activeRunRef.current;
      if (!active || ev.requestId !== active.requestId) return;
      const { sessionId, taskKind, requestId } = active;

      if (ev.kind === "delta" && ev.text) {
        updateEntry(sessionId, taskKind, requestId, (entry) => ({
          ...entry,
          text: entry.text + ev.text,
          statusText: null,
          isTool: false,
        }));
      } else if (ev.kind === "replace" && typeof ev.text === "string") {
        updateEntry(sessionId, taskKind, requestId, (entry) => ({
          ...entry,
          text: ev.text ?? entry.text,
          statusText: null,
          isTool: false,
        }));
      } else if (ev.kind === "status" && ev.status) {
        updateEntry(sessionId, taskKind, requestId, (entry) => ({
          ...entry,
          statusText: ev.status ?? null,
          isTool: false,
        }));
      } else if (ev.kind === "tool") {
        updateEntry(sessionId, taskKind, requestId, (entry) => ({
          ...entry,
          statusText: ev.toolName
            ? trRef.current("调用工具：{tool}", "Calling tool: {tool}", { tool: ev.toolName })
            : trRef.current("正在调用工具...", "Calling tool..."),
          isTool: true,
        }));
      } else if (ev.kind === "usage" && ev.usage) {
        updateEntry(sessionId, taskKind, requestId, (entry) => ({
          ...entry,
          usage: ev.usage,
        }));
      } else if (ev.kind === "done") {
        finalizedIdsRef.current.add(requestId);
        activeRunRef.current = null;
        setActiveRequestId(null);
        setActiveRunTask(null);
        updateEntry(sessionId, taskKind, requestId, (entry) => ({
          ...entry,
          streaming: false,
          statusText: null,
          isTool: false,
          text: ev.text && ev.text.length > 0 ? ev.text : entry.text,
          milestoneDraft: ev.milestoneDraft ?? entry.milestoneDraft ?? null,
          usage: ev.usage ?? entry.usage ?? null,
          provider: ev.provider ?? entry.provider,
          model: ev.model ?? entry.model,
          durationMs: ev.durationMs ?? entry.durationMs,
        }));
      } else if (ev.kind === "error") {
        finalizedIdsRef.current.add(requestId);
        activeRunRef.current = null;
        setActiveRequestId(null);
        setActiveRunTask(null);
        updateEntry(sessionId, taskKind, requestId, (entry) => ({
          ...entry,
          streaming: false,
          statusText: null,
          isTool: false,
          cancelled: Boolean(ev.cancelled),
          error: ev.cancelled
            ? null
            : ev.error || trRef.current("AI 任务执行失败", "AI task failed"),
        }));
      }
    };

    const ready = listenOmicWorkAiStream(handleStreamEvent)
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch(() => {
        // Non-fatal in non-tauri test environments
      });

    listenerReadyRef.current = ready;

    return () => {
      disposed = true;
      unlisten?.();
      const running = activeRunRef.current;
      if (running) {
        activeRunRef.current = null;
        void omicworkCancelAiTask(running.requestId).catch(() => {});
      }
    };
  }, [updateEntry]);

  // Cancel any in-flight run if switching to a different session
  const prevSessionIdRef = useRef<string>(session.id);
  useEffect(() => {
    if (prevSessionIdRef.current !== session.id) {
      prevSessionIdRef.current = session.id;
      const running = activeRunRef.current;
      if (running && running.sessionId !== session.id) {
        finalizedIdsRef.current.add(running.requestId);
        activeRunRef.current = null;
        setActiveRequestId(null);
        setActiveRunTask(null);
        updateEntry(running.sessionId, running.taskKind, running.requestId, (curr) => ({
          ...curr,
          streaming: false,
          statusText: null,
          isTool: false,
          cancelled: true,
        }));
        void omicworkCancelAiTask(running.requestId).catch(() => {});
      }
      setFocusDecisionId(undefined);
      setFocusMilestoneId(undefined);
    }
  }, [session.id, updateEntry]);

  // Auto-scroll message feed without triggering horizontal ancestor scroll during drawer animation
  useEffect(() => {
    if (!open) return;
    const container = feedScrollRef.current;
    if (!container) return;
    container.scrollTo({
      top: container.scrollHeight,
      behavior: reducedMotion ? "auto" : "smooth",
    });
  }, [open, reducedMotion, currentEntries.length, currentEntries[currentEntries.length - 1]?.text]);

  // Ensure resize drag state resets cleanly if drawer closes mid-drag
  useEffect(() => {
    if (!open && resizing) {
      setResizing(false);
    }
  }, [open, resizing]);

  // Resizer pointer drag handling
  useEffect(() => {
    if (!resizing) return;
    const onMove = (e: PointerEvent) => {
      const next = Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, window.innerWidth - e.clientX));
      setWidthPx(next);
    };
    const onUp = () => {
      setResizing(false);
      setWidthPx((curr) => {
        try {
          window.localStorage.setItem(WIDTH_STORAGE_KEY, String(Math.round(curr)));
        } catch {
          // ignore
        }
        return curr;
      });
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
    document.body.style.userSelect = "none";
    document.body.style.cursor = "col-resize";
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      document.body.style.userSelect = "";
      document.body.style.cursor = "";
    };
  }, [resizing]);

  const runTask = useCallback(
    async (params: {
      taskKind: OmicWorkAiTaskKind;
      userPrompt?: string;
      focusDecisionId?: string;
      focusMilestoneId?: string;
    }) => {
      const targetSessionId = sessionIdRef.current;
      if (activeRunRef.current) {
        toastRef.current.warning(
          trRef.current(
            "当前有 AI 任务正在生成，请先停止或等待完成",
            "An AI task is already running. Stop it or wait for completion.",
          ),
        );
        setActiveTask(activeRunRef.current.taskKind);
        return;
      }

      const trimmedPrompt = (params.userPrompt ?? "").trim();
      if (params.taskKind === "ask" && !trimmedPrompt) {
        return;
      }

      const resolvedPrompt =
        trimmedPrompt ||
        defaultPromptForTask(
          params.taskKind,
          isEnRef.current,
          params.focusDecisionId,
          params.focusMilestoneId,
        );

      const requestId = `ow-ai-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const entry: AiRunEntry = {
        id: requestId,
        taskKind: params.taskKind,
        prompt: resolvedPrompt,
        focusDecisionId: params.focusDecisionId,
        focusMilestoneId: params.focusMilestoneId,
        text: "",
        streaming: true,
        statusText: trRef.current("正在准备上下文...", "Preparing session context..."),
        isTool: false,
        error: null,
        cancelled: false,
        provider: aiStatus?.activeProvider || undefined,
        model: modelName.trim() || aiStatus?.activeModel || undefined,
        createdAt: new Date().toISOString(),
      };

      setActiveTask(params.taskKind);
      if (params.focusDecisionId !== undefined) setFocusDecisionId(params.focusDecisionId);
      if (params.focusMilestoneId !== undefined) setFocusMilestoneId(params.focusMilestoneId);

      const key = `${targetSessionId}:${params.taskKind}`;
      setEntriesByKey((prev) => ({
        ...prev,
        [key]: [...(prev[key] ?? []), entry],
      }));

      activeRunRef.current = {
        requestId,
        sessionId: targetSessionId,
        taskKind: params.taskKind,
      };
      setActiveRequestId(requestId);
      setActiveRunTask(params.taskKind);

      try {
        if (listenerReadyRef.current) {
          await listenerReadyRef.current;
        }
        const input: OmicWorkAiTaskInput = {
          requestId,
          sessionId: targetSessionId,
          taskKind: params.taskKind,
          userPrompt: resolvedPrompt || undefined,
          providerOverride: aiStatus?.activeProvider || undefined,
          modelOverride: modelName.trim() || undefined,
          focusDecisionId: params.focusDecisionId || undefined,
          focusMilestoneId: params.focusMilestoneId || undefined,
        };
        const res = await omicworkRunAiTask(input);

        const wasFinalized = finalizedIdsRef.current.has(requestId);
        if (!wasFinalized) {
          finalizedIdsRef.current.add(requestId);
          if (activeRunRef.current?.requestId === requestId) {
            activeRunRef.current = null;
            setActiveRequestId(null);
            setActiveRunTask(null);
          }
        }

        updateEntry(targetSessionId, params.taskKind, requestId, (curr) => ({
          ...curr,
          streaming: false,
          statusText: null,
          isTool: false,
          text: res.text && res.text.length > 0 ? res.text : curr.text,
          milestoneDraft: res.milestoneDraft ?? curr.milestoneDraft ?? null,
          usage: res.usage ?? curr.usage ?? null,
          provider: res.provider || curr.provider,
          model: res.model || curr.model,
          durationMs: res.durationMs ?? curr.durationMs,
        }));
      } catch (err) {
        if (!finalizedIdsRef.current.has(requestId)) {
          finalizedIdsRef.current.add(requestId);
          if (activeRunRef.current?.requestId === requestId) {
            activeRunRef.current = null;
            setActiveRequestId(null);
            setActiveRunTask(null);
          }
          const msg = getErrorMessage(err);
          const isCancel = /cancel|已取消/i.test(msg);
          updateEntry(targetSessionId, params.taskKind, requestId, (curr) => ({
            ...curr,
            streaming: false,
            statusText: null,
            isTool: false,
            cancelled: isCancel,
            error: isCancel ? null : msg,
          }));
        }
      }
    },
    [aiStatus?.activeProvider, aiStatus?.activeModel, modelName, updateEntry],
  );

  // React to external triggers from OverviewTab / ResultsTab
  useEffect(() => {
    if (!pendingTrigger || pendingTrigger.nonce === lastHandledNonceRef.current) return;
    lastHandledNonceRef.current = pendingTrigger.nonce;
    onTriggerHandled(pendingTrigger.nonce);
    setActiveTask(pendingTrigger.taskKind);
    setFocusDecisionId(pendingTrigger.focusDecisionId);
    setFocusMilestoneId(pendingTrigger.focusMilestoneId);
    void runTask({
      taskKind: pendingTrigger.taskKind,
      userPrompt: pendingTrigger.userPrompt,
      focusDecisionId: pendingTrigger.focusDecisionId,
      focusMilestoneId: pendingTrigger.focusMilestoneId,
    });
  }, [pendingTrigger, onTriggerHandled, runTask]);

  const handleCancel = async () => {
    const reqId = activeRunRef.current?.requestId ?? activeRequestId;
    if (!reqId) return;
    try {
      await omicworkCancelAiTask(reqId);
    } catch {
      // Ignore cancel race if task just completed
    }
  };

  const handleCopy = async (entry: AiRunEntry) => {
    const ok = await copyTextToClipboard(entry.text);
    if (ok) {
      setCopiedId(entry.id);
      window.setTimeout(() => {
        setCopiedId((curr) => (curr === entry.id ? null : curr));
      }, 1800);
      toast.success(tr("已复制 Markdown 结果", "Copied Markdown output"));
    } else {
      toast.error(tr("复制失败，请检查剪贴板权限", "Copy failed"));
    }
  };

  const handleSaveAsNote = async (entry: AiRunEntry) => {
    if (savingNoteId || !entry.text.trim()) return;
    setSavingNoteId(entry.id);
    try {
      const prefix = taskLabel(entry.taskKind, isEn);
      const sessionLabel = (session.title || session.goal.title || session.id).slice(0, 28);
      const ok = await onSaveNote({
        title: `${prefix} · ${sessionLabel}`,
        content: entry.text.trim(),
        tags: ["AI", prefix],
      });
      if (ok) {
        setSavedNoteIds((prev) => new Set(prev).add(entry.id));
      }
    } finally {
      setSavingNoteId(null);
    }
  };

  const handleApplyDraft = async (entry: AiRunEntry) => {
    if (!entry.milestoneDraft || applyingDraftId) return;
    setApplyingDraftId(entry.id);
    try {
      const res = await omicworkApplyMilestoneDraft({
        sessionId: session.id,
        draft: entry.milestoneDraft,
      });
      const updatedSession = extractSessionDetail(res);
      const savedId = res.result.id;
      updateEntry(session.id, entry.taskKind, entry.id, (curr) => ({
        ...curr,
        appliedMilestoneId: savedId,
      }));
      onMilestoneApplied(updatedSession, savedId);
      toast.success(
        tr("已保存为里程碑 {id}", "Saved as milestone {id}", { id: savedId }),
      );
    } catch (err) {
      toast.error(getErrorMessage(err), tr("保存里程碑失败", "Failed to save milestone"));
    } finally {
      setApplyingDraftId(null);
    }
  };

  const handleClearCurrent = () => {
    if (isStreaming && activeRunTask === activeTask) return;
    setEntriesByKey((prev) => {
      if (!prev[bucketKey]) return prev;
      const next = { ...prev };
      delete next[bucketKey];
      return next;
    });
  };

  const handleSubmitComposer = (customPrompt?: string) => {
    const promptToUse = (customPrompt ?? drafts[activeTask]).trim();
    if (activeTask === "ask" && !promptToUse) return;
    if (!customPrompt) {
      setDrafts((prev) => ({ ...prev, [activeTask]: "" }));
    }
    void runTask({
      taskKind: activeTask,
      userPrompt: promptToUse || undefined,
      focusDecisionId,
      focusMilestoneId,
    });
  };

  const statusDotColor = aiStatus
    ? aiStatus.ready
      ? "var(--emerald)"
      : "var(--amber)"
    : "var(--text-muted)";

  const askQuickPrompts = isEn ? ASK_QUICK_PROMPTS_EN : ASK_QUICK_PROMPTS_ZH;

  const placeholderText =
    activeTask === "summarize_step"
      ? tr("补充总结侧重点（可选，留空直接生成）...", "Optional focus for the summary...")
      : activeTask === "organize_milestone"
        ? tr(
            "指定里程碑编号或补充说明（可选，留空自动整理）...",
            "Optional milestone ID or guidance for the 4-section draft...",
          )
        : tr("基于当前分析会话提问（Enter 发送，Shift+Enter 换行）...", "Ask about this session (Enter to send)...");

  const primaryActionLabel =
    activeTask === "summarize_step"
      ? tr("生成总结", "Summarize")
      : activeTask === "organize_milestone"
        ? tr("生成解读", "Draft")
        : tr("发送", "Send");

  const drawerShadow =
    resolvedTheme === "dark"
      ? "-8px 0 24px -12px rgba(0, 0, 0, 0.48)"
      : "-8px 0 24px -14px rgba(15, 23, 42, 0.10)";

  return (
    <AnimatePresence initial={false}>
      {open && (
        <motion.div
          key="omicwork-ai-drawer-shell"
          initial={
            reducedMotion
              ? { opacity: 0, width: widthPx }
              : { width: 0, overflow: "clip" }
          }
          animate={
            reducedMotion
              ? { opacity: 1, width: widthPx, pointerEvents: "auto" }
              : resizing
                ? { width: widthPx, overflow: "visible", pointerEvents: "auto" }
                : {
                    width: widthPx,
                    pointerEvents: "auto",
                    transitionEnd: { overflow: "visible" },
                  }
          }
          exit={
            reducedMotion
              ? {
                  opacity: 0,
                  width: widthPx,
                  pointerEvents: "none",
                  transition: { duration: 0.08, ease: "linear" },
                }
              : {
                  width: 0,
                  overflow: "clip",
                  pointerEvents: "none",
                  transition: { duration: 0.22, ease: DRAWER_EASE },
                }
          }
          transition={
            resizing
              ? { duration: 0 }
              : reducedMotion
                ? { duration: 0.08, ease: "linear" }
                : { duration: 0.26, ease: DRAWER_EASE }
          }
          className="relative h-full shrink-0"
        >
          <motion.aside
            aria-label={tr("OmicWork 内置 AI 面板", "OmicWork AI Assistant")}
            initial={reducedMotion ? false : { x: 24, opacity: 0 }}
            animate={{ x: 0, opacity: 1 }}
            exit={
              reducedMotion
                ? undefined
                : {
                    x: 20,
                    opacity: 0,
                    transition: { duration: 0.19, ease: DRAWER_EASE },
                  }
            }
            transition={
              resizing
                ? { duration: 0 }
                : reducedMotion
                  ? { duration: 0.01 }
                  : { duration: 0.26, ease: DRAWER_EASE }
            }
            style={{
              width: `${widthPx}px`,
              minWidth: `${widthPx}px`,
              backgroundColor: "var(--bg-surface)",
              borderColor: "var(--border-subtle)",
              boxShadow: drawerShadow,
              willChange: reducedMotion ? undefined : "transform, opacity",
            }}
            className="relative flex h-full flex-col border-l"
          >
            {/* Left-edge drag resizer */}
            <div
              role="separator"
              aria-orientation="vertical"
              aria-label={tr("调整 AI 面板宽度", "Resize AI panel")}
              onPointerDown={(e) => {
                e.preventDefault();
                setResizing(true);
              }}
              className={cn(
                "absolute top-0 bottom-0 -left-1 z-20 w-2 cursor-col-resize transition-colors",
                resizing ? "bg-[var(--accent)]/40" : "hover:bg-[var(--border-strong)]/60",
              )}
            />

      {/* Panel Header */}
      <div
        className="shrink-0 border-b px-3.5 pt-3 pb-2.5"
        style={{ borderColor: "var(--border-subtle)" }}
      >
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <span
              className="h-2 w-2 shrink-0 rounded-full"
              style={{ backgroundColor: statusDotColor }}
              title={aiStatus?.summary || tr("AI 状态", "AI Status")}
            />
            <span
              className="truncate text-[13px] font-semibold tracking-tight"
              style={{ color: "var(--text-primary)" }}
            >
              {tr("AI 助手", "AI Assistant")}
            </span>
          </div>

          <div className="flex shrink-0 items-center gap-1">
            {currentEntries.length > 0 && !(isStreaming && activeRunTask === activeTask) && (
              <button
                type="button"
                onClick={handleClearCurrent}
                className="orion-btn-ghost h-6 w-6 p-0"
                title={tr("清空当前任务记录", "Clear current task history")}
              >
                <Trash2 className="h-3.5 w-3.5" />
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              className="orion-btn-ghost h-6 w-6 p-0"
              title={tr("收起 AI 面板", "Close AI panel")}
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>

        {/* Model Selector Row */}
        <div className="mt-2 flex items-center gap-2">
          <AiModelSelector
            variant="inline"
            align="left"
            value={modelName}
            disabled={isStreaming}
            onChange={(m) => setModelName(m)}
            className="min-w-0 flex-1"
          />
        </div>

        {/* Task Underline Tabs */}
        <div
          className="mt-2.5 -mb-2.5 flex items-center gap-3.5 overflow-x-auto"
          role="tablist"
        >
          {TASK_TABS.map((t) => {
            const selected = activeTask === t.id;
            const runningHere = isStreaming && activeRunTask === t.id;
            return (
              <button
                key={t.id}
                type="button"
                role="tab"
                aria-selected={selected}
                onClick={() => setActiveTask(t.id)}
                className={cn(
                  "relative inline-flex shrink-0 cursor-pointer items-center gap-1.5 pb-2 text-[12px] whitespace-nowrap transition-colors",
                  selected ? "font-semibold" : "font-medium",
                )}
                style={{
                  color: selected ? "var(--text-primary)" : "var(--text-secondary)",
                }}
              >
                <span>{isEn ? t.labelEn : t.labelZh}</span>
                {runningHere && (
                  <Loader2
                    className="h-3 w-3 animate-spin"
                    style={{ color: "var(--accent)" }}
                  />
                )}
                {selected &&
                  (reducedMotion ? (
                    <span
                      aria-hidden="true"
                      className="pointer-events-none absolute right-0 bottom-0 left-0 h-[2px] rounded-full"
                      style={{ backgroundColor: "var(--accent)" }}
                    />
                  ) : (
                    <ActivePill
                      layoutId="omicwork-ai-drawer-tab-underline"
                      className="pointer-events-none absolute right-0 bottom-0 left-0 h-[2px] rounded-full"
                      style={{ backgroundColor: "var(--accent)" }}
                    />
                  ))}
              </button>
            );
          })}
        </div>
      </div>

      {/* Optional Focus Context Strip */}
      {(focusDecisionId || focusMilestoneId) && (
        <div
          className="flex shrink-0 flex-wrap items-center gap-1.5 border-b px-3.5 py-1.5 text-[11px]"
          style={{
            backgroundColor: "var(--bg-elevated)",
            borderColor: "var(--border-subtle)",
            color: "var(--text-secondary)",
          }}
        >
          <span>{tr("焦点上下文：", "Focus:")}</span>
          {focusDecisionId && (
            <span
              className="inline-flex items-center gap-1 rounded border px-1.5 py-0.5 font-mono text-[10.5px]"
              style={{
                borderColor: "var(--border-subtle)",
                backgroundColor: "var(--bg-surface)",
                color: "var(--text-primary)",
              }}
            >
              {focusDecisionId}
              <button
                type="button"
                onClick={() => setFocusDecisionId(undefined)}
                className="cursor-pointer opacity-60 hover:opacity-100"
                aria-label={tr("移除决策焦点", "Remove decision focus")}
              >
                <X className="h-2.5 w-2.5" />
              </button>
            </span>
          )}
          {focusMilestoneId && (
            <span
              className="inline-flex items-center gap-1 rounded border px-1.5 py-0.5 font-mono text-[10.5px]"
              style={{
                borderColor: "var(--border-subtle)",
                backgroundColor: "var(--bg-surface)",
                color: "var(--text-primary)",
              }}
            >
              {focusMilestoneId}
              <button
                type="button"
                onClick={() => setFocusMilestoneId(undefined)}
                className="cursor-pointer opacity-60 hover:opacity-100"
                aria-label={tr("移除里程碑焦点", "Remove milestone focus")}
              >
                <X className="h-2.5 w-2.5" />
              </button>
            </span>
          )}
        </div>
      )}

      {/* Output Feed */}
      <div
        ref={feedScrollRef}
        className="min-h-0 flex-1 space-y-3 overflow-y-auto px-3.5 py-3"
      >
        {currentEntries.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center px-4 text-center">
            <div
              className="mb-3 flex h-10 w-10 items-center justify-center rounded-xl border"
              style={{
                backgroundColor: "var(--bg-elevated)",
                borderColor: "var(--border-subtle)",
                color: "var(--text-muted)",
              }}
            >
              {activeTask === "ask" ? (
                <MessageSquare className="h-4 w-4" />
              ) : (
                <Sparkles className="h-4 w-4" />
              )}
            </div>
            <div
              className="text-[12.5px] font-medium"
              style={{ color: "var(--text-primary)" }}
            >
              {activeTask === "summarize_step"
                ? tr("生成当前阶段总结", "Summarize current step")
                : activeTask === "organize_milestone"
                  ? tr("整理 4 段阶段解读草稿", "Draft a 4-section milestone")
                  : tr("围绕当前会话提问", "Ask about this session")}
            </div>
            <p
              className="mt-1 max-w-[260px] text-[11.5px] leading-relaxed"
              style={{ color: "var(--text-muted)" }}
            >
              {activeTask === "summarize_step"
                ? tr(
                    "读取会话目标、决策状态、资产摘要与里程碑，直接输出精炼白话总结。",
                    "Reads goal, decisions, asset summary, and milestones to produce a concise summary.",
                  )
                : activeTask === "organize_milestone"
                  ? tr(
                      "按 4 段结构整理阶段成果，自动解析末尾 JSON 并支持一键保存为里程碑。",
                      "Structures findings into 4 plain-language sections with one-click milestone saving.",
                    )
                  : tr(
                      "直接调用 Orion Studio 已配置的 AI 模型解答分析进展、依赖关系与后续计划。",
                      "Uses your configured Orion Studio AI model to answer questions on this session.",
                    )}
            </p>
            {activeTask !== "ask" && (
              <button
                type="button"
                disabled={isStreaming}
                onClick={() => handleSubmitComposer()}
                className="orion-btn-primary mt-4 h-8 px-3.5 text-[12px]"
              >
                <Play className="h-3.5 w-3.5" />
                <span>
                  {activeTask === "summarize_step"
                    ? tr("立即生成阶段总结", "Run step summary")
                    : tr("立即整理阶段解读", "Draft milestone")}
                </span>
              </button>
            )}
          </div>
        ) : (
          currentEntries.map((entry) => {
            const copied = copiedId === entry.id;
            const noteSaved = savedNoteIds.has(entry.id);
            const noteSaving = savingNoteId === entry.id;
            const applyingDraft = applyingDraftId === entry.id;
            const totalTokens = entry.usage
              ? entry.usage.inputTokens + entry.usage.outputTokens
              : null;

            return (
              <div key={entry.id} className="space-y-2">
                {/* User prompt chip (restrained neutral) */}
                <div className="flex justify-end">
                  <div
                    className="max-w-[92%] rounded-xl rounded-tr-sm border px-3 py-2 text-[12px] leading-relaxed whitespace-pre-wrap"
                    style={{
                      backgroundColor: "var(--bg-elevated)",
                      borderColor: "var(--border-subtle)",
                      color: "var(--text-primary)",
                    }}
                  >
                    {entry.prompt}
                  </div>
                </div>

                {/* Assistant card */}
                <div
                  className="rounded-xl rounded-tl-sm border p-3.5"
                  style={{
                    backgroundColor: "var(--bg-canvas)",
                    borderColor: entry.streaming ? "var(--accent-border)" : "var(--border-subtle)",
                  }}
                >
                  {entry.streaming && entry.statusText && (
                    <div
                      className="mb-2 inline-flex max-w-full items-center gap-1.5 rounded-md border px-2 py-0.5 text-[11px]"
                      style={{
                        backgroundColor: "var(--bg-elevated)",
                        borderColor: "var(--border-subtle)",
                        color: "var(--text-secondary)",
                      }}
                    >
                      {entry.isTool ? (
                        <Wrench className="h-3 w-3 shrink-0" />
                      ) : (
                        <Loader2
                          className="h-3 w-3 shrink-0 animate-spin"
                          style={{ color: "var(--accent)" }}
                        />
                      )}
                      <span className="truncate">{entry.statusText}</span>
                    </div>
                  )}

                  {entry.text ? (
                    <MarkdownView content={entry.text} className="text-[12.5px]" />
                  ) : entry.streaming ? (
                    <div
                      className="flex items-center gap-2 text-[12px]"
                      style={{ color: "var(--text-muted)" }}
                    >
                      <Loader2
                        className="h-3.5 w-3.5 animate-spin"
                        style={{ color: "var(--accent)" }}
                      />
                      <span>{tr("正在生成...", "Generating...")}</span>
                    </div>
                  ) : null}

                  {entry.cancelled && (
                    <div
                      className="mt-2 text-[11.5px]"
                      style={{ color: "var(--text-muted)" }}
                    >
                      {tr("已取消本次生成", "Generation cancelled")}
                    </div>
                  )}

                  {entry.error && (
                    <div
                      className="mt-2 flex items-start gap-2 rounded-lg border px-2.5 py-2 text-[11.5px]"
                      style={{
                        backgroundColor: "var(--danger-soft)",
                        borderColor: "var(--danger-border)",
                        color: "var(--danger)",
                      }}
                    >
                      <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                      <span className="break-words">{entry.error}</span>
                    </div>
                  )}

                  {/* Parsed Milestone Draft Preview */}
                  {!entry.streaming && entry.milestoneDraft && (
                    <div
                      className="mt-3 rounded-lg border p-2.5"
                      style={{
                        backgroundColor: "var(--bg-elevated)",
                        borderColor: "var(--border-subtle)",
                      }}
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5 text-[11px] font-semibold" style={{ color: "var(--text-primary)" }}>
                            <FileCheck2 className="h-3.5 w-3.5 shrink-0" style={{ color: "var(--accent)" }} />
                            <span className="font-mono">
                              {entry.milestoneDraft.milestoneId || tr("新里程碑", "New milestone")}
                            </span>
                            <span className="truncate font-sans">{entry.milestoneDraft.title}</span>
                          </div>
                          {entry.milestoneDraft.summary && (
                            <p
                              className="mt-1 line-clamp-2 text-[11px] leading-snug"
                              style={{ color: "var(--text-secondary)" }}
                            >
                              {entry.milestoneDraft.summary}
                            </p>
                          )}
                          <div
                            className="mt-1 flex flex-wrap items-center gap-2 font-mono text-[10.5px]"
                            style={{ color: "var(--text-muted)" }}
                          >
                            {entry.milestoneDraft.dependsOn.length > 0 && (
                              <span>
                                {tr("依赖", "deps")}: {entry.milestoneDraft.dependsOn.join(", ")}
                              </span>
                            )}
                            {entry.milestoneDraft.evidencePaths.length > 0 && (
                              <span>
                                {tr("证据路径", "evidence")}: {entry.milestoneDraft.evidencePaths.length}
                              </span>
                            )}
                          </div>
                        </div>

                        {entry.appliedMilestoneId ? (
                          <button
                            type="button"
                            onClick={() => onJumpToResults(entry.appliedMilestoneId!)}
                            className="orion-btn-secondary h-7 shrink-0 px-2.5 text-[11px]"
                          >
                            <Check className="h-3 w-3" />
                            <span>
                              {tr("已存 {id}", "Saved {id}", { id: entry.appliedMilestoneId })}
                            </span>
                          </button>
                        ) : (
                          <button
                            type="button"
                            disabled={applyingDraft}
                            onClick={() => void handleApplyDraft(entry)}
                            className="orion-btn-primary h-7 shrink-0 px-2.5 text-[11px]"
                          >
                            {applyingDraft ? (
                              <Loader2 className="h-3 w-3 animate-spin" />
                            ) : (
                              <FileCheck2 className="h-3 w-3" />
                            )}
                            <span>{tr("保存为里程碑", "Save milestone")}</span>
                          </button>
                        )}
                      </div>
                    </div>
                  )}

                  {/* Footer Actions & Meta */}
                  {!entry.streaming && (entry.text || entry.model || totalTokens !== null) && (
                    <div
                      className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t pt-2"
                      style={{ borderColor: "var(--border-subtle)" }}
                    >
                      <div className="flex flex-wrap items-center gap-1">
                        {entry.text && (
                          <>
                            <button
                              type="button"
                              onClick={() => void handleCopy(entry)}
                              className="orion-btn-ghost h-6 px-2 text-[11px]"
                            >
                              {copied ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
                              <span>{copied ? tr("已复制", "Copied") : tr("复制 Markdown", "Copy")}</span>
                            </button>
                            <button
                              type="button"
                              disabled={noteSaving || noteSaved}
                              onClick={() => void handleSaveAsNote(entry)}
                              className="orion-btn-ghost h-6 px-2 text-[11px]"
                            >
                              {noteSaving ? (
                                <Loader2 className="h-3 w-3 animate-spin" />
                              ) : noteSaved ? (
                                <Check className="h-3 w-3" />
                              ) : (
                                <BookmarkPlus className="h-3 w-3" />
                              )}
                              <span>
                                {noteSaved ? tr("已存入笔记", "Saved") : tr("存入笔记", "Save note")}
                              </span>
                            </button>
                          </>
                        )}
                      </div>

                      <div
                        className="flex items-center gap-2 font-mono text-[10px] tabular-nums"
                        style={{ color: "var(--text-muted)" }}
                      >
                        {entry.model && <span className="max-w-[140px] truncate">{entry.model}</span>}
                        {totalTokens !== null && <span>{totalTokens} tok</span>}
                        {entry.durationMs !== undefined && entry.durationMs > 0 && (
                          <span>{(entry.durationMs / 1000).toFixed(1)}s</span>
                        )}
                      </div>
                    </div>
                  )}
                </div>
              </div>
            );
          })
        )}
      </div>

      {/* Bottom Composer */}
      <div
        className="shrink-0 space-y-2 border-t p-3"
        style={{
          backgroundColor: "var(--bg-surface)",
          borderColor: "var(--border-subtle)",
        }}
      >
        {activeTask === "ask" && (
          <div className="flex flex-wrap gap-1.5">
            {askQuickPrompts.map((chip) => (
              <button
                key={chip}
                type="button"
                disabled={isStreaming}
                onClick={() => handleSubmitComposer(chip)}
                className="cursor-pointer rounded-md border px-2 py-1 text-[11px] transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-45"
                style={{
                  backgroundColor: "var(--bg-elevated)",
                  borderColor: "var(--border-subtle)",
                  color: "var(--text-secondary)",
                }}
              >
                {chip}
              </button>
            ))}
          </div>
        )}

        <div
          className="flex items-end gap-2 rounded-lg border p-2 focus-within:border-[var(--accent)]"
          style={{
            backgroundColor: "var(--bg-input)",
            borderColor: "var(--border-subtle)",
          }}
        >
          <textarea
            rows={2}
            value={drafts[activeTask]}
            onChange={(e) => {
              const val = e.target.value;
              setDrafts((prev) => ({ ...prev, [activeTask]: val }));
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                if (activeTask !== "ask" || drafts.ask.trim()) {
                  handleSubmitComposer();
                }
              }
            }}
            placeholder={placeholderText}
            className="max-h-28 min-h-[42px] flex-1 resize-none bg-transparent text-[12px] leading-relaxed outline-none placeholder:text-[var(--text-muted)]"
            style={{ color: "var(--text-primary)" }}
          />

          {isStreaming ? (
            <button
              type="button"
              onClick={() => void handleCancel()}
              className="orion-btn-danger h-8 shrink-0 px-2.5 text-[11.5px]"
              title={tr("停止当前 AI 生成", "Stop AI generation")}
            >
              <Square className="h-3 w-3 fill-current" />
              <span>{tr("停止", "Stop")}</span>
            </button>
          ) : (
            <button
              type="button"
              disabled={activeTask === "ask" && !drafts.ask.trim()}
              onClick={() => handleSubmitComposer()}
              className="orion-btn-primary h-8 shrink-0 px-2.5 text-[11.5px]"
            >
              {activeTask === "ask" ? (
                <Send className="h-3.5 w-3.5" />
              ) : (
                <Play className="h-3 w-3" />
              )}
              <span>{primaryActionLabel}</span>
            </button>
          )}
        </div>
      </div>
          </motion.aside>
        </motion.div>
      )}
    </AnimatePresence>
  );
}

export default OmicWorkAiDrawer;
