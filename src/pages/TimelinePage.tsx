import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  CalendarRange,
  CheckCircle2,
  GitBranch,
  Loader2,
  MapPin,
  Plus,
  Star,
  Trash2,
} from "lucide-react";
import type {
  TimelineEvent,
  TimelineEventType,
  TimelineStatus,
} from "../types/orion";
import {
  isTauriRuntime,
  timelineDelete,
  timelineList,
  timelineUpsert,
  topicList,
} from "../lib/tauri";
import {
  Badge,
  ConfirmDialog,
  EmptyState,
  Modal,
  type PageProps,
  cn,
  daysUntil,
  getErrorMessage,
  parseLocalDate,
  todayIsoDate,
} from "../components/SharedUi";
import { useI18n } from "../components/I18nContext";
import {
  AnimatePresence,
  AnimatedNumber,
  CheckBounce,
  EASE_OUT_EXPO,
  ORION_SPRING_PILL,
  SPRING_FLOAT,
  StaggerItem,
  motion,
} from "../components/Motion";
import { useToast } from "../components/ToastContext";

type TimelineSubTab = "mine" | "milestones" | "submissions";

const EVENT_TYPE_META: Record<
  TimelineEventType,
  {
    label: { zh: string; en: string };
    short: { zh: string; en: string };
    color: string;
    laneIndex: 0 | 1 | 2;
  }
> = {
  milestone: {
    label: { zh: "实验与课题里程碑", en: "Research Milestones" },
    short: { zh: "里程碑", en: "Milestone" },
    color: "var(--emerald)",
    laneIndex: 0,
  },
  submission: {
    label: { zh: "论文撰稿 / 投稿目标", en: "Paper Submissions" },
    short: { zh: "投稿目标", en: "Submission" },
    color: "var(--amber)",
    laneIndex: 1,
  },
  deadline: {
    label: { zh: "投稿 / 基金截止日", en: "Deadlines & Grants" },
    short: { zh: "截止日", en: "Deadline" },
    color: "var(--amber)",
    laneIndex: 1,
  },
  meeting: {
    label: { zh: "组会与关键节点", en: "Meetings & Events" },
    short: { zh: "组会节点", en: "Meeting" },
    color: "var(--accent)",
    laneIndex: 2,
  },
};

const STATUS_LABELS: Record<TimelineStatus, { zh: string; en: string }> = {
  planned: { zh: "计划中", en: "Planned" },
  in_progress: { zh: "进行中", en: "In Progress" },
  submitted: { zh: "已投稿", en: "Submitted" },
  under_review: { zh: "审稿中", en: "Under Review" },
  revision: { zh: "返修中", en: "Revision" },
  accepted: { zh: "已录用", en: "Accepted" },
  completed: { zh: "已完成", en: "Completed" },
  missed: { zh: "已错过", en: "Missed" },
};

interface EventFormState {
  id: string | null;
  eventType: TimelineEventType;
  title: string;
  subtitle: string;
  targetDate: string;
  endDate: string;
  researchLine: string;
  venue: string;
  tierTagsText: string;
  acceptanceRate: string;
  starred: boolean;
  status: TimelineStatus;
  progress: number;
  notes: string;
}

function createEmptyEventForm(): EventFormState {
  const defaultDate = new Date();
  defaultDate.setDate(defaultDate.getDate() + 21);
  const y = defaultDate.getFullYear();
  const m = String(defaultDate.getMonth() + 1).padStart(2, "0");
  const d = String(defaultDate.getDate()).padStart(2, "0");
  return {
    id: null,
    eventType: "milestone",
    title: "",
    subtitle: "",
    targetDate: `${y}-${m}-${d}`,
    endDate: "",
    researchLine: "",
    venue: "",
    tierTagsText: "",
    acceptanceRate: "",
    starred: false,
    status: "planned",
    progress: 0,
    notes: "",
  };
}

// ============================================================
// SVG Circular Countdown Ring (Exact Ref 4 Visual Signature)
// ============================================================
function CountdownRing({ event }: { event: TimelineEvent }) {
  const { tr } = useI18n();
  const days = daysUntil(event.targetDate);
  const isDone = event.status === "completed" || event.status === "accepted";
  const isOverdue = !isDone && days < 0;

  const strokeColor = isDone
    ? "var(--emerald)"
    : isOverdue
      ? "var(--danger)"
      : event.eventType === "submission"
        ? "var(--amber)"
        : event.eventType === "milestone"
          ? "var(--emerald)"
          : "var(--accent)";

  const radius = 23;
  const circumference = 2 * Math.PI * radius;
  const ratio = isDone
    ? 1
    : isOverdue
      ? 1
      : Math.max(0.12, Math.min(1, 1 - Math.min(days, 180) / 180));
  const dashOffset = circumference * (1 - ratio);

  return (
    <div className="relative flex h-[56px] w-[56px] shrink-0 items-center justify-center">
      <svg width="56" height="56" viewBox="0 0 56 56" className="-rotate-90">
        <circle
          cx="28"
          cy="28"
          r={radius}
          fill="none"
          stroke="var(--border-subtle)"
          strokeWidth="3.2"
        />
        <motion.circle
          cx="28"
          cy="28"
          r={radius}
          fill="none"
          stroke={strokeColor}
          strokeWidth="3.2"
          strokeLinecap="round"
          strokeDasharray={circumference}
          initial={{ strokeDashoffset: circumference }}
          animate={{ strokeDashoffset: dashOffset }}
          transition={{ duration: 0.65, ease: EASE_OUT_EXPO }}
        />
      </svg>
      <div className="absolute inset-0 flex flex-col items-center justify-center leading-none">
        {isDone ? (
          <CheckCircle2 className="h-5 w-5" style={{ color: "var(--emerald)" }} />
        ) : (
          <>
            <span
              className="tabular-nums text-[15px] font-bold"
              style={{ color: isOverdue ? "var(--danger)" : "var(--text-primary)" }}
            >
              <AnimatedNumber value={Math.abs(days)} />
            </span>
            <span className="mt-0.5 text-[10px]" style={{ color: "var(--text-muted)" }}>
              {isOverdue ? tr("天逾期", "d late") : tr("天", "days")}
            </span>
          </>
        )}
      </div>
    </div>
  );
}

