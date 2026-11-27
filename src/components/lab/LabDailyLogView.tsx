import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AtSign,
  BookOpen,
  Calendar,
  Check,
  CheckSquare,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Copy,
  Cpu,
  Edit3,
  ExternalLink,
  FlaskConical,
  Loader2,
  Play,
  Plus,
  Search,
  Send,
  Sparkles,
  Square,
  Trash2,
} from "lucide-react";
import type {
  LabDailyNote,
  LabLog,
  LabLogStatus,
  LabLogStepCheck,
  LabMentionRef,
  LabSop,
  ResearchTopic,
  TimelineEvent,
} from "../../types/orion";
import {
  codexCancel,
  codexQuickPrompt,
  isTauriRuntime,
  labDailyNoteDelete,
  labDailyNoteList,
  labDailyNoteUpsert,
  labLogDelete,
  labLogList,
  labLogUpsert,
  listenCodexDone,
  listenCodexError,
  listenCodexEvent,
  topicList,
} from "../../lib/tauri";
import { AiModelSelector } from "../AiModelSelector";
import { renderMarkdownHtml } from "../scholars/useOrionTheme";
import {
  ActivePill,
  AnimatedNumber,
  AnimatedProgressBar,
  CheckBounce,
  MotionCollapse,
  PulseDot,
  RevealBox,
  StaggerItem,
} from "../Motion";
import { LabMentionTextarea, RichMentionText } from "./LabMentionTextarea";

interface LabDailyLogViewProps {
  sops: LabSop[];
  timelineEvents: TimelineEvent[];
  initialDate?: string | null;
  highlightLogId?: string | null;
  onOpenSop: (sopId: string) => void;
  onJumpTimeline: () => void;
  onLogsMutated?: () => void;
  showToast: (msg: string) => void;
}

const MOOD_TAGS = [
  { id: "正常推进", cls: "border-sky-500/35 bg-sky-500/10 text-sky-400" },
  { id: "发现现象", cls: "border-emerald-500/35 bg-emerald-500/10 text-emerald-400" },
  { id: "遇到异常", cls: "border-red-500/35 bg-red-500/10 text-red-400" },
  { id: "待复核", cls: "border-amber-500/35 bg-amber-500/10 text-amber-400" },
] as const;

const STATUS_META: Record<LabLogStatus, { label: string; cls: string }> = {
  planned: {
    label: "计划中",
    cls: "border-slate-500/35 bg-slate-500/10 text-[var(--text-secondary)]",
  },
  running: {
    label: "进行中",
    cls: "border-blue-500/35 bg-blue-500/10 text-[var(--accent)]",
  },
  completed: {
    label: "已完成",
    cls: "border-emerald-500/35 bg-emerald-500/10 text-[var(--emerald,#10b981)]",
  },
  failed: {
    label: "异常",
    cls: "border-red-500/35 bg-red-500/10 text-[var(--danger,#ef4444)]",
  },
  archived: {
    label: "已归档",
    cls: "border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-muted)]",
  },
};