// ============================================================
// Interactive 180-Day Swimlane Timeline SVG (Exact Ref 4 Feel)
// ============================================================
const LANES = [
  {
    key: "milestone",
    zh: "实验与课题里程碑",
    en: "Research Milestones",
    color: "var(--emerald)",
    shape: "square" as const,
  },
  {
    key: "submission",
    zh: "论文撰稿 / 投稿目标",
    en: "Paper Submissions",
    color: "var(--amber)",
    shape: "diamond" as const,
  },
  {
    key: "meeting",
    zh: "组会与关键节点",
    en: "Meetings & Events",
    color: "var(--accent)",
    shape: "circle" as const,
  },
];

interface SwimlaneProps {
  events: TimelineEvent[];
  onSelectEvent: (ev: TimelineEvent) => void;
}

function Swimlane180Chart({ events, onSelectEvent }: SwimlaneProps) {
  const { tr, locale, isEn, fmtDate } = useI18n();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [width, setWidth] = useState(920);
  const [hovered, setHovered] = useState<{
    event: TimelineEvent;
    x: number;
    y: number;
  } | null>(null);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const ro = new ResizeObserver((entries) => {
      const rect = entries[0]?.contentRect;
      if (rect && rect.width > 120) {
        setWidth(Math.floor(rect.width));
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const layout = useMemo(() => {
    const now = new Date();
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const minDay = -12;
    const maxDay = 182;
    const totalDays = maxDay - minDay;

    const padLeft = isEn ? 144 : 128;
    const padRight = 24;
    const chartWidth = Math.max(240, width - padLeft - padRight);
    const height = 204;
    const laneYs = [54, 108, 162];

    const dayToX = (dayOffset: number) =>
      padLeft + ((dayOffset - minDay) / totalDays) * chartWidth;

    const todayX = dayToX(0);

    // Month tick lines between minDay and maxDay
    const monthFmt = isEn ? new Intl.DateTimeFormat("en-US", { month: "short" }) : null;
    const months: Array<{ label: string; x: number }> = [];
    const cursor = new Date(today.getFullYear(), today.getMonth(), 1);
    cursor.setMonth(cursor.getMonth() + 1);
    for (let i = 0; i < 8; i += 1) {
      const diff = Math.round((cursor.getTime() - today.getTime()) / 86_400_000);
      if (diff >= minDay + 4 && diff <= maxDay - 4) {
        months.push({
          label: monthFmt ? monthFmt.format(cursor) : `${cursor.getMonth() + 1}月`,
          x: dayToX(diff),
        });
      }
      cursor.setMonth(cursor.getMonth() + 1);
    }

    // Filter events within window [-10, 180]
    const visible = events
      .map((ev) => {
        const d = daysUntil(ev.targetDate);
        return { event: ev, dayOffset: d };
      })
      .filter((item) => item.dayOffset >= -10 && item.dayOffset <= 180)
      .sort((a, b) => a.dayOffset - b.dayOffset);

    // Compute per-lane markers with basic collision offset for labels
    const lastLabelXByLane = [-999, -999, -999];
    const markers = visible.map(({ event, dayOffset }) => {
      const meta = EVENT_TYPE_META[event.eventType] ?? EVENT_TYPE_META.milestone;
      const laneIdx = meta.laneIndex;
      const x = dayToX(dayOffset);
      const y = laneYs[laneIdx];
      const tooClose = x - lastLabelXByLane[laneIdx] < 72;
      const labelOffsetY = tooClose ? 20 : -15;
      if (!tooClose) {
        lastLabelXByLane[laneIdx] = x;
      }
      const shortTitle =
        event.title.length > 13 ? `${event.title.slice(0, 12)}…` : event.title;
      return {
        event,
        laneIdx,
        x,
        y,
        labelOffsetY,
        shortTitle,
        shape: LANES[laneIdx].shape,
        color: LANES[laneIdx].color,
      };
    });

    return {
      padLeft,
      padRight,
      height,
      laneYs,
      todayX,
      months,
      markers,
    };
  }, [events, width, locale, isEn]);

  return (
    <div ref={containerRef} className="relative w-full select-none">
      <svg width={width} height={layout.height} className="block overflow-visible">
        {/* Horizontal Swimlane Lines & Labels */}
        {LANES.map((lane, idx) => {
          const y = layout.laneYs[idx];
          return (
            <g key={lane.key}>
              <text
                x={layout.padLeft - 14}
                y={y + 4}
                textAnchor="end"
                fontSize="11.5"
                fill="var(--text-muted)"
              >
                {isEn ? lane.en : lane.zh}
              </text>
              <line
                x1={layout.padLeft}
                y1={y}
                x2={width - layout.padRight}
                y2={y}
                stroke="var(--border-subtle)"
                strokeWidth="1"
              />
            </g>
          );
        })}

        {/* Vertical Dashed Month Lines + Bottom Labels */}
        {layout.months.map((m) => (
          <g key={`${m.label}-${Math.round(m.x)}`}>
            <line
              x1={m.x}
              y1={24}
              x2={m.x}
              y2={layout.height - 24}
              stroke="var(--border-subtle)"
              strokeDasharray="3 4"
              strokeWidth="1"
            />
            <text
              x={m.x}
              y={layout.height - 6}
              textAnchor="middle"
              fontSize="11"
              fill="var(--text-muted)"
            >
              {m.label}
            </text>
          </g>
        ))}

        {/* Vertical Electric-Blue "Today" Reference Line */}
        <line
          x1={layout.todayX}
          y1={22}
          x2={layout.todayX}
          y2={layout.height - 22}
          stroke="var(--accent)"
          strokeWidth="1.5"
        />
        <text
          x={layout.todayX + 4}
          y={16}
          fontSize="11"
          fontWeight="600"
          fill="var(--accent)"
        >
          {tr("今天", "Today")}
        </text>

        {/* Event Markers */}
        {layout.markers.map((m) => {
          const isHovered = hovered?.event.id === m.event.id;
          return (
            <g
              key={m.event.id}
              className="cursor-pointer"
              onMouseEnter={() => setHovered({ event: m.event, x: m.x, y: m.y })}
              onMouseLeave={() => setHovered(null)}
              onClick={() => onSelectEvent(m.event)}
            >
              {/* Invisible generous hit area */}
              <circle cx={m.x} cy={m.y} r={14} fill="transparent" />

              {m.shape === "square" && (
                <rect
                  x={m.x - (isHovered ? 6 : 5)}
                  y={m.y - (isHovered ? 6 : 5)}
                  width={isHovered ? 12 : 10}
                  height={isHovered ? 12 : 10}
                  rx="2.5"
                  fill={m.color}
                  stroke="var(--bg-surface)"
                  strokeWidth="1.5"
                />
              )}
              {m.shape === "diamond" && (
                <polygon
                  points={`${m.x},${m.y - (isHovered ? 7.5 : 6.2)} ${m.x + (isHovered ? 7.5 : 6.2)},${m.y} ${m.x},${m.y + (isHovered ? 7.5 : 6.2)} ${m.x - (isHovered ? 7.5 : 6.2)},${m.y}`}
                  fill={m.color}
                  stroke="var(--bg-surface)"
                  strokeWidth="1.5"
                />
              )}
              {m.shape === "circle" && (
                <circle
                  cx={m.x}
                  cy={m.y}
                  r={isHovered ? 6.5 : 5.2}
                  fill={m.color}
                  stroke="var(--bg-surface)"
                  strokeWidth="1.5"
                />
              )}

              <text
                x={m.x}
                y={m.y + m.labelOffsetY}
                textAnchor="middle"
                fontSize="11"
                fontWeight={isHovered ? "600" : "400"}
                fill={isHovered ? "var(--text-primary)" : "var(--text-secondary)"}
              >
                {m.shortTitle}
              </text>
            </g>
          );
        })}
      </svg>

      {/* Rich Hover Tooltip */}
      <AnimatePresence>
        {hovered && (
          <motion.div
            key={hovered.event.id}
            initial={{ opacity: 0, y: 6, scale: 0.96 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 4, scale: 0.97 }}
            transition={SPRING_FLOAT}
            className="orion-glass-popover pointer-events-none absolute z-30 w-64 rounded-xl p-3 text-[12px]"
            style={{
              left: Math.min(Math.max(12, hovered.x - 120), Math.max(12, width - 268)),
              top: Math.max(0, hovered.y - 108),
            }}
          >
            <div className="font-semibold" style={{ color: "var(--text-primary)" }}>
              {hovered.event.title}
            </div>
            {hovered.event.subtitle && (
              <div className="mt-0.5 truncate text-[11.5px]" style={{ color: "var(--text-secondary)" }}>
                {hovered.event.subtitle}
              </div>
            )}
            <div
              className="mt-2 flex items-center justify-between text-[11.5px] tabular-nums"
              style={{ color: "var(--text-secondary)" }}
            >
              <span>{fmtDate(hovered.event.targetDate)}</span>
              <span>
                {(() => {
                  const d = daysUntil(hovered.event.targetDate);
                  if (d < 0) return tr("已逾期 {n} 天", "{n}d overdue", { n: Math.abs(d) });
                  if (d === 0) return tr("今日到期", "Due today");
                  return tr("剩余 {n} 天", "{n}d left", { n: d });
                })()}
              </span>
            </div>
            <div
              className="mt-1 flex items-center justify-between text-[11px]"
              style={{ color: "var(--text-muted)" }}
            >
              <span>
                {isEn
                  ? STATUS_LABELS[hovered.event.status].en
                  : STATUS_LABELS[hovered.event.status].zh}
              </span>
              <span className="tabular-nums">
                {tr("进度 {p}%", "Progress {p}%", { p: hovered.event.progress })}
              </span>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

// ============================================================
// TimelinePage Component
// ============================================================
export default function TimelinePage(_props: PageProps) {
  const toast = useToast();
  const { tr, isEn, fmtDate } = useI18n();
  const trRef = useRef(tr);
  trRef.current = tr;

  const [events, setEvents] = useState<TimelineEvent[]>([]);
  const [topicNames, setTopicNames] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [subTab, setSubTab] = useState<TimelineSubTab>("mine");
  const [selectedLine, setSelectedLine] = useState<string>("__all__");
  const [starredOnly, setStarredOnly] = useState(false);

  // Create / Edit Modal
  const [modalOpen, setModalOpen] = useState(false);
  const [form, setForm] = useState<EventFormState>(createEmptyEventForm);
  const [saving, setSaving] = useState(false);

  // Delete confirmation
  const [deleteTarget, setDeleteTarget] = useState<TimelineEvent | null>(null);
  const [deleting, setDeleting] = useState(false);

  const loadEvents = useCallback(async (silent = false) => {
    if (!isTauriRuntime()) {
      setLoading(false);
      return;
    }
    if (!silent) setLoading(true);
    try {
      const [list, topics] = await Promise.all([
        timelineList(),
        topicList().catch(() => []),
      ]);
      setEvents(list);
      setTopicNames(topics.map((t) => t.name).filter(Boolean));
    } catch (err) {
      toast.error(getErrorMessage(err), trRef.current("加载时间轴失败", "Failed to load timeline"));
    } finally {
      setLoading(false);
    }
  }, [toast]);

  useEffect(() => {
    void loadEvents();
    const onTopicsUpdated = () => void loadEvents(true);
    window.addEventListener("orion:research-lines-updated", onTopicsUpdated);
    return () => window.removeEventListener("orion:research-lines-updated", onTopicsUpdated);
  }, [loadEvents]);

  const researchLines = useMemo(() => {
    const set = new Set<string>(topicNames);
    for (const ev of events) {
      if (ev.researchLine.trim()) set.add(ev.researchLine.trim());
    }
    return Array.from(set);
  }, [events, topicNames]);

  const metrics = useMemo(() => {
    const within180 = events.filter((ev) => {
      const d = daysUntil(ev.targetDate);
      return d >= -10 && d <= 180;
    }).length;
    const inProgress = events.filter(
      (ev) => ev.status === "in_progress" || ev.status === "under_review" || ev.status === "revision",
    ).length;
    const completed = events.filter(
      (ev) => ev.status === "completed" || ev.status === "accepted",
    ).length;
    return { total: events.length, within180, inProgress, completed };
  }, [events]);

  // Urgent / Overdue alert items (<= 14 days or overdue, not completed/accepted)
  const urgentEvents = useMemo(() => {
    return events
      .filter((ev) => {
        if (ev.status === "completed" || ev.status === "accepted") return false;
        const d = daysUntil(ev.targetDate);
        return d <= 14;
      })
      .sort((a, b) => a.targetDate.localeCompare(b.targetDate));
  }, [events]);

  // Filtered list for cards & swimlane
  const filteredEvents = useMemo(() => {
    return events
      .filter((ev) => {
        if (subTab === "milestones" && ev.eventType !== "milestone" && ev.eventType !== "meeting") {
          return false;
        }
        if (
          subTab === "submissions" &&
          ev.eventType !== "submission" &&
          ev.eventType !== "deadline"
        ) {
          return false;
        }
        if (selectedLine !== "__all__" && ev.researchLine.trim() !== selectedLine) {
          return false;
        }
        if (starredOnly && !ev.starred) return false;
        return true;
      })
      .sort((a, b) => {
        // Starred & upcoming first, completed last
        const aDone = a.status === "completed" || a.status === "accepted" ? 1 : 0;
        const bDone = b.status === "completed" || b.status === "accepted" ? 1 : 0;
        if (aDone !== bDone) return aDone - bDone;
        return a.targetDate.localeCompare(b.targetDate);
      });
  }, [events, subTab, selectedLine, starredOnly]);

  const openCreateModal = () => {
    setForm({
      ...createEmptyEventForm(),
      eventType: subTab === "submissions" ? "submission" : "milestone",
      researchLine: selectedLine !== "__all__" ? selectedLine : "",
    });
    setModalOpen(true);
  };

  const openEditModal = (ev: TimelineEvent) => {
    setForm({
      id: ev.id,
      eventType: ev.eventType,
      title: ev.title,
      subtitle: ev.subtitle,
      targetDate: ev.targetDate || todayIsoDate(),
      endDate: ev.endDate ?? "",
      researchLine: ev.researchLine,
      venue: ev.venue,
      tierTagsText: ev.tierTags.join(", "),
      acceptanceRate: ev.acceptanceRate,
      starred: ev.starred,
      status: ev.status,
      progress: ev.progress,
      notes: ev.notes,
    });
    setModalOpen(true);
  };

  const handleToggleStar = async (ev: TimelineEvent, e: React.MouseEvent) => {
    e.stopPropagation();
    const nextStarred = !ev.starred;
    // Optimistic update
    setEvents((prev) =>
      prev.map((item) => (item.id === ev.id ? { ...item, starred: nextStarred } : item)),
    );
    try {
      const updated = await timelineUpsert({
        id: ev.id,
        eventType: ev.eventType,
        title: ev.title,
        subtitle: ev.subtitle,
        targetDate: ev.targetDate,
        endDate: ev.endDate,
        researchLine: ev.researchLine,
        venue: ev.venue,
        tierTags: ev.tierTags,
        acceptanceRate: ev.acceptanceRate,
        starred: nextStarred,
        status: ev.status,
        progress: ev.progress,
        notes: ev.notes,
        linkedIdeaId: ev.linkedIdeaId,
        linkedLabId: ev.linkedLabId,
      });
      setEvents((prev) => prev.map((item) => (item.id === updated.id ? updated : item)));
    } catch (err) {
      toast.error(getErrorMessage(err), tr("更新星标失败", "Failed to update star"));
      void loadEvents(true);
    }
  };

  const handleSaveForm = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!form.title.trim()) {
      toast.warning(tr("请输入节点标题", "Please enter a title"));
      return;
    }
    if (!parseLocalDate(form.targetDate)) {
      toast.warning(tr("请选择有效的目标日期", "Please choose a valid target date"));
      return;
    }
    const tierTags = Array.from(
      new Set(
        form.tierTagsText
          .split(/[,，]+/)
          .map((s) => s.trim())
          .filter(Boolean),
      ),
    );
    setSaving(true);
    try {
      const saved = await timelineUpsert({
        id: form.id,
        eventType: form.eventType,
        title: form.title.trim(),
        subtitle: form.subtitle.trim(),
        targetDate: form.targetDate,
        endDate: form.endDate.trim() || null,
        researchLine: form.researchLine.trim(),
        venue: form.venue.trim(),
        tierTags,
        acceptanceRate: form.acceptanceRate.trim(),
        starred: form.starred,
        status: form.status,
        progress: form.progress,
        notes: form.notes.trim(),
      });
      setEvents((prev) => {
        const exists = prev.some((it) => it.id === saved.id);
        return exists ? prev.map((it) => (it.id === saved.id ? saved : it)) : [saved, ...prev];
      });
      setModalOpen(false);
      toast.success(form.id ? tr("已更新节点", "Event updated") : tr("已新建节点", "Event created"));
    } catch (err) {
      toast.error(getErrorMessage(err), tr("保存节点失败", "Failed to save event"));
    } finally {
      setSaving(false);
    }
  };

  const handleConfirmDelete = async () => {
    if (!deleteTarget) return;
    setDeleting(true);
    try {
      await timelineDelete(deleteTarget.id);
      setEvents((prev) => prev.filter((it) => it.id !== deleteTarget.id));
      setDeleteTarget(null);
      setModalOpen(false);
      toast.success(tr("已删除该时间轴节点", "Event deleted"));
    } catch (err) {
      toast.error(getErrorMessage(err), tr("删除失败", "Delete failed"));
    } finally {
      setDeleting(false);
    }
  };

  return (
    <div className="mx-auto max-w-[1380px] px-6 py-6">
      {/* Header (Ref 4) */}
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1
            className="text-[24px] font-semibold tracking-tight"
            style={{ color: "var(--text-primary)" }}
          >
            {tr("时间轴", "Timeline")}
          </h1>
          <p className="mt-1 text-[12.5px] tabular-nums" style={{ color: "var(--text-muted)" }}>
            {isEn ? (
              <>
                <AnimatedNumber value={metrics.total} /> total · Next 180d:{" "}
                <AnimatedNumber value={metrics.within180} /> · In Progress:{" "}
                <AnimatedNumber value={metrics.inProgress} /> · Completed:{" "}
                <AnimatedNumber value={metrics.completed} />
              </>
            ) : (
              <>
                共 <AnimatedNumber value={metrics.total} /> 个节点 · 未来 180 天{" "}
                <AnimatedNumber value={metrics.within180} /> 个 · 进行中{" "}
                <AnimatedNumber value={metrics.inProgress} /> 个 · 已完成{" "}
                <AnimatedNumber value={metrics.completed} /> 个
              </>
            )}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          {/* Subtabs */}
          <div className="orion-segment">
            {(
              [
                { id: "mine", label: tr("我的规划", "My Plan") },
                { id: "milestones", label: tr("里程碑总览", "Milestones") },
                { id: "submissions", label: tr("投稿与截止日", "Submissions") },
              ] as const
            ).map((tab) => {
              const active = subTab === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  data-ripple="true"
                  onClick={() => setSubTab(tab.id)}
                  className="orion-segment-item relative"
                  style={{
                    color: active ? "var(--text-primary)" : undefined,
                    fontWeight: active ? 500 : undefined,
                  }}
                >
                  {active && (
                    <motion.span
                      layoutId="timeline-subtab"
                      transition={ORION_SPRING_PILL}
                      className="pointer-events-none absolute inset-0 rounded-[6px]"
                      style={{
                        backgroundColor: "var(--bg-elevated)",
                        boxShadow: "0 1px 2px rgba(0, 0, 0, 0.14)",
                      }}
                    />
                  )}
                  <span className="relative z-10">{tab.label}</span>
                </button>
              );
            })}
          </div>

          <button
            type="button"
            onClick={openCreateModal}
            className="orion-btn-primary px-3.5 py-1.5 text-[13px]"
          >
            <Plus className="h-4 w-4" />
            {tr("新建节点", "New Event")}
          </button>
        </div>
      </div>

      {/* Top Card: "Next 180 Days" Interactive Swimlane Timeline (Exact Ref 4) */}
      <section className="orion-card mt-5 p-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-[14.5px] font-semibold" style={{ color: "var(--text-primary)" }}>
              {tr("未来 180 天", "Next 180 Days")}
            </h2>
            {/* Legend Row */}
            <div className="mt-2 flex flex-wrap items-center gap-4 text-[12px]" style={{ color: "var(--text-secondary)" }}>
              <span className="inline-flex items-center gap-1.5">
                <span
                  className="inline-block h-2.5 w-2.5 rounded-[2px]"
                  style={{ backgroundColor: "var(--emerald)" }}
                />
                {tr("实验与课题里程碑", "Research Milestones")}
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span
                  className="inline-block h-2.5 w-2.5 rotate-45 rounded-[1px]"
                  style={{ backgroundColor: "var(--amber)" }}
                />
                {tr("论文撰稿 / 投稿目标", "Paper Submissions")}
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span
                  className="inline-block h-2.5 w-2.5 rounded-full"
                  style={{ backgroundColor: "var(--accent)" }}
                />
                {tr("组会与关键节点", "Meetings & Events")}
              </span>
            </div>
          </div>

          <span className="text-[12px] tabular-nums" style={{ color: "var(--text-muted)" }}>
            {isEn ? (
              <>
                <AnimatedNumber value={metrics.within180} /> events · Click to edit
              </>
            ) : (
              <>
                <AnimatedNumber value={metrics.within180} /> 个节点 · 点击编辑
              </>
            )}
          </span>
        </div>

        <div className="mt-3">
          <Swimlane180Chart events={filteredEvents} onSelectEvent={openEditModal} />
        </div>
      </section>

      {/* Alert Card: "Upcoming & Overdue" (Exact Ref 4 Middle Alert Card) */}
      <section className="orion-card mt-4 p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <AlertTriangle
              className="h-4 w-4"
              style={{ color: urgentEvents.length > 0 ? "var(--amber)" : "var(--emerald)" }}
            />
            <h2 className="text-[14px] font-semibold" style={{ color: "var(--text-primary)" }}>
              {tr("近期关注 / 已逾期", "Upcoming & Overdue")}
            </h2>
          </div>
          <span className="text-[12px] tabular-nums" style={{ color: "var(--text-muted)" }}>
            {urgentEvents.length > 0 ? (
              isEn ? (
                <>
                  <AnimatedNumber value={urgentEvents.length} /> due within 14d or overdue
                </>
              ) : (
                <>
                  <AnimatedNumber value={urgentEvents.length} /> 个节点 14 天内到期或已逾期
                </>
              )
            ) : (
              tr("暂无紧急或逾期节点", "No urgent or overdue events")
            )}
          </span>
        </div>

        {urgentEvents.length > 0 && (
          <div className="mt-3 divide-y divide-[var(--border-subtle)]">
            {urgentEvents.map((ev) => {
              const d = daysUntil(ev.targetDate);
              return (
                <div
                  key={ev.id}
                  className="flex flex-wrap items-center justify-between gap-3 py-2.5"
                >
                  <div className="flex min-w-0 items-center gap-2.5">
                    <span
                      className="truncate text-[13.5px] font-medium"
                      style={{ color: "var(--text-primary)" }}
                    >
                      {ev.title}
                    </span>
                    <Badge variant={d < 0 ? "danger" : "amber"} size="xs" className="tabular-nums">
                      {d < 0
                        ? tr("已逾期 {n} 天", "{n}d overdue", { n: Math.abs(d) })
                        : d === 0
                          ? tr("今日到期", "Due today")
                          : tr("剩 {n} 天", "{n}d left", { n: d })}
                    </Badge>
                    {ev.researchLine && (
                      <span
                        className="hidden text-[12px] sm:inline"
                        style={{ color: "var(--text-muted)" }}
                      >
                        {ev.researchLine}
                      </span>
                    )}
                  </div>

                  <div className="flex items-center gap-3">
                    <span
                      className="tabular-nums text-[12px]"
                      style={{ color: "var(--text-secondary)" }}
                    >
                      {fmtDate(ev.targetDate)} · {tr("进度 {p}%", "{p}% done", { p: ev.progress })}
                    </span>
                    <button
                      type="button"
                      onClick={() => openEditModal(ev)}
                      className="orion-btn-secondary px-2.5 py-1 text-[12px]"
                    >
                      {tr("更新进度", "Update")}
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* Secondary Filter Strip Above Countdown Cards */}
      <div className="mt-5 flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          {researchLines.length > 0 && (
            <div className="orion-segment">
              <button
                type="button"
                data-ripple="true"
                onClick={() => setSelectedLine("__all__")}
                className="orion-segment-item relative"
                style={{
                  color: selectedLine === "__all__" ? "var(--text-primary)" : undefined,
                  fontWeight: selectedLine === "__all__" ? 500 : undefined,
                }}
              >
                {selectedLine === "__all__" && (
                  <motion.span
                    layoutId="timeline-line-tab"
                    transition={ORION_SPRING_PILL}
                    className="pointer-events-none absolute inset-0 rounded-[6px]"
                    style={{
                      backgroundColor: "var(--bg-elevated)",
                      boxShadow: "0 1px 2px rgba(0, 0, 0, 0.14)",
                    }}
                  />
                )}
                <span className="relative z-10">{tr("全部课题", "All Lines")}</span>
              </button>
              {researchLines.map((line) => {
                const active = selectedLine === line;
                return (
                  <button
                    key={line}
                    type="button"
                    data-ripple="true"
                    onClick={() => setSelectedLine(line)}
                    className="orion-segment-item relative"
                    style={{
                      color: active ? "var(--text-primary)" : undefined,
                      fontWeight: active ? 500 : undefined,
                    }}
                  >
                    {active && (
                      <motion.span
                        layoutId="timeline-line-tab"
                        transition={ORION_SPRING_PILL}
                        className="pointer-events-none absolute inset-0 rounded-[6px]"
                        style={{
                          backgroundColor: "var(--bg-elevated)",
                          boxShadow: "0 1px 2px rgba(0, 0, 0, 0.14)",
                        }}
                      />
                    )}
                    <span className="relative z-10">{line}</span>
                  </button>
                );
              })}
            </div>
          )}

          <button
            type="button"
            onClick={() => window.dispatchEvent(new Event("orion:open-research-lines"))}
            className="orion-btn-ghost h-8 px-2.5 text-[12px]"
          >
            <GitBranch className="h-3.5 w-3.5" />
            {tr("管理研究线", "Manage Lines")}
          </button>

          <button
            type="button"
            onClick={() => setStarredOnly((v) => !v)}
            className={cn(
              starredOnly ? "orion-btn-primary" : "orion-btn-secondary",
              "h-8 px-3 text-[12px]",
            )}
          >
            <Star className={cn("h-3.5 w-3.5", starredOnly && "fill-current")} />
            {tr("仅看重点关注", "Starred Only")}
          </button>
        </div>

        <span className="text-[12px] tabular-nums" style={{ color: "var(--text-muted)" }}>
          {isEn ? (
            <>
              Showing <AnimatedNumber value={filteredEvents.length} /> events
            </>
          ) : (
            <>
              显示 <AnimatedNumber value={filteredEvents.length} /> 个节点
            </>
          )}
        </span>
      </div>

      {/* Countdown Cards Grid (Exact Ref 4 4-Col Grid) */}
      <div className="mt-3.5">
        {loading ? (
          <div className="flex items-center justify-center py-14">
            <Loader2 className="h-5 w-5 animate-spin" style={{ color: "var(--accent)" }} />
          </div>
        ) : filteredEvents.length === 0 ? (
          <div className="orion-card">
            <EmptyState
              icon={<CalendarRange className="h-5 w-5" />}
              title={tr("暂无时间轴节点", "No timeline events")}
              action={
                <button
                  type="button"
                  onClick={openCreateModal}
                  className="orion-btn-primary px-3.5 py-1.5 text-[13px]"
                >
                  <Plus className="h-4 w-4" />
                  {tr("新建节点", "New Event")}
                </button>
              }
            />
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-3.5 md:grid-cols-2 xl:grid-cols-4">
            {filteredEvents.map((ev, idx) => {
              const typeMeta = EVENT_TYPE_META[ev.eventType] ?? EVENT_TYPE_META.milestone;
              return (
                <StaggerItem key={ev.id} index={idx}>
                  <article
                    onClick={() => openEditModal(ev)}
                    className="orion-card orion-card-interactive flex h-full cursor-pointer flex-col justify-between p-4"
                  >
                  <div>
                    {/* Top Row: Title + Type Pill + Star Toggle */}
                    <div className="flex items-start justify-between gap-2">
                      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                        <h3
                          className="truncate text-[15px] font-semibold"
                          style={{ color: "var(--text-primary)" }}
                        >
                          {ev.title}
                        </h3>
                        {ev.eventType === "submission" && (
                          <Badge variant="amber" size="xs">
                            ◆ {tr("投稿目标", "Submission")}
                          </Badge>
                        )}
                      </div>

                      <button
                        type="button"
                        onClick={(e) => void handleToggleStar(ev, e)}
                        className="-mr-1 -mt-0.5 rounded p-1 transition-transform hover:scale-110"
                        aria-label={ev.starred ? tr("取消星标", "Unstar") : tr("设为重点关注", "Star event")}
                        title={ev.starred ? tr("取消星标", "Unstar") : tr("设为重点关注", "Star event")}
                      >
                        <CheckBounce checked={ev.starred}>
                          <Star
                            className="h-4 w-4"
                            style={{
                              color: ev.starred ? "var(--amber)" : "var(--text-muted)",
                              fill: ev.starred ? "var(--amber)" : "none",
                            }}
                          />
                        </CheckBounce>
                      </button>
                    </div>

                    {/* Subtitle / Research Line */}
                    <p
                      className="mt-0.5 truncate text-[12px]"
                      style={{ color: "var(--text-muted)" }}
                    >
                      {ev.subtitle || ev.researchLine || (isEn ? typeMeta.label.en : typeMeta.label.zh)}
                    </p>

                    {/* Center Row: Circular Countdown Ring + Date & Venue */}
                    <div className="mt-3.5 flex items-center gap-3.5">
                      <CountdownRing event={ev} />
                      <div className="min-w-0 flex-1 space-y-0.5">
                        <div className="text-[11.5px]" style={{ color: "var(--text-muted)" }}>
                          {isEn ? STATUS_LABELS[ev.status].en : STATUS_LABELS[ev.status].zh} ·{" "}
                          {isEn ? typeMeta.short.en : typeMeta.short.zh}
                        </div>
                        <div
                          className="tabular-nums text-[13.5px] font-semibold"
                          style={{ color: "var(--text-primary)" }}
                        >
                          {fmtDate(ev.targetDate)}
                        </div>
                        <div
                          className="flex items-center gap-1 truncate text-[11.5px]"
                          style={{ color: "var(--text-secondary)" }}
                        >
                          {ev.venue ? (
                            <>
                              <MapPin className="h-3 w-3 shrink-0" />
                              <span className="truncate">{ev.venue}</span>
                            </>
                          ) : (
                            <span className="truncate">
                              {ev.researchLine || tr("未指定期刊/地点", "No venue specified")}
                            </span>
                          )}
                        </div>
                      </div>
                    </div>
                  </div>

                  {/* Bottom Row: Tier Tags + Acceptance Rate / Progress */}
                  <div
                    className="mt-4 flex items-center justify-between gap-2 border-t pt-3"
                    style={{ borderColor: "var(--border-subtle)" }}
                  >
                    <div className="flex min-w-0 flex-wrap items-center gap-1">
                      {ev.tierTags.length > 0 ? (
                        ev.tierTags.slice(0, 3).map((tag, tagIdx) => (
                          <Badge
                            key={tag}
                            variant={tagIdx === 0 ? "accent" : "default"}
                            size="xs"
                          >
                            {tag}
                          </Badge>
                        ))
                      ) : (
                        <Badge variant="default" size="xs">
                          {isEn ? typeMeta.short.en : typeMeta.short.zh}
                        </Badge>
                      )}
                    </div>

                    <span
                      className="shrink-0 tabular-nums text-[12px] font-medium"
                      style={{ color: "var(--text-secondary)" }}
                    >
                      {ev.acceptanceRate ? (
                        tr("录用 {rate}", "Accept {rate}", { rate: ev.acceptanceRate })
                      ) : (
                        <>
                          {tr("进度", "Progress")} <AnimatedNumber value={ev.progress} suffix="%" />
                        </>
                      )}
                    </span>
                  </div>
                  </article>
                </StaggerItem>
              );
            })}
          </div>
        )}
      </div>

      {/* Create / Edit Timeline Event Modal */}
      <Modal
        open={modalOpen}
        onClose={() => setModalOpen(false)}
        size="lg"
        title={form.id ? tr("编辑时间轴节点", "Edit Timeline Event") : tr("新建时间轴节点", "New Timeline Event")}
        footer={
          <div className="flex w-full items-center justify-between">
            <div>
              {form.id && (
                <button
                  type="button"
                  onClick={() => {
                    const target = events.find((it) => it.id === form.id);
                    if (target) setDeleteTarget(target);
                  }}
                  className="orion-btn-danger px-3 py-1.5 text-[12.5px]"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  {tr("删除节点", "Delete")}
                </button>
              )}
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setModalOpen(false)}
                className="orion-btn-secondary px-3.5 py-1.5 text-[13px]"
              >
                {tr("取消", "Cancel")}
              </button>
              <button
                type="button"
                disabled={saving || !form.title.trim()}
                onClick={(e) => void handleSaveForm(e)}
                className="orion-btn-primary px-4 py-1.5 text-[13px]"
              >
                {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                {tr("保存", "Save")}
              </button>
            </div>
          </div>
        }
      >
        <form onSubmit={(e) => void handleSaveForm(e)} className="space-y-4">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div>
              <label
                className="mb-1 block text-[12px] font-medium"
                style={{ color: "var(--text-secondary)" }}
              >
                {tr("节点类型", "Event Type")}
              </label>
              <select
                value={form.eventType}
                onChange={(e) =>
                  setForm({ ...form, eventType: e.target.value as TimelineEventType })
                }
                className="orion-input w-full px-2.5 py-2 text-[13px]"
              >
                <option value="milestone">{tr("实验与课题里程碑", "Research Milestone")}</option>
                <option value="submission">{tr("论文撰稿 / 投稿目标", "Manuscript / Submission")}</option>
                <option value="deadline">{tr("基金 / 会议截止日", "Grant / Conference Deadline")}</option>
                <option value="meeting">{tr("组会与关键节点", "Meeting / Checkpoint")}</option>
              </select>
            </div>

            <div>
              <label
                className="mb-1 block text-[12px] font-medium"
                style={{ color: "var(--text-secondary)" }}
              >
                {tr("目标日期 *", "Target Date *")}
              </label>
              <input
                type="date"
                value={form.targetDate}
                onChange={(e) => setForm({ ...form, targetDate: e.target.value })}
                className="orion-input w-full px-2.5 py-2 text-[13px]"
              />
            </div>

            <div>
              <label
                className="mb-1 block text-[12px] font-medium"
                style={{ color: "var(--text-secondary)" }}
              >
                {tr("当前状态", "Status")}
              </label>
              <select
                value={form.status}
                onChange={(e) => setForm({ ...form, status: e.target.value as TimelineStatus })}
                className="orion-input w-full px-2.5 py-2 text-[13px]"
              >
                {(Object.keys(STATUS_LABELS) as TimelineStatus[]).map((st) => (
                  <option key={st} value={st}>
                    {isEn ? STATUS_LABELS[st].en : STATUS_LABELS[st].zh}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label
                className="mb-1 block text-[12px] font-medium"
                style={{ color: "var(--text-secondary)" }}
              >
                {tr("节点标题 *", "Title *")}
              </label>
              <input
                type="text"
                value={form.title}
                onChange={(e) => setForm({ ...form, title: e.target.value })}
                placeholder={tr(
                  "例如：Nature Communications 初稿投稿 / 动物实验取材",
                  "e.g. Nature Communications submission / Experiment readout",
                )}
                className="orion-input w-full px-3 py-2 text-[13.5px]"
              />
            </div>

            <div>
              <label
                className="mb-1 block text-[12px] font-medium"
                style={{ color: "var(--text-secondary)" }}
              >
                {tr("副标题 / 全称说明", "Subtitle / Details")}
              </label>
              <input
                type="text"
                value={form.subtitle}
                onChange={(e) => setForm({ ...form, subtitle: e.target.value })}
                placeholder={tr(
                  "例如：Full Paper Submission / 第二阶段对照组实验",
                  "e.g. Full Paper Submission / Phase 2 control group experiment",
                )}
                className="orion-input w-full px-3 py-2 text-[13px]"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div>
              <div className="mb-1 flex items-center justify-between">
                <label
                  className="text-[12px] font-medium"
                  style={{ color: "var(--text-secondary)" }}
                >
                  {tr("所属研究线", "Research Line")}
                </label>
                <button
                  type="button"
                  onClick={() => window.dispatchEvent(new Event("orion:open-research-lines"))}
                  className="text-[11px] hover:underline"
                  style={{ color: "var(--accent)" }}
                >
                  {tr("管理", "Manage")}
                </button>
              </div>
              <input
                type="text"
                list="timeline-research-lines"
                value={form.researchLine}
                onChange={(e) => setForm({ ...form, researchLine: e.target.value })}
                placeholder={tr("如 机器学习 / 基因组学", "e.g. Machine Learning / Genomics")}
                className="orion-input w-full px-3 py-1.5 text-[13px]"
              />
              <datalist id="timeline-research-lines">
                {researchLines.map((line) => (
                  <option key={line} value={line} />
                ))}
              </datalist>
            </div>

            <div>
              <label
                className="mb-1 block text-[12px] font-medium"
                style={{ color: "var(--text-secondary)" }}
              >
                {tr("目标期刊 / 会议 / 地点", "Journal / Venue / Location")}
              </label>
              <input
                type="text"
                value={form.venue}
                onChange={(e) => setForm({ ...form, venue: e.target.value })}
                placeholder={tr("如 Nature / NeurIPS / 实验室会议室", "e.g. Nature / NeurIPS / Lab room")}
                className="orion-input w-full px-3 py-1.5 text-[13px]"
              />
            </div>

            <div>
              <label
                className="mb-1 block text-[12px] font-medium"
                style={{ color: "var(--text-secondary)" }}
              >
                {tr("录用率（可选）", "Acceptance Rate (optional)")}
              </label>
              <input
                type="text"
                value={form.acceptanceRate}
                onChange={(e) => setForm({ ...form, acceptanceRate: e.target.value })}
                placeholder={tr("如 18%", "e.g. 18%")}
                className="orion-input w-full px-3 py-1.5 text-[13px]"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label
                className="mb-1 block text-[12px] font-medium"
                style={{ color: "var(--text-secondary)" }}
              >
                {tr("分级 / 标签（逗号分隔）", "Tier / Tags (comma-separated)")}
              </label>
              <input
                type="text"
                value={form.tierTagsText}
                onChange={(e) => setForm({ ...form, tierTagsText: e.target.value })}
                placeholder={tr("如 Q1, IF 20.3, 中科院一区", "e.g. Q1, IF 20.3, Top Tier")}
                className="orion-input w-full px-3 py-1.5 text-[13px]"
              />
            </div>

            <div>
              <div className="mb-1 flex items-center justify-between text-[12px]">
                <span className="font-medium" style={{ color: "var(--text-secondary)" }}>
                  {tr("完成进度", "Progress")}
                </span>
                <span className="tabular-nums font-semibold" style={{ color: "var(--accent)" }}>
                  {form.progress}%
                </span>
              </div>
              <input
                type="range"
                min={0}
                max={100}
                step={5}
                value={form.progress}
                onChange={(e) => setForm({ ...form, progress: Number(e.target.value) })}
                className="mt-1.5 w-full accent-[var(--accent)]"
              />
            </div>
          </div>

          <div>
            <label
              className="mb-1 block text-[12px] font-medium"
              style={{ color: "var(--text-secondary)" }}
            >
              {tr("备注 / 关键依赖项", "Notes & Dependencies")}
            </label>
            <textarea
              rows={3}
              value={form.notes}
              onChange={(e) => setForm({ ...form, notes: e.target.value })}
              placeholder={tr(
                "记录审稿意见要点、实验前置条件或协作分工...",
                "Reviewer feedback, prerequisites, or collaborator tasks...",
              )}
              className="orion-input w-full px-3 py-2 text-[13px] leading-relaxed"
            />
          </div>

          <label
            className="inline-flex cursor-pointer items-center gap-2 text-[12.5px]"
            style={{ color: "var(--text-secondary)" }}
          >
            <input
              type="checkbox"
              checked={form.starred}
              onChange={(e) => setForm({ ...form, starred: e.target.checked })}
            />
            {tr("标记为重点关注（星标）", "Mark as starred")}
          </label>
        </form>
      </Modal>

      <ConfirmDialog
        open={Boolean(deleteTarget)}
        onClose={() => setDeleteTarget(null)}
        onConfirm={() => void handleConfirmDelete()}
        loading={deleting}
        title={tr("删除时间轴节点", "Delete Timeline Event")}
        description={tr(
          "确定删除「{title}」？此操作不可撤销。",
          "Delete \"{title}\"? This cannot be undone.",
          { title: deleteTarget?.title ?? "" },
        )}
        confirmText={tr("确认删除", "Delete")}
        cancelText={tr("取消", "Cancel")}
      />
    </div>
  );
}