function todayIso(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function shiftIsoDate(iso: string, deltaDays: number): string {
  const parts = iso.split("-").map((n) => Number(n));
  if (parts.length !== 3 || parts.some((n) => Number.isNaN(n))) return todayIso();
  const dt = new Date(parts[0], parts[1] - 1, parts[2]);
  dt.setDate(dt.getDate() + deltaDays);
  const y = dt.getFullYear();
  const m = String(dt.getMonth() + 1).padStart(2, "0");
  const d = String(dt.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function formatShortDay(iso: string): string {
  const today = todayIso();
  if (iso === today) return "今天";
  if (iso === shiftIsoDate(today, -1)) return "昨天";
  const parts = iso.split("-");
  return parts.length === 3 ? `${parts[1]}/${parts[2]}` : iso;
}

function formatTimeHm(iso: string): string {
  if (!iso) return "";
  const match = iso.match(/(\d{2}:\d{2})/);
  return match ? match[1] : iso.slice(11, 16);
}

export function LabDailyLogView({
  sops,
  timelineEvents,
  initialDate,
  highlightLogId,
  onOpenSop,
  onJumpTimeline,
  onLogsMutated,
  showToast,
}: LabDailyLogViewProps) {
  const [selectedDate, setSelectedDate] = useState<string>(initialDate || todayIso());
  const [todayLogs, setTodayLogs] = useState<LabLog[]>([]);
  const [recentLogs, setRecentLogs] = useState<LabLog[]>([]);
  const [dailyNotes, setDailyNotes] = useState<LabDailyNote[]>([]);
  const [recentNotes, setRecentNotes] = useState<LabDailyNote[]>([]);
  const [topics, setTopics] = useState<ResearchTopic[]>([]);
  const [loading, setLoading] = useState(true);

  const [editingNoteId, setEditingNoteId] = useState<string | null>(null);
  const [noteContent, setNoteContent] = useState("");
  const [noteMentions, setNoteMentions] = useState<LabMentionRef[]>([]);
  const [noteResearchLine, setNoteResearchLine] = useState("");
  const [noteMoodTag, setNoteMoodTag] = useState("");
  const [savingNote, setSavingNote] = useState(false);
  const composerRef = useRef<HTMLTextAreaElement | null>(null);

  const [expandedLogIds, setExpandedLogIds] = useState<Record<string, boolean>>({});
  const [flashingLogId, setFlashingLogId] = useState<string | null>(null);
  const [logDrafts, setLogDrafts] = useState<
    Record<
      string,
      {
        observations: string;
        conclusions: string;
        nextActions: string;
        stepChecks: LabLogStepCheck[];
        dirty: boolean;
      }
    >
  >({});
  const [savingLogId, setSavingLogId] = useState<string | null>(null);

  const [quickTab, setQuickTab] = useState<"sop" | "blank">("sop");
  const [sopFilter, setSopFilter] = useState("");
  const [creatingLogForSop, setCreatingLogForSop] = useState<string | null>(null);
  const [blankTitle, setBlankTitle] = useState("");
  const [blankLine, setBlankLine] = useState("");
  const [blankTimelineId, setBlankTimelineId] = useState("");
  const [creatingBlank, setCreatingBlank] = useState(false);

  const [aiModel, setAiModel] = useState("");
  const [aiRunning, setAiRunning] = useState(false);
  const [aiRunId, setAiRunId] = useState<string | null>(null);
  const [aiOutput, setAiOutput] = useState("");
  const [aiError, setAiError] = useState<string | null>(null);
  const [aiCopied, setAiCopied] = useState(false);
  const aiRunIdRef = useRef<string | null>(null);
  const aiSessionKeyRef = useRef<string | null>(null);

  const sopMap = useMemo(() => {
    const map = new Map<string, LabSop>();
    for (const s of sops) map.set(s.id, s);
    return map;
  }, [sops]);

  const timelineMap = useMemo(() => {
    const map = new Map<string, TimelineEvent>();
    for (const ev of timelineEvents) map.set(ev.id, ev);
    return map;
  }, [timelineEvents]);

  const loadTopics = useCallback(async () => {
    if (!isTauriRuntime()) return;
    try {
      const list = await topicList();
      setTopics(list);
    } catch {
      // ignore
    }
  }, []);

  const loadDateData = useCallback(async (targetDate: string) => {
    setLoading(true);
    try {
      const [logsForDay, allRecentLogs, notesForDay, allRecentNotes] = await Promise.all([
        labLogList({ date: targetDate }),
        labLogList().catch(() => [] as LabLog[]),
        labDailyNoteList({ date: targetDate }),
        labDailyNoteList({ limit: 40 }).catch(() => [] as LabDailyNote[]),
      ]);
      setTodayLogs(logsForDay);
      setRecentLogs(allRecentLogs.slice(0, 30));
      setDailyNotes(notesForDay);
      setRecentNotes(allRecentNotes);
      setLogDrafts((prev) => {
        const next = { ...prev };
        for (const l of logsForDay) {
          if (!next[l.id]?.dirty) {
            next[l.id] = {
              observations: l.observations,
              conclusions: l.conclusions,
              nextActions: l.nextActions,
              stepChecks: l.stepChecks,
              dirty: false,
            };
          }
        }
        return next;
      });
    } catch (err) {
      showToast(`加载当日记录失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setLoading(false);
    }
  }, [showToast]);

  useEffect(() => {
    void loadTopics();
    const onTopicsUpdated = () => void loadTopics();
    window.addEventListener("orion:research-lines-updated", onTopicsUpdated);
    return () => window.removeEventListener("orion:research-lines-updated", onTopicsUpdated);
  }, [loadTopics]);

  useEffect(() => {
    void loadDateData(selectedDate);
  }, [selectedDate, loadDateData]);

  useEffect(() => {
    if (initialDate && initialDate !== selectedDate) {
      setSelectedDate(initialDate);
    }
  }, [initialDate, selectedDate]);

  const focusLogCard = useCallback((logId: string) => {
    setExpandedLogIds((prev) => ({ ...prev, [logId]: true }));
    setFlashingLogId(logId);
    window.setTimeout(() => {
      const el = document.querySelector(`[data-lab-log-id="${logId}"]`);
      if (el) {
        el.scrollIntoView({ behavior: "smooth", block: "center" });
      }
    }, 60);
    window.setTimeout(() => {
      setFlashingLogId((curr) => (curr === logId ? null : curr));
    }, 1500);
  }, []);

  useEffect(() => {
    if (highlightLogId && todayLogs.some((l) => l.id === highlightLogId)) {
      focusLogCard(highlightLogId);
    }
  }, [highlightLogId, todayLogs, focusLogCard]);

  useEffect(() => {
    let disposed = false;
    let unEv: (() => void) | null = null;
    let unDone: (() => void) | null = null;
    let unErr: (() => void) | null = null;

    const matches = (runId: string, sessionKey: string) => {
      if (!aiRunIdRef.current && !aiSessionKeyRef.current) return false;
      if (aiSessionKeyRef.current && sessionKey === aiSessionKeyRef.current) return true;
      if (aiRunIdRef.current && runId === aiRunIdRef.current) return true;
      return false;
    };

    void (async () => {
      const u1 = await listenCodexEvent((ev) => {
        if (!matches(ev.runId, ev.sessionKey)) return;
        if (ev.kind === "message_delta" && ev.text) {
          setAiOutput((prev) => prev + ev.text);
        } else if (ev.kind === "message" && ev.text) {
          setAiOutput(ev.text);
        }
      });
      if (disposed) {
        u1();
        return;
      }
      unEv = u1;

      const u2 = await listenCodexDone((payload) => {
        if (!matches(payload.runId, payload.sessionKey)) return;
        if (payload.finalText) setAiOutput(payload.finalText);
        setAiRunning(false);
        aiRunIdRef.current = null;
        aiSessionKeyRef.current = null;
      });
      if (disposed) {
        u2();
        return;
      }
      unDone = u2;

      const u3 = await listenCodexError((payload) => {
        if (!matches(payload.runId, payload.sessionKey)) return;
        setAiRunning(false);
        setAiError(payload.cancelled ? "已停止" : payload.message || payload.code);
        aiRunIdRef.current = null;
        aiSessionKeyRef.current = null;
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

  const activeDates = useMemo(() => {
    const dates = new Set<string>();
    dates.add(todayIso());
    for (const l of recentLogs) if (l.date) dates.add(l.date);
    for (const n of recentNotes) if (n.date) dates.add(n.date);
    return Array.from(dates)
      .sort((a, b) => b.localeCompare(a))
      .slice(0, 6);
  }, [recentLogs, recentNotes]);

  const researchLineNames = useMemo(() => {
    const set = new Set<string>();
    for (const t of topics) if (t.name.trim()) set.add(t.name.trim());
    for (const l of todayLogs) if (l.researchLine.trim()) set.add(l.researchLine.trim());
    for (const n of dailyNotes) if (n.researchLine.trim()) set.add(n.researchLine.trim());
    return Array.from(set);
  }, [topics, todayLogs, dailyNotes]);

  const dayStats = useMemo(() => {
    let completed = 0;
    let totalSteps = 0;
    let doneSteps = 0;
    for (const l of todayLogs) {
      if (l.status === "completed") completed += 1;
      totalSteps += l.stepChecks.length;
      doneSteps += l.stepChecks.filter((s) => s.checked).length;
    }
    const stepPct = totalSteps > 0 ? Math.round((doneSteps / totalSteps) * 100) : 0;
    return {
      logCount: todayLogs.length,
      completed,
      totalSteps,
      doneSteps,
      stepPct,
      noteCount: dailyNotes.length,
    };
  }, [todayLogs, dailyNotes]);

  const filteredQuickSops = useMemo(() => {
    const q = sopFilter.trim().toLowerCase();
    if (!q) return sops.slice(0, 12);
    return sops
      .filter((s) =>
        `${s.title} ${s.groupName} ${s.tags.join(" ")}`.toLowerCase().includes(q),
      )
      .slice(0, 16);
  }, [sops, sopFilter]);

  async function handleSaveNote() {
    if (!noteContent.trim() || savingNote) return;
    setSavingNote(true);
    try {
      await labDailyNoteUpsert({
        id: editingNoteId,
        date: selectedDate,
        content: noteContent.trim(),
        mentions: noteMentions,
        researchLine: noteResearchLine.trim(),
        moodTag: noteMoodTag,
      });
      setEditingNoteId(null);
      setNoteContent("");
      setNoteMentions([]);
      setNoteMoodTag("");
      await loadDateData(selectedDate);
      onLogsMutated?.();
      showToast(editingNoteId ? "已更新随手记" : "已记录今日随手记");
    } catch (err) {
      showToast(`保存失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setSavingNote(false);
    }
  }

  function handleStartEditNote(note: LabDailyNote) {
    setEditingNoteId(note.id);
    setNoteContent(note.content);
    setNoteMentions(note.mentions);
    setNoteResearchLine(note.researchLine);
    setNoteMoodTag(note.moodTag);
    composerRef.current?.focus();
    composerRef.current?.scrollIntoView({ behavior: "smooth", block: "center" });
  }

  async function handleDeleteNote(id: string) {
    try {
      await labDailyNoteDelete(id);
      if (editingNoteId === id) {
        setEditingNoteId(null);
        setNoteContent("");
        setNoteMentions([]);
      }
      await loadDateData(selectedDate);
      showToast("已删除随手记");
    } catch (err) {
      showToast(`删除失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  function handleMentionLogInComposer(log: LabLog) {
    const token = `@《${log.title}》 `;
    setNoteContent((prev) => {
      if (!prev) return token;
      const sep = prev.endsWith(" ") || prev.endsWith("\n") ? "" : " ";
      return `${prev}${sep}${token}`;
    });
    setNoteMentions((prev) =>
      prev.some((m) => m.kind === "log" && m.id === log.id)
        ? prev
        : [...prev, { kind: "log", id: log.id, title: log.title }],
    );
    if (!noteResearchLine && log.researchLine) {
      setNoteResearchLine(log.researchLine);
    }
    requestAnimationFrame(() => {
      const el = composerRef.current;
      if (!el) return;
      el.scrollIntoView({ behavior: "smooth", block: "center" });
      el.focus();
      const len = el.value.length;
      el.setSelectionRange(len, len);
    });
  }

  function handleInsertAtTrigger() {
    const el = composerRef.current;
    if (!el) return;
    const pos = el.selectionStart ?? noteContent.length;
    const prefix = pos > 0 && /[A-Za-z0-9._-]/.test(noteContent[pos - 1]) ? " @" : "@";
    const next = noteContent.slice(0, pos) + prefix + noteContent.slice(pos);
    const nextPos = pos + prefix.length;
    setNoteContent(next);
    requestAnimationFrame(() => {
      el.focus();
      el.setSelectionRange(nextPos, nextPos);
      el.click();
    });
  }

  function handleClickMention(ref: LabMentionRef) {
    if (ref.kind === "sop") {
      onOpenSop(ref.id);
      return;
    }
    const inToday = todayLogs.find((l) => l.id === ref.id);
    if (inToday) {
      focusLogCard(inToday.id);
      return;
    }
    const inRecent = recentLogs.find((l) => l.id === ref.id);
    if (inRecent && inRecent.date) {
      setSelectedDate(inRecent.date);
      window.setTimeout(() => focusLogCard(inRecent.id), 220);
      return;
    }
    showToast(`未找到实验「${ref.title}」`);
  }

  async function handleStartFromSop(sop: LabSop) {
    if (creatingLogForSop) return;
    setCreatingLogForSop(sop.id);
    try {
      const created = await labLogUpsert({
        sopId: sop.id,
        title: sop.title,
        date: selectedDate,
        researchLine: noteResearchLine || "",
        status: "running",
        stepChecks: sop.steps.map((s) => ({
          step: s.step,
          checked: false,
          actualParams: s.params || "",
          note: "",
        })),
      });
      await loadDateData(selectedDate);
      onLogsMutated?.();
      focusLogCard(created.id);
      showToast(`已新建今日实验「${created.title}」`);
    } catch (err) {
      showToast(`创建失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setCreatingLogForSop(null);
    }
  }

  async function handleCreateBlankLog(e: React.FormEvent) {
    e.preventDefault();
    if (!blankTitle.trim() || creatingBlank) return;
    setCreatingBlank(true);
    try {
      const created = await labLogUpsert({
        sopId: null,
        title: blankTitle.trim(),
        date: selectedDate,
        researchLine: blankLine.trim(),
        status: "running",
        stepChecks: [],
        linkedTimelineId: blankTimelineId || null,
      });
      setBlankTitle("");
      setBlankTimelineId("");
      await loadDateData(selectedDate);
      onLogsMutated?.();
      focusLogCard(created.id);
      showToast(`已新建实验「${created.title}」`);
    } catch (err) {
      showToast(`创建失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setCreatingBlank(false);
    }
  }

  async function handleQuickStatusChange(log: LabLog, nextStatus: LabLogStatus) {
    const draft = logDrafts[log.id];
    try {
      await labLogUpsert({
        id: log.id,
        sopId: log.sopId,
        title: log.title,
        date: log.date,
        researchLine: log.researchLine,
        status: nextStatus,
        stepChecks: draft?.stepChecks ?? log.stepChecks,
        observations: draft?.observations ?? log.observations,
        conclusions: draft?.conclusions ?? log.conclusions,
        nextActions: draft?.nextActions ?? log.nextActions,
        linkedTimelineId: log.linkedTimelineId,
      });
      await loadDateData(selectedDate);
      onLogsMutated?.();
    } catch (err) {
      showToast(`状态更新失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async function handleToggleStepCheck(log: LabLog, stepNum: number) {
    const draft = logDrafts[log.id];
    const currentSteps = draft?.stepChecks ?? log.stepChecks;
    const nextSteps = currentSteps.map((s) =>
      s.step === stepNum ? { ...s, checked: !s.checked } : s,
    );
    setLogDrafts((prev) => ({
      ...prev,
      [log.id]: {
        observations: draft?.observations ?? log.observations,
        conclusions: draft?.conclusions ?? log.conclusions,
        nextActions: draft?.nextActions ?? log.nextActions,
        stepChecks: nextSteps,
        dirty: false,
      },
    }));
    const allDone = nextSteps.length > 0 && nextSteps.every((s) => s.checked);
    const nextStatus: LabLogStatus =
      allDone && log.status === "running" ? "completed" : log.status;
    try {
      await labLogUpsert({
        id: log.id,
        sopId: log.sopId,
        title: log.title,
        date: log.date,
        researchLine: log.researchLine,
        status: nextStatus,
        stepChecks: nextSteps,
        observations: draft?.observations ?? log.observations,
        conclusions: draft?.conclusions ?? log.conclusions,
        nextActions: draft?.nextActions ?? log.nextActions,
        linkedTimelineId: log.linkedTimelineId,
      });
      await loadDateData(selectedDate);
      onLogsMutated?.();
    } catch (err) {
      showToast(`步骤保存失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async function handleSaveLogDraft(log: LabLog) {
    const draft = logDrafts[log.id];
    if (!draft) return;
    setSavingLogId(log.id);
    try {
      await labLogUpsert({
        id: log.id,
        sopId: log.sopId,
        title: log.title,
        date: log.date,
        researchLine: log.researchLine,
        status: log.status,
        stepChecks: draft.stepChecks,
        observations: draft.observations.trim(),
        conclusions: draft.conclusions.trim(),
        nextActions: draft.nextActions.trim(),
        linkedTimelineId: log.linkedTimelineId,
      });
      setLogDrafts((prev) => ({
        ...prev,
        [log.id]: { ...draft, dirty: false },
      }));
      await loadDateData(selectedDate);
      onLogsMutated?.();
      showToast("实验记录已保存");
    } catch (err) {
      showToast(`保存失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setSavingLogId(null);
    }
  }

  async function handleDeleteLog(id: string) {
    try {
      await labLogDelete(id);
      await loadDateData(selectedDate);
      onLogsMutated?.();
      showToast("已删除实验记录");
    } catch (err) {
      showToast(`删除失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async function handleGenerateAiSummary() {
    if (aiRunning) return;
    if (todayLogs.length === 0 && dailyNotes.length === 0) {
      showToast("当日暂无实验或随手记可供整理");
      return;
    }
    setAiOutput("");
    setAiError(null);
    setAiRunning(true);

    const logsSummary = todayLogs
      .map((l) => {
        const done = l.stepChecks.filter((s) => s.checked).length;
        const total = l.stepChecks.length;
        return [
          `- ${l.title} [${STATUS_META[l.status]?.label ?? l.status}]${l.researchLine ? ` · ${l.researchLine}` : ""}${total > 0 ? ` · 步骤 ${done}/${total}` : ""}`,
          l.observations ? `  现象：${l.observations}` : "",
          l.conclusions ? `  结论：${l.conclusions}` : "",
          l.nextActions ? `  后续：${l.nextActions}` : "",
        ]
          .filter(Boolean)
          .join("\n");
      })
      .join("\n");

    const notesSummary = dailyNotes
      .map(
        (n) =>
          `- [${formatTimeHm(n.createdAt)}]${n.moodTag ? ` [${n.moodTag}]` : ""}${n.researchLine ? ` (${n.researchLine})` : ""} ${n.content}`,
      )
      .join("\n");

    const prompt = `请根据 ${selectedDate} 的实验记录与随手记，输出精炼的中文实验日报（Markdown 格式，避免空话）：
1) 核心进展
2) 异常与排查点（无则省略）
3) 明日优先动作（3 条以内）

【当日实验】
${logsSummary || "无"}

【随手记】
${notesSummary || "无"}`;

    const sessionKey = `lab-daily:${selectedDate}:${Date.now()}`;
    aiSessionKeyRef.current = sessionKey;
    aiRunIdRef.current = null;
    try {
      const handle = await codexQuickPrompt({
        sessionKey,
        prompt,
        useMcp: false,
        model: aiModel || null,
        reasoningEffort: "medium",
      });
      setAiRunId(handle.runId);
      aiRunIdRef.current = handle.runId;
      aiSessionKeyRef.current = handle.sessionKey;
    } catch (err) {
      setAiError(err instanceof Error ? err.message : String(err));
      setAiRunning(false);
      aiSessionKeyRef.current = null;
      aiRunIdRef.current = null;
    }
  }

  async function handleStopAiSummary() {
    if (!aiRunId) return;
    try {
      await codexCancel(aiRunId);
    } catch {
      // ignore
    }
  }

  async function handleSaveSummaryAsNote() {
    if (!aiOutput.trim()) return;
    try {
      await labDailyNoteUpsert({
        date: selectedDate,
        content: aiOutput.trim(),
        mentions: todayLogs.map((l) => ({ kind: "log", id: l.id, title: l.title })),
        researchLine: noteResearchLine,
        moodTag: "日报小结",
      });
      await loadDateData(selectedDate);
      showToast("已保存为当日随手记");
    } catch (err) {
      showToast(`保存失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const isToday = selectedDate === todayIso();

  return (
    <div className="flex flex-1 flex-col gap-4 overflow-y-auto pr-1 pb-6">
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 py-3 shadow-xs">
        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex items-center rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-0.5">
            <button
              type="button"
              title="前一天"
              onClick={() => setSelectedDate((d) => shiftIsoDate(d, -1))}
              className="rounded-lg p-1.5 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <ChevronLeft className="h-3.5 w-3.5" />
            </button>
            <div className="relative flex items-center px-1.5">
              <Calendar className="pointer-events-none mr-1.5 h-3.5 w-3.5 text-[var(--accent)]" />
              <input
                type="date"
                value={selectedDate}
                onChange={(e) => {
                  if (e.target.value) setSelectedDate(e.target.value);
                }}
                className="bg-transparent font-mono text-xs font-semibold text-[var(--text-primary)] outline-none"
              />
            </div>
            <button
              type="button"
              title="后一天"
              onClick={() => setSelectedDate((d) => shiftIsoDate(d, 1))}
              className="rounded-lg p-1.5 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <ChevronRight className="h-3.5 w-3.5" />
            </button>
          </div>

          {!isToday && (
            <button
              type="button"
              onClick={() => setSelectedDate(todayIso())}
              className="rounded-lg border border-[var(--accent)]/40 bg-[var(--accent-soft)] px-2.5 py-1 text-xs font-medium text-[var(--accent)] hover:opacity-90"
            >
              回到今天
            </button>
          )}

          <div className="hidden items-center gap-1 md:flex">
            {activeDates.map((d) => {
              const active = d === selectedDate;
              return (
                <button
                  key={d}
                  type="button"
                  onClick={() => setSelectedDate(d)}
                  className={`rounded-lg px-2 py-1 text-[11px] font-medium tabular-nums transition-colors ${
                    active
                      ? "bg-[var(--accent-soft)] text-[var(--accent)]"
                      : "text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  {formatShortDay(d)}
                </button>
              );
            })}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-3 text-xs">
          <div className="flex items-center gap-1.5 text-[var(--text-secondary)]">
            <span>实验</span>
            <span className="font-semibold tabular-nums text-[var(--text-primary)]">
              <AnimatedNumber value={dayStats.logCount} />
            </span>
          </div>
          <div className="h-3 w-px bg-[var(--border-subtle)]" />
          <div className="flex items-center gap-1.5 text-[var(--text-secondary)]">
            <span>完成</span>
            <span className="font-semibold tabular-nums text-[var(--emerald,#10b981)]">
              <AnimatedNumber value={dayStats.completed} />
            </span>
          </div>
          <div className="h-3 w-px bg-[var(--border-subtle)]" />
          <div className="flex items-center gap-1.5 text-[var(--text-secondary)]">
            <span>随手记</span>
            <span className="font-semibold tabular-nums text-[var(--text-primary)]">
              <AnimatedNumber value={dayStats.noteCount} />
            </span>
          </div>
          {dayStats.totalSteps > 0 && (
            <>
              <div className="h-3 w-px bg-[var(--border-subtle)]" />
              <div className="flex items-center gap-2">
                <span className="text-[11px] tabular-nums text-[var(--text-muted)]">
                  步骤 {dayStats.doneSteps}/{dayStats.totalSteps}
                </span>
                <AnimatedProgressBar
                  value={dayStats.stepPct}
                  className="h-1.5 w-16 rounded-full bg-[var(--bg-canvas)]"
                  barClassName="h-full rounded-full bg-[var(--accent)]"
                />
              </div>
            </>
          )}
        </div>
      </div>

      <div className="grid grid-cols-1 gap-4 xl:grid-cols-12">
        <div className="space-y-4 xl:col-span-8">
          <section className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 shadow-xs">
            <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <span className="text-xs font-semibold text-[var(--text-primary)]">
                  {editingNoteId ? "编辑随手记" : isToday ? "今日随手记" : `${selectedDate} 随手记`}
                </span>
                <div className="flex flex-wrap items-center gap-1">
                  {MOOD_TAGS.map((tag) => {
                    const active = noteMoodTag === tag.id;
                    return (
                      <button
                        key={tag.id}
                        type="button"
                        onClick={() => setNoteMoodTag(active ? "" : tag.id)}
                        className={`rounded-full border px-2 py-0.5 text-[10px] font-medium transition-colors ${
                          active
                            ? tag.cls
                            : "border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                        }`}
                      >
                        {tag.id}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="flex items-center gap-1.5">
                <select
                  value={noteResearchLine}
                  onChange={(e) => setNoteResearchLine(e.target.value)}
                  className="h-7 max-w-[160px] rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2 text-[11px] text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                >
                  <option value="">研究线（可选）</option>
                  {researchLineNames.map((name) => (
                    <option key={name} value={name}>
                      {name}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  onClick={() => window.dispatchEvent(new Event("orion:open-research-lines"))}
                  className="rounded-lg border border-[var(--border-subtle)] px-2 py-1 text-[11px] text-[var(--text-muted)] hover:border-[var(--accent)] hover:text-[var(--accent)]"
                >
                  管理
                </button>
              </div>
            </div>

            <LabMentionTextarea
              textareaRef={composerRef}
              value={noteContent}
              onChange={setNoteContent}
              mentions={noteMentions}
              onMentionsChange={setNoteMentions}
              todayLogs={todayLogs}
              recentLogs={recentLogs}
              sops={sops}
              rows={3}
              onSubmitShortcut={() => void handleSaveNote()}
              onClickMention={handleClickMention}
            />

            <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={handleInsertAtTrigger}
                  className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-secondary)] hover:border-[var(--accent)] hover:text-[var(--accent)]"
                >
                  <AtSign className="h-3 w-3" />
                  引用实验 / SOP
                </button>
                <span className="text-[11px] text-[var(--text-muted)]">
                  Ctrl+Enter 保存
                </span>
              </div>

              <div className="flex items-center gap-1.5">
                {editingNoteId && (
                  <button
                    type="button"
                    onClick={() => {
                      setEditingNoteId(null);
                      setNoteContent("");
                      setNoteMentions([]);
                      setNoteMoodTag("");
                    }}
                    className="rounded-lg border border-[var(--border-subtle)] px-2.5 py-1 text-xs text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                  >
                    取消
                  </button>
                )}
                <button
                  type="button"
                  data-ripple=""
                  disabled={!noteContent.trim() || savingNote}
                  onClick={() => void handleSaveNote()}
                  className="orion-btn-primary h-7.5 rounded-lg px-3.5 text-xs font-semibold disabled:opacity-45"
                >
                  {savingNote ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Send className="h-3 w-3" />
                  )}
                  {editingNoteId ? "更新" : "记录"}
                </button>
              </div>
            </div>
          </section>

          {dailyNotes.length > 0 && (
            <section className="space-y-2">
              <div className="flex items-center justify-between px-1">
                <h3 className="text-xs font-semibold text-[var(--text-secondary)]">
                  当日随手记 ({dailyNotes.length})
                </h3>
              </div>
              <div className="space-y-2">
                {dailyNotes.map((note, idx) => (
                  <StaggerItem key={note.id} index={idx}>
                    <div className="group rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 py-3 transition-colors hover:border-[var(--border-strong)]">
                      <div className="mb-1.5 flex items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-mono text-[11px] tabular-nums text-[var(--text-muted)]">
                            {formatTimeHm(note.createdAt)}
                          </span>
                          {note.moodTag && (
                            <span className="rounded-full bg-[var(--accent-soft)] px-2 py-0.5 text-[10px] font-medium text-[var(--accent)]">
                              {note.moodTag}
                            </span>
                          )}
                          {note.researchLine && (
                            <span className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2 py-0.5 text-[10px] text-[var(--text-secondary)]">
                              {note.researchLine}
                            </span>
                          )}
                        </div>
                        <div className="flex items-center gap-1 opacity-0 transition-opacity group-hover:opacity-100">
                          <button
                            type="button"
                            title="编辑"
                            onClick={() => handleStartEditNote(note)}
                            className="rounded-md p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                          >
                            <Edit3 className="h-3 w-3" />
                          </button>
                          <button
                            type="button"
                            title="删除"
                            onClick={() => void handleDeleteNote(note.id)}
                            className="rounded-md p-1 text-[var(--text-muted)] hover:bg-red-500/10 hover:text-[var(--danger,#ef4444)]"
                          >
                            <Trash2 className="h-3 w-3" />
                          </button>
                        </div>
                      </div>
                      <RichMentionText
                        content={note.content}
                        mentions={note.mentions}
                        onClickMention={handleClickMention}
                      />
                    </div>
                  </StaggerItem>
                ))}
              </div>
            </section>
          )}

          <section className="space-y-2.5">
            <div className="flex items-center justify-between px-1">
              <h3 className="text-xs font-semibold text-[var(--text-secondary)]">
                {isToday ? "今日实验" : `${selectedDate} 实验`} (<AnimatedNumber value={todayLogs.length} />)
              </h3>
            </div>

            {loading ? (
              <div className="flex items-center justify-center gap-2 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] py-10 text-xs text-[var(--text-muted)]">
                <Loader2 className="h-4 w-4 animate-spin text-[var(--accent)]" />
                载入中...
              </div>
            ) : todayLogs.length === 0 ? (
              <div className="rounded-2xl border border-dashed border-[var(--border-subtle)] bg-[var(--bg-surface)] py-10 text-center">
                <FlaskConical className="mx-auto mb-2 h-7 w-7 text-[var(--text-muted)]/40" />
                <p className="text-xs text-[var(--text-muted)]">
                  当日暂无实验，从右侧选择 SOP 或新建空白实验开始。
                </p>
              </div>
            ) : (
              <div className="space-y-3">
                {todayLogs.map((log, idx) => {
                  const meta = STATUS_META[log.status] ?? STATUS_META.running;
                  const draft = logDrafts[log.id] ?? {
                    observations: log.observations,
                    conclusions: log.conclusions,
                    nextActions: log.nextActions,
                    stepChecks: log.stepChecks,
                    dirty: false,
                  };
                  const totalSteps = draft.stepChecks.length;
                  const doneSteps = draft.stepChecks.filter((s) => s.checked).length;
                  const pct = totalSteps > 0 ? Math.round((doneSteps / totalSteps) * 100) : 0;
                  const expanded = Boolean(expandedLogIds[log.id]);
                  const sop = log.sopId ? sopMap.get(log.sopId) : undefined;
                  const linkedEv = log.linkedTimelineId
                    ? timelineMap.get(log.linkedTimelineId)
                    : undefined;
                  const isFlashing = flashingLogId === log.id;

                  return (
                    <StaggerItem key={log.id} index={idx}>
                      <div
                        data-lab-log-id={log.id}
                        className={`rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 transition-colors hover:border-[var(--border-strong)] ${
                          isFlashing ? "orion-highlight-flash" : ""
                        }`}
                      >
                        <div className="flex flex-wrap items-start justify-between gap-2">
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-2">
                              <select
                                value={log.status}
                                onChange={(e) =>
                                  void handleQuickStatusChange(
                                    log,
                                    e.target.value as LabLogStatus,
                                  )
                                }
                                className={`cursor-pointer rounded-md border px-2 py-0.5 text-[11px] font-medium outline-none ${meta.cls}`}
                              >
                                <option value="planned">计划中</option>
                                <option value="running">进行中</option>
                                <option value="completed">已完成</option>
                                <option value="failed">异常</option>
                                <option value="archived">已归档</option>
                              </select>
                              <button
                                type="button"
                                onClick={() =>
                                  setExpandedLogIds((prev) => ({
                                    ...prev,
                                    [log.id]: !prev[log.id],
                                  }))
                                }
                                className="truncate text-left text-sm font-semibold text-[var(--text-primary)] hover:text-[var(--accent)]"
                              >
                                {log.title}
                              </button>
                            </div>

                            <div className="mt-1.5 flex flex-wrap items-center gap-2.5 text-[11px] text-[var(--text-muted)]">
                              {log.researchLine && (
                                <span className="rounded bg-[var(--bg-canvas)] px-1.5 py-0.5 text-[var(--text-secondary)]">
                                  {log.researchLine}
                                </span>
                              )}
                              {totalSteps > 0 && (
                                <div className="inline-flex items-center gap-2">
                                  <span className="tabular-nums text-[var(--accent)]">
                                    {doneSteps}/{totalSteps} 步
                                  </span>
                                  <AnimatedProgressBar
                                    value={pct}
                                    className="h-1.5 w-20 rounded-full bg-[var(--bg-canvas)]"
                                    barClassName="h-full rounded-full bg-[var(--accent)]"
                                  />
                                </div>
                              )}
                              {linkedEv && (
                                <button
                                  type="button"
                                  onClick={onJumpTimeline}
                                  className="rounded bg-[var(--accent-soft)] px-1.5 py-0.5 text-[var(--accent)] hover:underline"
                                >
                                  {linkedEv.title}
                                </button>
                              )}
                            </div>
                          </div>

                          <div className="flex shrink-0 items-center gap-1">
                            <button
                              type="button"
                              onClick={() => handleMentionLogInComposer(log)}
                              title="在随手记中 @ 引用该实验"
                              className="inline-flex items-center gap-1 rounded-lg border border-[var(--accent)]/35 bg-[var(--accent-soft)] px-2 py-1 text-[11px] font-medium text-[var(--accent)] hover:opacity-90"
                            >
                              <AtSign className="h-3 w-3" />
                              引用
                            </button>
                            {log.sopId && (
                              <button
                                type="button"
                                onClick={() => onOpenSop(log.sopId!)}
                                title="打开对应 SOP"
                                className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] px-2 py-1 text-[11px] text-[var(--text-secondary)] hover:border-[var(--accent)] hover:text-[var(--text-primary)]"
                              >
                                <ExternalLink className="h-3 w-3" />
                                SOP
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={() =>
                                setExpandedLogIds((prev) => ({
                                  ...prev,
                                  [log.id]: !prev[log.id],
                                }))
                              }
                              className="inline-flex items-center gap-0.5 rounded-lg border border-[var(--border-subtle)] px-2 py-1 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                            >
                              <ChevronDown
                                className={`h-3.5 w-3.5 transition-transform ${
                                  expanded ? "rotate-180" : ""
                                }`}
                              />
                              {expanded ? "收起" : "详情"}
                            </button>
                            <button
                              type="button"
                              onClick={() => void handleDeleteLog(log.id)}
                              title="删除"
                              className="rounded-lg p-1 text-[var(--text-muted)] hover:bg-red-500/10 hover:text-[var(--danger,#ef4444)]"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          </div>
                        </div>

                        <MotionCollapse open={expanded}>
                          <div className="mt-3 space-y-3 border-t border-[var(--border-subtle)] pt-3">
                            {draft.stepChecks.length > 0 && (
                              <div className="space-y-1.5">
                                {draft.stepChecks.map((sc) => {
                                  const sopStep = sop?.steps.find((s) => s.step === sc.step);
                                  return (
                                    <div
                                      key={sc.step}
                                      className={`rounded-xl border px-3 py-2 transition-colors ${
                                        sc.checked
                                          ? "border-emerald-500/30 bg-emerald-500/6"
                                          : "border-[var(--border-subtle)] bg-[var(--bg-canvas)]"
                                      }`}
                                    >
                                      <div className="flex flex-wrap items-center gap-2">
                                        <button
                                          type="button"
                                          onClick={() => void handleToggleStepCheck(log, sc.step)}
                                          className="inline-flex items-center gap-2 text-left text-xs font-medium text-[var(--text-primary)]"
                                        >
                                          <CheckBounce checked={sc.checked}>
                                            {sc.checked ? (
                                              <CheckSquare className="h-4 w-4 text-[var(--emerald,#10b981)]" />
                                            ) : (
                                              <Square className="h-4 w-4 text-[var(--text-muted)]" />
                                            )}
                                          </CheckBounce>
                                          <span className="rounded bg-[var(--accent-soft)] px-1.5 py-0.5 text-[10px] font-bold text-[var(--accent)]">
                                            Step {sc.step}
                                          </span>
                                          <span className={sc.checked ? "line-through opacity-70" : ""}>
                                            {sopStep?.title || `步骤 ${sc.step}`}
                                          </span>
                                        </button>
                                        {sopStep?.params && (
                                          <span className="ml-auto text-[11px] text-[var(--text-muted)]">
                                            {sopStep.params}
                                          </span>
                                        )}
                                      </div>
                                      <div className="mt-1.5 grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                                        <input
                                          value={sc.actualParams}
                                          onChange={(e) => {
                                            const val = e.target.value;
                                            setLogDrafts((prev) => ({
                                              ...prev,
                                              [log.id]: {
                                                ...draft,
                                                stepChecks: draft.stepChecks.map((item) =>
                                                  item.step === sc.step
                                                    ? { ...item, actualParams: val }
                                                    : item,
                                                ),
                                                dirty: true,
                                              },
                                            }));
                                          }}
                                          placeholder="实际参数..."
                                          className="h-7 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 text-[11px] text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                                        />
                                        <input
                                          value={sc.note}
                                          onChange={(e) => {
                                            const val = e.target.value;
                                            setLogDrafts((prev) => ({
                                              ...prev,
                                              [log.id]: {
                                                ...draft,
                                                stepChecks: draft.stepChecks.map((item) =>
                                                  item.step === sc.step
                                                    ? { ...item, note: val }
                                                    : item,
                                                ),
                                                dirty: true,
                                              },
                                            }));
                                          }}
                                          placeholder="偏差备注..."
                                          className="h-7 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 text-[11px] text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                                        />
                                      </div>
                                    </div>
                                  );
                                })}
                              </div>
                            )}

                            <div className="grid grid-cols-1 gap-2 md:grid-cols-3">
                              <div>
                                <label className="mb-1 block text-[11px] text-[var(--text-muted)]">
                                  现象观察
                                </label>
                                <textarea
                                  rows={2}
                                  value={draft.observations}
                                  onChange={(e) =>
                                    setLogDrafts((prev) => ({
                                      ...prev,
                                      [log.id]: {
                                        ...draft,
                                        observations: e.target.value,
                                        dirty: true,
                                      },
                                    }))
                                  }
                                  placeholder="指标、条带、曲线..."
                                  className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-2 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                                />
                              </div>
                              <div>
                                <label className="mb-1 block text-[11px] text-[var(--text-muted)]">
                                  结论分析
                                </label>
                                <textarea
                                  rows={2}
                                  value={draft.conclusions}
                                  onChange={(e) =>
                                    setLogDrafts((prev) => ({
                                      ...prev,
                                      [log.id]: {
                                        ...draft,
                                        conclusions: e.target.value,
                                        dirty: true,
                                      },
                                    }))
                                  }
                                  placeholder="结果与原因..."
                                  className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-2 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                                />
                              </div>
                              <div>
                                <label className="mb-1 block text-[11px] text-[var(--text-muted)]">
                                  下一步
                                </label>
                                <textarea
                                  rows={2}
                                  value={draft.nextActions}
                                  onChange={(e) =>
                                    setLogDrafts((prev) => ({
                                      ...prev,
                                      [log.id]: {
                                        ...draft,
                                        nextActions: e.target.value,
                                        dirty: true,
                                      },
                                    }))
                                  }
                                  placeholder="重复或下游分析..."
                                  className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-2 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                                />
                              </div>
                            </div>

                            {draft.dirty && (
                              <div className="flex justify-end">
                                <button
                                  type="button"
                                  disabled={savingLogId === log.id}
                                  onClick={() => void handleSaveLogDraft(log)}
                                  className="orion-btn-primary h-7 rounded-lg px-3 text-xs font-medium"
                                >
                                  {savingLogId === log.id ? (
                                    <Loader2 className="h-3 w-3 animate-spin" />
                                  ) : (
                                    <Check className="h-3 w-3" />
                                  )}
                                  保存变更
                                </button>
                              </div>
                            )}
                          </div>
                        </MotionCollapse>
                      </div>
                    </StaggerItem>
                  );
                })}
              </div>
            )}
          </section>
        </div>

        <div className="space-y-4 xl:col-span-4">
          <section className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 shadow-xs">
            <div className="mb-3 flex items-center justify-between gap-2">
              <h3 className="text-xs font-semibold text-[var(--text-primary)]">新建今日实验</h3>
              <div className="inline-flex rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-0.5">
                {(
                  [
                    { id: "sop" as const, label: "按 SOP" },
                    { id: "blank" as const, label: "空白实验" },
                  ] as const
                ).map((t) => {
                  const active = quickTab === t.id;
                  return (
                    <button
                      key={t.id}
                      type="button"
                      onClick={() => setQuickTab(t.id)}
                      className={`relative rounded-md px-2.5 py-1 text-[11px] font-medium transition-colors ${
                        active
                          ? "text-white"
                          : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                      }`}
                    >
                      {active && (
                        <ActivePill
                          layoutId="lab-quick-start-tab"
                          className="pointer-events-none absolute inset-0 rounded-md bg-[var(--accent)]"
                        />
                      )}
                      <span className="relative z-10">{t.label}</span>
                    </button>
                  );
                })}
              </div>
            </div>

            {quickTab === "sop" ? (
              <div className="space-y-2.5">
                <div className="relative">
                  <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
                  <input
                    value={sopFilter}
                    onChange={(e) => setSopFilter(e.target.value)}
                    placeholder="搜索 SOP 快速开始..."
                    className="h-8 w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] pr-2.5 pl-8 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none focus:border-[var(--accent)]"
                  />
                </div>

                <div className="max-h-72 space-y-1 overflow-y-auto pr-0.5">
                  {filteredQuickSops.length === 0 ? (
                    <div className="py-6 text-center text-xs text-[var(--text-muted)]">
                      暂无匹配 SOP
                    </div>
                  ) : (
                    filteredQuickSops.map((sop) => (
                      <div
                        key={sop.id}
                        className="flex items-center justify-between gap-2 rounded-xl border border-transparent bg-[var(--bg-canvas)]/70 px-2.5 py-2 transition-colors hover:border-[var(--border-subtle)]"
                      >
                        <button
                          type="button"
                          onClick={() => onOpenSop(sop.id)}
                          className="flex min-w-0 flex-1 items-center gap-2 text-left"
                        >
                          {sop.category === "wet" ? (
                            <FlaskConical className="h-3.5 w-3.5 shrink-0 text-sky-400" />
                          ) : (
                            <Cpu className="h-3.5 w-3.5 shrink-0 text-violet-400" />
                          )}
                          <div className="min-w-0 flex-1">
                            <div className="truncate text-xs font-medium text-[var(--text-primary)]">
                              {sop.title}
                            </div>
                            <div className="truncate text-[10px] text-[var(--text-muted)]">
                              {sop.groupName} · {sop.steps.length} 步
                            </div>
                          </div>
                        </button>
                        <button
                          type="button"
                          disabled={creatingLogForSop === sop.id}
                          onClick={() => void handleStartFromSop(sop)}
                          className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-[var(--accent)]/40 bg-[var(--accent-soft)] px-2 py-1 text-[11px] font-medium text-[var(--accent)] hover:opacity-90 disabled:opacity-50"
                        >
                          {creatingLogForSop === sop.id ? (
                            <Loader2 className="h-3 w-3 animate-spin" />
                          ) : (
                            <Plus className="h-3 w-3" />
                          )}
                          开始
                        </button>
                      </div>
                    ))
                  )}
                </div>
              </div>
            ) : (
              <form onSubmit={(e) => void handleCreateBlankLog(e)} className="space-y-2.5">
                <div>
                  <label className="mb-1 block text-[11px] text-[var(--text-muted)]">
                    实验名称 *
                  </label>
                  <input
                    value={blankTitle}
                    onChange={(e) => setBlankTitle(e.target.value)}
                    placeholder="如：批次 #3 样本质控 / 参数消融测试"
                    className="h-8 w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-[11px] text-[var(--text-muted)]">
                    所属研究线
                  </label>
                  <select
                    value={blankLine}
                    onChange={(e) => setBlankLine(e.target.value)}
                    className="h-8 w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                  >
                    <option value="">不指定</option>
                    {researchLineNames.map((name) => (
                      <option key={name} value={name}>
                        {name}
                      </option>
                    ))}
                  </select>
                </div>
                {timelineEvents.length > 0 && (
                  <div>
                    <label className="mb-1 block text-[11px] text-[var(--text-muted)]">
                      关联里程碑（可选）
                    </label>
                    <select
                      value={blankTimelineId}
                      onChange={(e) => setBlankTimelineId(e.target.value)}
                      className="h-8 w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                    >
                      <option value="">不关联</option>
                      {timelineEvents.slice(0, 20).map((ev) => (
                        <option key={ev.id} value={ev.id}>
                          [{ev.targetDate}] {ev.title}
                        </option>
                      ))}
                    </select>
                  </div>
                )}
                <button
                  type="submit"
                  disabled={!blankTitle.trim() || creatingBlank}
                  className="orion-btn-primary h-8 w-full rounded-xl text-xs font-semibold disabled:opacity-45"
                >
                  {creatingBlank ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Plus className="h-3.5 w-3.5" />
                  )}
                  创建实验
                </button>
              </form>
            )}
          </section>

          <section className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 shadow-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-1.5">
                <Sparkles className="h-3.5 w-3.5 text-[var(--accent)]" />
                <h3 className="text-xs font-semibold text-[var(--text-primary)]">当日实验小结</h3>
                {aiRunning && <PulseDot color="var(--accent)" size={6} />}
              </div>
              <div className="flex items-center gap-1.5">
                <AiModelSelector
                  variant="inline"
                  align="right"
                  value={aiModel}
                  disabled={aiRunning}
                  onChange={setAiModel}
                />
                {aiRunning ? (
                  <button
                    type="button"
                    onClick={() => void handleStopAiSummary()}
                    className="orion-btn-danger h-7 rounded-lg px-2.5 text-[11px] font-medium"
                  >
                    <Square className="h-2.5 w-2.5 fill-current" />
                    停止
                  </button>
                ) : (
                  <button
                    type="button"
                    data-ripple=""
                    onClick={() => void handleGenerateAiSummary()}
                    className="inline-flex h-7 items-center gap-1 rounded-lg bg-[var(--accent)] px-2.5 text-[11px] font-semibold text-white hover:opacity-90"
                  >
                    <Play className="h-2.5 w-2.5 fill-current" />
                    整理
                  </button>
                )}
              </div>
            </div>

            {aiError && (
              <div className="mt-2.5 rounded-xl border border-red-500/35 bg-red-500/10 px-3 py-2 text-[11px] text-[var(--danger,#ef4444)]">
                {aiError}
              </div>
            )}

            <RevealBox show={Boolean(aiOutput)} className="mt-3">
              <div className="max-h-72 overflow-y-auto rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3">
                <div
                  className="orion-markdown text-xs"
                  dangerouslySetInnerHTML={{ __html: renderMarkdownHtml(aiOutput) }}
                />
              </div>
              <div className="mt-2 flex items-center justify-end gap-1.5">
                <button
                  type="button"
                  onClick={() => {
                    void navigator.clipboard.writeText(aiOutput);
                    setAiCopied(true);
                    window.setTimeout(() => setAiCopied(false), 1600);
                  }}
                  className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] px-2.5 py-1 text-[11px] text-[var(--text-secondary)] hover:border-[var(--accent)] hover:text-[var(--text-primary)]"
                >
                  {aiCopied ? (
                    <Check className="h-3 w-3 text-emerald-400" />
                  ) : (
                    <Copy className="h-3 w-3" />
                  )}
                  {aiCopied ? "已复制" : "复制"}
                </button>
                <button
                  type="button"
                  onClick={() => void handleSaveSummaryAsNote()}
                  className="inline-flex items-center gap-1 rounded-lg border border-[var(--accent)]/40 bg-[var(--accent-soft)] px-2.5 py-1 text-[11px] font-medium text-[var(--accent)] hover:opacity-90"
                >
                  <BookOpen className="h-3 w-3" />
                  存为随手记
                </button>
              </div>
            </RevealBox>
          </section>
        </div>
      </div>
    </div>
  );
}
