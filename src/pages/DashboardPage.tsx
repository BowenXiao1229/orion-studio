import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { EChartsOption } from "echarts";
import {
  AlertCircle,
  ArrowRight,
  BookOpen,
  CalendarClock,
  Check,
  CheckCircle2,
  Copy,
  Edit3,
  FlaskConical,
  GitBranch,
  Globe,
  Lightbulb,
  Loader2,
  LogIn,
  Radar,
  RefreshCw,
  Send,
  Sparkles,
  Square,
  Terminal,
  UploadCloud,
  X,
} from "lucide-react";
import type {
  AiProviderStatus,
  AppLocale,
  AppSettings,
  CodexUsage,
  DashboardOverview,
  LabLogStatus,
  ResearchTopic,
  TimelineEventType,
  ZoteroStatus,
} from "../types/orion";
import {
  aiGetStatus,
  codexCancel,
  codexQuickPrompt,
  dashboardGetOverview,
  ideaCreate,
  isTauriRuntime,
  listenCodexDone,
  listenCodexError,
  listenCodexEvent,
  settingsGetAll,
  settingsUpdate,
  topicList,
  zoteroGetStatus,
} from "../lib/tauri";
import {
  Badge,
  EChartBox,
  EmptyState,
  MarkdownView,
  Modal,
  type PageProps,
  cn,
  daysUntil,
  getChartThemePalette,
  getErrorMessage,
} from "../components/SharedUi";
import type { ContrastPreference } from "../components/ThemeContext";
import { AiModelSelector } from "../components/AiModelSelector";
import { CodexLoginPanel } from "../components/CodexLoginPanel";
import { PaperDateText } from "../components/scholars/ScholarPaperCard";
import { useI18n } from "../components/I18nContext";
import {
  AnimatedNumber,
  AnimatedProgressBar,
  PulseDot,
  RevealBox,
  StaggerGrid,
  StaggerItem,
} from "../components/Motion";
import { useToast } from "../components/ToastContext";

function formatTodayLabel(locale: AppLocale): string {
  const now = new Date();
  if (locale === "en") {
    const dateStr = new Intl.DateTimeFormat("en-US", {
      month: "short",
      day: "numeric",
      year: "numeric",
    }).format(now);
    const weekday = new Intl.DateTimeFormat("en-US", { weekday: "short" }).format(now);
    return `${dateStr} · ${weekday}`;
  }
  const weekdays = ["星期日", "星期一", "星期二", "星期三", "星期四", "星期五", "星期六"];
  return `${now.getFullYear()}年${now.getMonth() + 1}月${now.getDate()}日 · ${weekdays[now.getDay()]}`;
}

const LOG_STATUS_META: Record<
  LabLogStatus,
  { zh: string; en: string; variant: "accent" | "emerald" | "danger" | "amber" | "muted" }
> = {
  planned: { zh: "待开始", en: "Planned", variant: "muted" },
  running: { zh: "进行中", en: "Running", variant: "accent" },
  completed: { zh: "已完成", en: "Completed", variant: "emerald" },
  failed: { zh: "异常", en: "Failed", variant: "danger" },
  archived: { zh: "已归档", en: "Archived", variant: "muted" },
};

const EVENT_TYPE_COLOR: Record<TimelineEventType, string> = {
  milestone: "var(--emerald)",
  submission: "var(--amber)",
  deadline: "var(--amber)",
  meeting: "var(--accent)",
};

const EVENT_TYPE_LABEL: Record<TimelineEventType, { zh: string; en: string }> = {
  milestone: { zh: "里程碑", en: "Milestone" },
  submission: { zh: "投稿目标", en: "Submission" },
  deadline: { zh: "截止日", en: "Deadline" },
  meeting: { zh: "组会节点", en: "Meeting" },
};

export default function DashboardPage({ onNavigate }: PageProps) {
  const toast = useToast();
  const { tr, locale, isEn, fmtDate } = useI18n();
  const trRef = useRef(tr);
  trRef.current = tr;

  const inlineInputRef = useRef<HTMLInputElement | null>(null);

  const [overview, setOverview] = useState<DashboardOverview | null>(null);
  const [topics, setTopics] = useState<ResearchTopic[]>([]);
  const [zoteroStatus, setZoteroStatus] = useState<ZoteroStatus | null>(null);
  const [aiStatus, setAiStatus] = useState<AiProviderStatus | null>(null);
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [activeModel, setActiveModel] = useState<string>("");
  const [quickLoginOpen, setQuickLoginOpen] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  // Quick inline profile editor
  const [editingProfile, setEditingProfile] = useState(false);
  const [nameDraft, setNameDraft] = useState("");
  const [affiliationDraft, setAffiliationDraft] = useState("");
  const [savingProfile, setSavingProfile] = useState(false);

  // Inline quick idea form
  const [quickText, setQuickText] = useState("");
  const [quickLine, setQuickLine] = useState("");
  const [quickSaving, setQuickSaving] = useState(false);

  // Research Briefing streaming state
  const [briefRunning, setBriefRunning] = useState(false);
  const [briefRunId, setBriefRunId] = useState<string | null>(null);
  const [briefSessionKey, setBriefSessionKey] = useState<string | null>(null);
  const [briefStatusText, setBriefStatusText] = useState<string>("");
  const [briefMarkdown, setBriefMarkdown] = useState<string>("");
  const [briefUsage, setBriefUsage] = useState<CodexUsage | null>(null);
  const [briefError, setBriefError] = useState<string | null>(null);

  const briefRunIdRef = useRef<string | null>(null);
  const briefSessionKeyRef = useRef<string | null>(null);

  const loadAll = useCallback(async (silent = false) => {
    if (!isTauriRuntime()) {
      setLoading(false);
      setLoadError(
        trRef.current(
          "当前处于浏览器预览模式，请通过 Orion Studio 桌面端运行以加载本地数据。",
          "Browser preview mode. Run the Orion Studio desktop app to load local data.",
        ),
      );
      return;
    }
    if (!silent) setLoading(true);
    setLoadError(null);
    const [ovRes, zotRes, aiRes, setRes, topRes] = await Promise.allSettled([
      dashboardGetOverview(),
      zoteroGetStatus(),
      aiGetStatus(),
      settingsGetAll(),
      topicList(),
    ]);
    if (ovRes.status === "fulfilled") {
      setOverview(ovRes.value);
    } else {
      setLoadError(getErrorMessage(ovRes.reason));
    }
    if (zotRes.status === "fulfilled") {
      setZoteroStatus(zotRes.value);
    }
    if (aiRes.status === "fulfilled") {
      setAiStatus(aiRes.value);
      setActiveModel(aiRes.value.activeModel || "");
    }
    if (setRes.status === "fulfilled") {
      setSettings(setRes.value);
      if (aiRes.status !== "fulfilled") {
        const fallbackModel =
          setRes.value.aiProviderMode === "custom_api"
            ? setRes.value.customApiModel
            : setRes.value.aiProviderMode === "antigravity_cli"
              ? setRes.value.agyModel
              : setRes.value.codexModel;
        setActiveModel(fallbackModel || "");
      }
    }
    if (topRes.status === "fulfilled") {
      setTopics(topRes.value);
    }
    setLoading(false);
  }, []);

  useEffect(() => {
    void loadAll();
    const onRefresh = () => void loadAll(true);
    window.addEventListener("orion:idea-created", onRefresh);
    window.addEventListener("orion:settings-updated", onRefresh);
    window.addEventListener("orion:ai-updated", onRefresh);
    window.addEventListener("orion:research-lines-updated", onRefresh);
    window.addEventListener("orion:papers-updated", onRefresh);
    return () => {
      window.removeEventListener("orion:idea-created", onRefresh);
      window.removeEventListener("orion:settings-updated", onRefresh);
      window.removeEventListener("orion:ai-updated", onRefresh);
      window.removeEventListener("orion:research-lines-updated", onRefresh);
      window.removeEventListener("orion:papers-updated", onRefresh);
    };
  }, [loadAll]);

  // AI event streaming subscription for the dashboard briefing
  useEffect(() => {
    let unlistenEvent: (() => void) | undefined;
    let unlistenDone: (() => void) | undefined;
    let unlistenError: (() => void) | undefined;
    let disposed = false;

    const matchesActiveRun = (runId: string, sessionKey: string) => {
      if (briefRunIdRef.current && runId === briefRunIdRef.current) return true;
      if (briefSessionKeyRef.current && sessionKey === briefSessionKeyRef.current) return true;
      return false;
    };

    Promise.all([
      listenCodexEvent((ev) => {
        if (!matchesActiveRun(ev.runId, ev.sessionKey)) return;
        const t = trRef.current;
        if (ev.kind === "status" && ev.status) {
          setBriefStatusText(ev.status);
        } else if (ev.kind === "thinking") {
          setBriefStatusText(
            ev.text
              ? t("思考：{text}", "Thinking: {text}", { text: ev.text.slice(0, 60) })
              : t("AI 正在分析进展...", "AI is analyzing your progress..."),
          );
        } else if (ev.kind === "tool_start") {
          setBriefStatusText(
            t("调用工具：{tool}...", "Running tool: {tool}...", {
              tool: ev.toolName || t("检索", "search"),
            }),
          );
        } else if (ev.kind === "tool_end") {
          setBriefStatusText(
            t("工具调用完成，正在汇总简报...", "Tool complete. Summarizing briefing..."),
          );
        } else if (ev.kind === "message_delta" && ev.text) {
          setBriefMarkdown((prev) => prev + ev.text);
        } else if (ev.kind === "message" && ev.text) {
          setBriefMarkdown(ev.text);
        } else if (ev.kind === "usage" && ev.usage) {
          setBriefUsage(ev.usage);
        }
      }),
      listenCodexDone((payload) => {
        if (!matchesActiveRun(payload.runId, payload.sessionKey)) return;
        if (payload.finalText) {
          setBriefMarkdown(payload.finalText);
        }
        if (payload.usage) {
          setBriefUsage(payload.usage);
        }
        setBriefRunning(false);
        setBriefStatusText(
          trRef.current("已完成（{sec}s）", "Done ({sec}s)", {
            sec: (payload.durationMs / 1000).toFixed(1),
          }),
        );
        setBriefRunId(null);
        briefRunIdRef.current = null;
      }),
      listenCodexError((payload) => {
        if (!matchesActiveRun(payload.runId, payload.sessionKey)) return;
        setBriefRunning(false);
        setBriefRunId(null);
        briefRunIdRef.current = null;
        if (payload.cancelled) {
          setBriefStatusText(trRef.current("已停止生成", "Generation stopped"));
        } else {
          setBriefError(
            payload.message || trRef.current("简报生成失败", "Failed to generate briefing"),
          );
          setBriefStatusText("");
        }
      }),
    ]).then(([u1, u2, u3]) => {
      if (disposed) {
        u1();
        u2();
        u3();
      } else {
        unlistenEvent = u1;
        unlistenDone = u2;
        unlistenError = u3;
      }
    });

    return () => {
      disposed = true;
      unlistenEvent?.();
      unlistenDone?.();
      unlistenError?.();
    };
  }, []);

  const openProfileEdit = () => {
    setNameDraft(settings?.userName || "");
    setAffiliationDraft(settings?.userAffiliation || "");
    setEditingProfile(true);
  };

  const handleSaveProfileInline = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!isTauriRuntime()) {
      setEditingProfile(false);
      return;
    }
    setSavingProfile(true);
    try {
      const next = await settingsUpdate({
        user_name: nameDraft.trim(),
        user_affiliation: affiliationDraft.trim(),
      });
      setSettings(next);
      setEditingProfile(false);
      window.dispatchEvent(new Event("orion:settings-updated"));
      toast.success(tr("已更新个人署名", "Profile updated"));
    } catch (err) {
      toast.error(getErrorMessage(err), tr("更新失败", "Update failed"));
    } finally {
      setSavingProfile(false);
    }
  };

  const handleInlineIdeaSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = quickText.trim();
    if (!trimmed) return;
    setQuickSaving(true);
    try {
      const created = await ideaCreate({
        title: trimmed,
        researchLine: quickLine.trim(),
        status: "inbox",
        priority: "medium",
        source: tr("总看板快记", "Dashboard Quick Capture"),
      });
      setQuickText("");
      toast.success(tr("已存入 Idea 灵感库", "Saved to Ideas"));
      window.dispatchEvent(new CustomEvent("orion:idea-created", { detail: created }));
      void loadAll(true);
    } catch (err) {
      toast.error(getErrorMessage(err), tr("保存失败", "Save failed"));
    } finally {
      setQuickSaving(false);
    }
  };

  const handleGenerateBrief = async () => {
    if (!isTauriRuntime()) {
      toast.warning(tr("请在桌面端运行以调用 AI 引擎", "Run the desktop app to use the AI engine"));
      return;
    }
    const sessionKey = `dashboard:brief:${Date.now()}`;
    setBriefSessionKey(sessionKey);
    briefSessionKeyRef.current = sessionKey;
    setBriefMarkdown("");
    setBriefError(null);
    setBriefUsage(null);
    setBriefStatusText(
      activeModel
        ? tr("正在调用 {model} 生成简报...", "Generating briefing with {model}...", {
            model: activeModel,
          })
        : tr("正在启动 AI 引擎...", "Starting AI engine..."),
    );
    setBriefRunning(true);

    const deadlinesSummary =
      overview && overview.upcomingDeadlines.length > 0
        ? overview.upcomingDeadlines
            .slice(0, 6)
            .map((ev) => {
              const typeLabel = EVENT_TYPE_LABEL[ev.eventType]?.[isEn ? "en" : "zh"] ?? ev.eventType;
              return isEn
                ? `- [${typeLabel}] ${ev.title} (${ev.targetDate}, ${daysUntil(ev.targetDate)}d left, ${ev.progress}% done)`
                : `- [${typeLabel}] ${ev.title}（${ev.targetDate}，距今 ${daysUntil(ev.targetDate)} 天，进度 ${ev.progress}%）`;
            })
            .join("\n")
        : tr("（暂无近期 30 天节点）", "(No deadlines in the next 30 days)");

    const papersSummary =
      overview && overview.recentPapers.length > 0
        ? overview.recentPapers
            .slice(0, 5)
            .map((p) =>
              isEn
                ? `- ${p.title} (${p.venue || "Preprint"} ${p.year ?? ""}, match ${p.relevanceScore}%, topics: ${p.matchedTopics.join("/") || "General"})`
                : `- ${p.title}（${p.venue || "预印本"} ${p.year ?? ""}，相关度 ${p.relevanceScore}%，匹配：${p.matchedTopics.join("/") || "综合"}）`,
            )
            .join("\n")
        : tr("（暂无近期论文）", "(No recent papers)");

    const logsSummary =
      overview && overview.recentLogs.length > 0
        ? overview.recentLogs
            .slice(0, 4)
            .map((l) => {
              const stLabel = LOG_STATUS_META[l.status]?.[isEn ? "en" : "zh"] ?? l.status;
              return isEn
                ? `- ${l.date} ${l.title} (status: ${stLabel})`
                : `- ${l.date} ${l.title}（状态：${stLabel}）`;
            })
            .join("\n")
        : tr("（暂无近期实验记录）", "(No recent lab logs)");

    const ownerTrimmed = settings?.userName?.trim() || "";
    const prompt = isEn
      ? `You are my research assistant in Orion Studio${ownerTrimmed ? ` (for ${ownerTrimmed})` : ""}. Based on today's workspace snapshot below, write a concise, actionable "Daily Research Briefing" in English Markdown with 3 sections: 1. Urgent Milestones & Next Steps; 2. Priority Papers to Read & Angles; 3. Top 3 Actions Today. Keep it under 220 words with no filler:

- Tracked scholars: ${overview?.scholarCount ?? 0}, unread papers: ${overview?.unreadPaperCount ?? 0}
- Inbox ideas: ${overview?.ideaInboxCount ?? 0} / ${overview?.ideaTotalCount ?? 0} total
- Active lab SOPs: ${overview?.activeSopCount ?? 0}, Zotero pending writes: ${overview?.zoteroPendingWritesCount ?? 0}

[Next 30 Days Milestones]
${deadlinesSummary}

[Recent Topic-Relevant Papers]
${papersSummary}

[Recent Lab Logs]
${logsSummary}`
      : `你是我的科研助理（Orion Studio${ownerTrimmed ? `（服务对象：${ownerTrimmed}）` : ""}）。请根据以下今日科研工作台实时快照，用简体中文输出一份精炼、可直接执行的「今日科研简报」（使用 Markdown，分 3 个小节：1. 紧急节点与推进建议；2. 值得优先精读的文献与切入点；3. 今日行动清单 Top 3，总字数控制在 350 字以内，不要客套话）：

- 追踪学者数：${overview?.scholarCount ?? 0}，未读新论文：${overview?.unreadPaperCount ?? 0}
- 待处理 Idea：${overview?.ideaInboxCount ?? 0} / 总计 ${overview?.ideaTotalCount ?? 0}
- 活跃实验 SOP：${overview?.activeSopCount ?? 0}，Zotero 待同步回写：${overview?.zoteroPendingWritesCount ?? 0}

【未来 30 天关键节点】
${deadlinesSummary}

【近期触及课题文献】
${papersSummary}

【最近实验记录】
${logsSummary}`;

    try {
      const handle = await codexQuickPrompt({
        sessionKey,
        prompt,
        useMcp: false,
        model: activeModel || null,
        reasoningEffort: "medium",
      });
      setBriefRunId(handle.runId);
      briefRunIdRef.current = handle.runId;
      setBriefStatusText(tr("正在生成简报...", "Generating briefing..."));
    } catch (err) {
      setBriefRunning(false);
      setBriefError(getErrorMessage(err));
      setBriefStatusText("");
    }
  };

  const handleCancelBrief = async () => {
    if (!briefRunId) return;
    try {
      await codexCancel(briefRunId);
    } catch (err) {
      toast.error(getErrorMessage(err), tr("取消失败", "Cancel failed"));
    }
  };

  // Nearest upcoming deadline for KPI #4
  const nearestDeadline = useMemo(() => {
    if (!overview || overview.upcomingDeadlines.length === 0) return null;
    const sorted = [...overview.upcomingDeadlines].sort((a, b) =>
      a.targetDate.localeCompare(b.targetDate),
    );
    return sorted[0];
  }, [overview]);

  const nearestDays = nearestDeadline ? daysUntil(nearestDeadline.targetDate) : null;

  // ECharts option for Research Line distribution
  const researchLineChartOption = useCallback(
    (theme: "dark" | "light", contrast: ContrastPreference = "default"): EChartsOption => {
      const stats = overview?.researchLineStats ?? [];
      const palette = getChartThemePalette(theme, contrast);
      const textColor = palette.textSecondary;
      const splitColor = palette.splitLine;
      const tooltipBg = palette.tooltipBg;
      const tooltipBorder = palette.tooltipBorder;
      const tooltipText = palette.tooltipText;

      return {
        backgroundColor: "transparent",
        animationDuration: 650,
        animationEasing: "cubicOut",
        tooltip: {
          trigger: "axis",
          axisPointer: { type: "shadow" },
          backgroundColor: tooltipBg,
          borderColor: tooltipBorder,
          textStyle: { color: tooltipText, fontSize: 12 },
        },
        legend: {
          top: 0,
          right: 0,
          itemWidth: 10,
          itemHeight: 10,
          textStyle: { color: textColor, fontSize: 11 },
        },
        grid: { left: 8, right: 16, top: 28, bottom: 4, containLabel: true },
        xAxis: {
          type: "value",
          minInterval: 1,
          axisLabel: { color: textColor, fontSize: 11 },
          splitLine: { lineStyle: { color: splitColor, type: "dashed" } },
        },
        yAxis: {
          type: "category",
          data: stats.map((s) => s.name || tr("未分类", "Uncategorized")),
          axisLabel: {
            color: textColor,
            fontSize: 11.5,
            width: 110,
            overflow: "truncate",
          },
          axisLine: { lineStyle: { color: splitColor } },
          axisTick: { show: false },
        },
        series: [
          {
            name: tr("Idea", "Ideas"),
            type: "bar",
            stack: "total",
            barMaxWidth: 16,
            itemStyle: { color: palette.accent, borderRadius: [0, 0, 0, 0] },
            data: stats.map((s) => s.ideas),
          },
          {
            name: tr("时间节点", "Timeline"),
            type: "bar",
            stack: "total",
            barMaxWidth: 16,
            itemStyle: { color: palette.amber },
            data: stats.map((s) => s.events),
          },
          {
            name: tr("实验记录", "Lab Logs"),
            type: "bar",
            stack: "total",
            barMaxWidth: 16,
            itemStyle: { color: palette.emerald, borderRadius: [0, 4, 4, 0] },
            data: stats.map((s) => s.logs),
          },
        ],
      };
    },
    [overview?.researchLineStats, locale, tr],
  );

  const pendingWritesCount =
    zoteroStatus?.pendingWritesCount ?? overview?.zoteroPendingWritesCount ?? 0;

  const trimmedName = settings?.userName?.trim() || "";
  const trimmedAffiliation = settings?.userAffiliation?.trim() || "";
  const headerTitle = trimmedName || "Orion Studio";

  return (
    <div className="mx-auto max-w-[1400px] px-6 py-6">
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0">
          {editingProfile ? (
            <form
              onSubmit={(e) => void handleSaveProfileInline(e)}
              className="flex flex-wrap items-center gap-2"
            >
              <input
                type="text"
                value={nameDraft}
                onChange={(e) => setNameDraft(e.target.value)}
                placeholder={tr("输入您的名字或称呼...", "Your name...")}
                autoFocus
                className="orion-input h-8 w-44 px-2.5 text-[13px] font-medium"
              />
              <input
                type="text"
                value={affiliationDraft}
                onChange={(e) => setAffiliationDraft(e.target.value)}
                placeholder={tr("所属机构 / 课题组（可选）", "Affiliation / Lab (optional)")}
                className="orion-input h-8 w-52 px-2.5 text-[12.5px]"
              />
              <button
                type="submit"
                disabled={savingProfile}
                className="orion-btn-primary h-8 px-2.5 text-[12px]"
              >
                {savingProfile ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Check className="h-3.5 w-3.5" />
                )}
                {tr("保存", "Save")}
              </button>
              <button
                type="button"
                onClick={() => setEditingProfile(false)}
                aria-label={tr("取消", "Cancel")}
                className="orion-btn-ghost h-8 px-2 text-[12px]"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </form>
          ) : (
            <div className="flex flex-wrap items-center gap-2">
              <h1
                className="text-[22px] font-semibold tracking-tight"
                style={{ color: "var(--text-primary)" }}
              >
                {headerTitle}
              </h1>
              <button
                type="button"
                onClick={openProfileEdit}
                title={
                  trimmedName
                    ? tr("修改用户名与机构", "Edit name & affiliation")
                    : tr("设置您的用户名", "Set your name")
                }
                className="orion-btn-ghost inline-flex h-7 items-center gap-1 rounded-md px-1.5 text-[11.5px]"
              >
                <Edit3 className="h-3.5 w-3.5" />
                {!trimmedName && <span>{tr("自定义署名", "Set Profile")}</span>}
              </button>
              {trimmedAffiliation && (
                <Badge variant="muted" size="xs">
                  {trimmedAffiliation}
                </Badge>
              )}
              <span className="text-[12.5px]" style={{ color: "var(--text-muted)" }}>
                {formatTodayLabel(locale)}
              </span>
            </div>
          )}

          {/* Live Zotero + AI Status Pills + Direct Model Switcher */}
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <Badge
              variant={
                zoteroStatus?.dbExists
                  ? pendingWritesCount > 0
                    ? "amber"
                    : "emerald"
                  : "muted"
              }
              size="sm"
              dot
              onClick={() =>
                zoteroStatus?.dbExists
                  ? onNavigate("zotero")
                  : onNavigate("settings", { settingsCategory: "zotero" })
              }
              title={tr("点击进入 Zotero 伴读或检查配置", "Open Zotero Reader or check settings")}
            >
              {zoteroStatus ? (
                zoteroStatus.dbExists ? (
                  isEn ? (
                    <>
                      Zotero · <AnimatedNumber value={zoteroStatus.totalItems} /> items
                      {zoteroStatus.zoteroRunning ? " (Running)" : ""}
                    </>
                  ) : (
                    <>
                      Zotero 已连接 · <AnimatedNumber value={zoteroStatus.totalItems} /> 篇
                      {zoteroStatus.zoteroRunning ? "（运行中）" : ""}
                    </>
                  )
                ) : (
                  tr("Zotero 数据库未就绪", "Zotero DB not ready")
                )
              ) : (
                tr("正在检测 Zotero...", "Checking Zotero...")
              )}
            </Badge>

            {pendingWritesCount > 0 && (
              <Badge
                variant="amber"
                size="sm"
                onClick={() => onNavigate("settings", { settingsCategory: "zotero" })}
                title={tr(
                  "点击前往设置页一键同步回写 Zotero",
                  "Open Settings to sync pending Zotero writes",
                )}
              >
                <UploadCloud className="h-3 w-3" />
                {tr("Zotero 待同步回写", "Zotero pending writes")}{" "}
                <AnimatedNumber value={pendingWritesCount} />
              </Badge>
            )}

            {aiStatus ? (
              aiStatus.activeProvider === "custom_api" ? (
                <Badge
                  variant={aiStatus.ready ? "emerald" : "amber"}
                  size="sm"
                  dot
                  onClick={() => onNavigate("settings", { settingsCategory: "ai" })}
                  title={
                    aiStatus.summary ||
                    tr(
                      "点击前往设置中心配置自定义 OpenAI 兼容 API",
                      "Open Settings to configure custom OpenAI-compatible API",
                    )
                  }
                >
                  <Globe className="h-3 w-3" />
                  {aiStatus.ready
                    ? tr("自定义 API · {model}", "Custom API · {model}", {
                        model: aiStatus.activeModel || tr("已就绪", "Ready"),
                      })
                    : tr("自定义 API 待配置 · 点击设置", "Custom API not set · Configure")}
                </Badge>
              ) : aiStatus.activeProvider === "antigravity_cli" ? (
                <Badge
                  variant={aiStatus.ready ? "emerald" : "amber"}
                  size="sm"
                  dot
                  onClick={() => onNavigate("settings", { settingsCategory: "ai" })}
                  title={
                    aiStatus.summary ||
                    tr(
                      "点击前往设置中心管理 Antigravity CLI (Google 登录)",
                      "Open Settings to manage Antigravity CLI (Google Sign-In)",
                    )
                  }
                >
                  <Sparkles className="h-3 w-3" />
                  {aiStatus.ready
                    ? tr("Gemini 已就绪 (Google)", "Gemini Ready (Google)")
                    : aiStatus.agy?.binaryExists
                      ? tr("Gemini 未登录 · 点击设置", "Gemini not signed in · Setup")
                      : tr("未安装 agy · 点击配置", "agy not installed · Setup")}
                </Badge>
              ) : (
                <Badge
                  variant={aiStatus.ready ? "emerald" : "danger"}
                  size="sm"
                  dot
                  onClick={() => {
                    if (aiStatus.ready) {
                      onNavigate("settings", { settingsCategory: "ai" });
                    } else {
                      setQuickLoginOpen(true);
                    }
                  }}
                  title={
                    aiStatus.ready
                      ? aiStatus.summary || tr("点击管理 GPT / Codex 设置", "Manage GPT / Codex settings")
                      : tr(
                          "{summary}（点击立即登录或切换自定义 API）",
                          "{summary} (Click to sign in or switch to Custom API)",
                          { summary: aiStatus.summary || tr("未登录", "Not signed in") },
                        )
                  }
                >
                  {aiStatus.ready ? (
                    <Terminal className="h-3 w-3" />
                  ) : (
                    <LogIn className="h-3 w-3" />
                  )}
                  {aiStatus.ready
                    ? `${tr("GPT / Codex 已就绪", "GPT / Codex Ready")}${aiStatus.codex.authMode === "chatgpt" ? " (ChatGPT)" : ""}`
                    : aiStatus.codex.binaryExists
                      ? tr("GPT 未登录 · 点击登录", "GPT not signed in · Sign in")
                      : tr("未安装 Codex · 点击配置", "Codex not installed · Setup")}
                </Badge>
              )
            ) : (
              <Badge
                variant="muted"
                size="sm"
                dot
                onClick={() => onNavigate("settings", { settingsCategory: "ai" })}
              >
                <Terminal className="h-3 w-3" />
                {tr("正在检测 AI 引擎...", "Checking AI engine...")}
              </Badge>
            )}

            <Badge
              variant="accent"
              size="sm"
              onClick={() => window.dispatchEvent(new Event("orion:open-research-lines"))}
              title={tr("管理研究线与课题关键词", "Manage research lines & keywords")}
            >
              <GitBranch className="h-3 w-3" />
              {isEn ? (
                <>
                  Research Lines · <AnimatedNumber value={topics.length} />
                </>
              ) : (
                <>
                  研究线 <AnimatedNumber value={topics.length} /> 条
                </>
              )}
            </Badge>

            <AiModelSelector
              variant="inline"
              value={activeModel || aiStatus?.activeModel || ""}
              onChange={(model) => {
                setActiveModel(model);
                toast.info(
                  tr("已切换默认模型为 {model}", "Default model set to {model}", { model }),
                );
              }}
              persistSelection
              onOpenSettings={() => onNavigate("settings", { settingsCategory: "ai" })}
            />
          </div>
        </div>

        {/* Quick Action Buttons */}
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => inlineInputRef.current?.focus()}
            className="orion-btn-secondary px-3 py-1.5 text-[12.5px]"
          >
            <Lightbulb className="h-3.5 w-3.5" />
            {tr("快速记 Idea", "Quick Idea")}
          </button>
          <button
            type="button"
            onClick={() => onNavigate("zotero")}
            className="orion-btn-secondary px-3 py-1.5 text-[12.5px]"
          >
            <BookOpen className="h-3.5 w-3.5" />
            {tr("打开 Zotero 伴读", "Zotero Reader")}
          </button>
          <button
            type="button"
            onClick={() => void handleGenerateBrief()}
            disabled={briefRunning}
            className="orion-btn-primary px-3.5 py-1.5 text-[12.5px]"
          >
            {briefRunning ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Sparkles className="h-3.5 w-3.5" />
            )}
            {tr("科研简报", "Briefing")}
          </button>
          <button
            type="button"
            onClick={() => void loadAll()}
            className="orion-btn-ghost p-2"
            title={tr("刷新总看板", "Refresh Dashboard")}
            aria-label={tr("刷新总看板", "Refresh Dashboard")}
          >
            <RefreshCw className={cn("h-4 w-4", loading && "animate-spin")} />
          </button>
        </div>
      </div>

      {loadError && (
        <div
          className="mt-4 flex items-center gap-2.5 rounded-xl px-4 py-3 text-[13px]"
          style={{
            backgroundColor: "var(--amber-soft)",
            border: "1px solid var(--amber-border)",
            color: "var(--amber)",
          }}
        >
          <AlertCircle className="h-4 w-4 shrink-0" />
          <span>{loadError}</span>
        </div>
      )}

      {/* Top 5 KPI Cards */}
      <StaggerGrid className="mt-5 grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
        {/* KPI 1: Tracked Scholars */}
        <StaggerItem>
          <button
            type="button"
            data-ripple="true"
            onClick={() => onNavigate("scholars")}
            className="orion-card orion-card-interactive flex h-full w-full flex-col items-start p-4 text-left"
          >
            <div className="flex w-full items-center justify-between">
              <span
                className="tabular-nums text-[28px] font-bold leading-none tracking-tight"
                style={{ color: "var(--text-primary)" }}
              >
                {overview ? <AnimatedNumber value={overview.scholarCount} /> : "—"}
              </span>
              <Radar className="h-4 w-4" style={{ color: "var(--text-muted)" }} />
            </div>
            <div className="mt-2.5 text-[13px] font-medium" style={{ color: "var(--text-primary)" }}>
              {tr("追踪学者数", "Tracked Scholars")}
            </div>
            <div className="mt-0.5 text-[11.5px]" style={{ color: "var(--text-muted)" }}>
              PubMed + OpenAlex + AI
            </div>
          </button>
        </StaggerItem>

        {/* KPI 2: Unread Papers */}
        <StaggerItem>
          <button
            type="button"
            data-ripple="true"
            onClick={() =>
              onNavigate(
                "scholars",
                (overview?.unreadPaperCount ?? 0) > 0 ? { scholarsUnreadOnly: true } : undefined,
              )
            }
            className="orion-card orion-card-interactive flex h-full w-full flex-col items-start p-4 text-left"
          >
            <div className="flex w-full items-center justify-between">
              <span
                className="tabular-nums text-[28px] font-bold leading-none tracking-tight"
                style={{ color: "var(--text-primary)" }}
              >
                {overview ? <AnimatedNumber value={overview.unreadPaperCount} /> : "—"}
              </span>
              <BookOpen className="h-4 w-4" style={{ color: "var(--amber)" }} />
            </div>
            <div className="mt-2.5 text-[13px] font-medium" style={{ color: "var(--text-primary)" }}>
              {tr("未读新论文", "Unread Papers")}
            </div>
            <div className="mt-0.5 text-[11.5px]" style={{ color: "var(--text-muted)" }}>
              {tr("近期学者与课题动态", "Recent scholar & topic updates")}
            </div>
          </button>
        </StaggerItem>

        {/* KPI 3: Pending Ideas */}
        <StaggerItem>
          <button
            type="button"
            data-ripple="true"
            onClick={() => onNavigate("ideas")}
            className="orion-card orion-card-interactive flex h-full w-full flex-col items-start p-4 text-left"
          >
            <div className="flex w-full items-center justify-between">
              <span
                className="tabular-nums text-[28px] font-bold leading-none tracking-tight"
                style={{ color: "var(--text-primary)" }}
              >
                {overview ? <AnimatedNumber value={overview.ideaInboxCount} /> : "—"}
              </span>
              <Lightbulb className="h-4 w-4" style={{ color: "var(--accent)" }} />
            </div>
            <div className="mt-2.5 text-[13px] font-medium" style={{ color: "var(--text-primary)" }}>
              {tr("待处理 Idea", "Inbox Ideas")}
            </div>
            <div className="mt-0.5 text-[11.5px]" style={{ color: "var(--text-muted)" }}>
              {isEn ? (
                <>
                  <AnimatedNumber value={overview?.ideaTotalCount ?? 0} /> total ideas
                </>
              ) : (
                <>
                  累计 <AnimatedNumber value={overview?.ideaTotalCount ?? 0} /> 条灵感记录
                </>
              )}
            </div>
          </button>
        </StaggerItem>

        {/* KPI 4: Nearest Deadline Countdown */}
        <StaggerItem>
          <button
            type="button"
            data-ripple="true"
            onClick={() => onNavigate("timeline")}
            className="orion-card orion-card-interactive flex h-full w-full flex-col items-start p-4 text-left"
            style={{
              borderColor:
                nearestDays !== null && nearestDays <= 14
                  ? "var(--accent)"
                  : "var(--border-subtle)",
            }}
          >
            <div className="flex w-full items-baseline justify-between gap-2">
              <div className="flex items-baseline gap-1">
                <span
                  className="tabular-nums text-[28px] font-bold leading-none tracking-tight"
                  style={{
                    color:
                      nearestDays !== null && nearestDays < 0
                        ? "var(--danger)"
                        : "var(--text-primary)",
                  }}
                >
                  <AnimatedNumber value={nearestDays !== null ? Math.abs(nearestDays) : 0} />
                </span>
                <span className="text-[12px]" style={{ color: "var(--text-secondary)" }}>
                  {nearestDays === null
                    ? tr("节点", "none")
                    : nearestDays < 0
                      ? tr("天逾期", "d overdue")
                      : tr("天", "d")}
                </span>
              </div>
              <CalendarClock className="h-4 w-4" style={{ color: "var(--accent)" }} />
            </div>
            <div className="mt-2.5 text-[13px] font-medium" style={{ color: "var(--text-primary)" }}>
              {tr("近期节点倒计时", "Next Deadline")}
            </div>
            <div
              className="mt-0.5 w-full truncate text-[11.5px]"
              style={{ color: "var(--text-muted)" }}
            >
              {nearestDeadline
                ? nearestDeadline.title
                : tr("未来 30 天暂无截止节点", "No deadlines in next 30 days")}
            </div>
          </button>
        </StaggerItem>

        {/* KPI 5: Active Lab SOPs + Zotero pending sync badge */}
        <StaggerItem>
          <button
            type="button"
            data-ripple="true"
            onClick={() => onNavigate("lab")}
            className="orion-card orion-card-interactive flex h-full w-full flex-col items-start p-4 text-left"
          >
            <div className="flex w-full items-center justify-between gap-2">
              <div className="flex items-baseline gap-1.5">
                <span
                  className="tabular-nums text-[28px] font-bold leading-none tracking-tight"
                  style={{ color: "var(--text-primary)" }}
                >
                  {overview ? <AnimatedNumber value={overview.activeSopCount} /> : "—"}
                </span>
                <span className="text-[12px]" style={{ color: "var(--text-secondary)" }}>
                  SOP
                </span>
              </div>
              {pendingWritesCount > 0 ? (
                <Badge variant="amber" size="xs">
                  {tr("回写", "Sync")} <AnimatedNumber value={pendingWritesCount} />
                </Badge>
              ) : (
                <FlaskConical className="h-4 w-4" style={{ color: "var(--emerald)" }} />
              )}
            </div>
            <div className="mt-2.5 text-[13px] font-medium" style={{ color: "var(--text-primary)" }}>
              {tr("实验中心 / SOP", "Lab Center / SOP")}
            </div>
            <div className="mt-0.5 text-[11.5px]" style={{ color: "var(--text-muted)" }}>
              {pendingWritesCount > 0 ? (
                isEn ? (
                  <>
                    <AnimatedNumber value={pendingWritesCount} /> Zotero writes pending
                  </>
                ) : (
                  <>
                    另有 <AnimatedNumber value={pendingWritesCount} /> 条 Zotero 待回写
                  </>
                )
              ) : isEn ? (
                <>
                  <AnimatedNumber value={overview?.recentLogs.length ?? 0} /> recent lab logs
                </>
              ) : (
                <>
                  最近 <AnimatedNumber value={overview?.recentLogs.length ?? 0} /> 条实验记录
                </>
              )}
            </div>
          </button>
        </StaggerItem>
      </StaggerGrid>

      {/* Main 2-Column High-Density Grid */}
      <div className="mt-5 grid grid-cols-1 gap-4 lg:grid-cols-12">
        {/* LEFT COLUMN (7 cols) */}
        <div className="flex flex-col gap-4 lg:col-span-7">
          {/* Recent Topic-Relevant Papers */}
          <section className="orion-card p-4">
            <div className="mb-3 flex items-center justify-between">
              <div className="flex items-center gap-2">
                <h2 className="text-[14.5px] font-semibold" style={{ color: "var(--text-primary)" }}>
                  {tr("近期触及课题文献", "Topic-Relevant Papers")}
                </h2>
                <Badge variant="amber" size="xs">
                  {isEn ? (
                    <AnimatedNumber value={overview?.recentPapers.length ?? 0} />
                  ) : (
                    <>
                      <AnimatedNumber value={overview?.recentPapers.length ?? 0} /> 篇
                    </>
                  )}
                </Badge>
              </div>
              <button
                type="button"
                onClick={() => onNavigate("scholars")}
                className="inline-flex items-center gap-1 text-[12px] font-medium transition-opacity hover:opacity-80"
                style={{ color: "var(--accent)" }}
              >
                {tr("全部动态", "View All")}
                <ArrowRight className="h-3.5 w-3.5" />
              </button>
            </div>

            {!overview || overview.recentPapers.length === 0 ? (
              <EmptyState
                compact
                icon={<Radar className="h-5 w-5" />}
                title={tr("暂无近期学者文献", "No recent scholar papers")}
                action={
                  <button
                    type="button"
                    onClick={() => onNavigate("scholars")}
                    className="orion-btn-secondary px-3 py-1.5 text-[12.5px]"
                  >
                    {tr("前往学者追踪", "Open Scholars")}
                  </button>
                }
              />
            ) : (
              <div className="flex flex-col gap-2.5">
                {overview.recentPapers.slice(0, 5).map((paper) => (
                  <button
                    key={paper.id}
                    type="button"
                    onClick={() => onNavigate("scholars")}
                    className="group flex w-full flex-col gap-1.5 rounded-lg p-3 text-left transition-colors"
                    style={{
                      backgroundColor: "var(--bg-elevated)",
                      border: "1px solid var(--border-subtle)",
                      borderLeft: "3px solid var(--amber)",
                    }}
                  >
                    <div className="flex items-start justify-between gap-3">
                      <div
                        className="line-clamp-2 text-[13.5px] font-medium leading-snug group-hover:underline"
                        style={{ color: "var(--text-primary)" }}
                      >
                        {paper.title}
                      </div>
                      <Badge
                        variant={paper.relevanceScore >= 70 ? "amber" : "default"}
                        size="xs"
                        className="shrink-0 tabular-nums"
                      >
                        {tr("相关", "Match")}{" "}
                        <AnimatedNumber value={Math.round(paper.relevanceScore)} suffix="%" />
                      </Badge>
                    </div>
                    <div
                      className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11.5px]"
                      style={{ color: "var(--text-secondary)" }}
                    >
                      {paper.scholarName && (
                        <span className="font-medium" style={{ color: "var(--text-primary)" }}>
                          {paper.scholarName}
                        </span>
                      )}
                      {paper.venue && <span>{paper.venue}</span>}
                      <PaperDateText
                        publishedDate={paper.publishedDate}
                        year={paper.year}
                        createdAt={paper.createdAt}
                        focusable={false}
                        className="tabular-nums"
                      />
                      {paper.matchedTopics.slice(0, 3).map((topic) => (
                        <Badge key={topic} variant="accent" size="xs">
                          {topic}
                        </Badge>
                      ))}
                      {!paper.isRead && (
                        <Badge variant="emerald" size="xs" dot>
                          {tr("未读", "Unread")}
                        </Badge>
                      )}
                    </div>
                    {paper.keyTakeaway && (
                      <p
                        className="line-clamp-1 text-[12px]"
                        style={{ color: "var(--text-muted)" }}
                      >
                        {paper.keyTakeaway}
                      </p>
                    )}
                  </button>
                ))}
              </div>
            )}
          </section>

          {/* Next 30 Days Timeline Preview */}
          <section className="orion-card p-4">
            <div className="mb-3 flex items-center justify-between">
              <div className="flex items-center gap-2">
                <h2 className="text-[14.5px] font-semibold" style={{ color: "var(--text-primary)" }}>
                  {tr("未来 30 天时间轴预览", "Next 30 Days Timeline")}
                </h2>
                <Badge variant="accent" size="xs">
                  {isEn ? (
                    <>
                      <AnimatedNumber value={overview?.upcomingDeadlines.length ?? 0} /> items
                    </>
                  ) : (
                    <>
                      <AnimatedNumber value={overview?.upcomingDeadlines.length ?? 0} /> 个节点
                    </>
                  )}
                </Badge>
              </div>
              <button
                type="button"
                onClick={() => onNavigate("timeline")}
                className="inline-flex items-center gap-1 text-[12px] font-medium transition-opacity hover:opacity-80"
                style={{ color: "var(--accent)" }}
              >
                {tr("打开时间轴", "Open Timeline")}
                <ArrowRight className="h-3.5 w-3.5" />
              </button>
            </div>

            {!overview || overview.upcomingDeadlines.length === 0 ? (
              <EmptyState
                compact
                icon={<CalendarClock className="h-5 w-5" />}
                title={tr("未来 30 天暂无待办节点", "No upcoming milestones in 30 days")}
                action={
                  <button
                    type="button"
                    onClick={() => onNavigate("timeline")}
                    className="orion-btn-secondary px-3 py-1.5 text-[12.5px]"
                  >
                    {tr("规划节点", "Plan Milestone")}
                  </button>
                }
              />
            ) : (
              <div className="divide-y divide-[var(--border-subtle)]">
                {overview.upcomingDeadlines.slice(0, 6).map((ev) => {
                  const d = daysUntil(ev.targetDate);
                  return (
                    <button
                      key={ev.id}
                      type="button"
                      onClick={() => onNavigate("timeline")}
                      className="flex w-full items-center justify-between gap-3 py-2.5 text-left transition-colors hover:opacity-90"
                    >
                      <div className="flex min-w-0 items-center gap-2.5">
                        <span
                          className="h-2.5 w-2.5 shrink-0 rounded-full"
                          style={{ backgroundColor: EVENT_TYPE_COLOR[ev.eventType] }}
                        />
                        <div className="min-w-0">
                          <div
                            className="truncate text-[13.5px] font-medium"
                            style={{ color: "var(--text-primary)" }}
                          >
                            {ev.title}
                          </div>
                          <div
                            className="flex items-center gap-2 text-[11.5px]"
                            style={{ color: "var(--text-muted)" }}
                          >
                            <span>
                              {EVENT_TYPE_LABEL[ev.eventType]?.[isEn ? "en" : "zh"] ?? ev.eventType}
                            </span>
                            {ev.venue && <span>· {ev.venue}</span>}
                            {ev.researchLine && <span>· {ev.researchLine}</span>}
                          </div>
                        </div>
                      </div>

                      <div className="flex shrink-0 items-center gap-3">
                        <div className="hidden w-20 items-center gap-1.5 sm:flex">
                          <AnimatedProgressBar
                            value={ev.progress}
                            className="h-1.5 flex-1 rounded-full"
                            barStyle={{ backgroundColor: EVENT_TYPE_COLOR[ev.eventType] }}
                          />
                          <span
                            className="tabular-nums text-[11px]"
                            style={{ color: "var(--text-muted)" }}
                          >
                            {ev.progress}%
                          </span>
                        </div>
                        <span
                          className="tabular-nums text-[12px]"
                          style={{ color: "var(--text-secondary)" }}
                        >
                          {fmtDate(ev.targetDate)}
                        </span>
                        <Badge
                          variant={d < 0 ? "danger" : d <= 7 ? "amber" : "accent"}
                          size="xs"
                          className="min-w-[68px] justify-center tabular-nums"
                        >
                          {d < 0 ? (
                            isEn ? (
                              <>
                                <AnimatedNumber value={Math.abs(d)} />d overdue
                              </>
                            ) : (
                              <>
                                逾期 <AnimatedNumber value={Math.abs(d)} /> 天
                              </>
                            )
                          ) : d === 0 ? (
                            tr("就是今天", "Today")
                          ) : isEn ? (
                            <>
                              <AnimatedNumber value={d} />d left
                            </>
                          ) : (
                            <>
                              剩 <AnimatedNumber value={d} /> 天
                            </>
                          )}
                        </Badge>
                      </div>
                    </button>
                  );
                })}
              </div>
            )}
          </section>

          {/* Research Line Distribution Overview */}
          <section className="orion-card p-4">
            <div className="mb-2 flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <h2 className="text-[14.5px] font-semibold" style={{ color: "var(--text-primary)" }}>
                  {tr("研究线分布", "Research Line Distribution")}
                </h2>
                <Badge variant="muted" size="xs">
                  {isEn ? (
                    <AnimatedNumber value={topics.length} />
                  ) : (
                    <>
                      <AnimatedNumber value={topics.length} /> 条
                    </>
                  )}
                </Badge>
              </div>
              <button
                type="button"
                onClick={() => window.dispatchEvent(new Event("orion:open-research-lines"))}
                className="inline-flex items-center gap-1 text-[12px] font-medium transition-opacity hover:opacity-80"
                style={{ color: "var(--accent)" }}
              >
                <GitBranch className="h-3.5 w-3.5" />
                {tr("管理研究线", "Manage Lines")}
              </button>
            </div>

            {!overview || overview.researchLineStats.length === 0 ? (
              <EmptyState
                compact
                icon={<GitBranch className="h-5 w-5" />}
                title={tr("暂无研究线统计", "No research line data yet")}
                action={
                  <button
                    type="button"
                    onClick={() => window.dispatchEvent(new Event("orion:open-research-lines"))}
                    className="orion-btn-secondary px-3 py-1.5 text-[12.5px]"
                  >
                    {tr("配置研究线", "Configure Lines")}
                  </button>
                }
              />
            ) : (
              <div>
                <EChartBox
                  option={researchLineChartOption}
                  height={Math.max(150, overview.researchLineStats.length * 34 + 54)}
                />
              </div>
            )}
          </section>
        </div>

        {/* RIGHT COLUMN (5 cols) */}
        <div className="flex flex-col gap-4 lg:col-span-5">
          {/* Inline Quick Idea Capture */}
          <section className="orion-card p-4">
            <div className="mb-2.5 flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Lightbulb className="h-4 w-4" style={{ color: "var(--accent)" }} />
                <h2 className="text-[14px] font-semibold" style={{ color: "var(--text-primary)" }}>
                  {tr("快速记下 Idea", "Quick Idea")}
                </h2>
              </div>
              <span className="text-[11px]" style={{ color: "var(--text-muted)" }}>
                {tr("全局快捷键 Ctrl+I", "Shortcut Ctrl+I")}
              </span>
            </div>

            <form onSubmit={(e) => void handleInlineIdeaSubmit(e)} className="flex flex-col gap-2">
              <div className="flex gap-2">
                <input
                  ref={inlineInputRef}
                  type="text"
                  value={quickText}
                  onChange={(e) => setQuickText(e.target.value)}
                  placeholder={tr(
                    "一句话记下灵感或假设，回车保存...",
                    "Jot down an idea or hypothesis, press Enter...",
                  )}
                  className="orion-input flex-1 px-3 py-2 text-[13px]"
                />
                <button
                  type="submit"
                  disabled={quickSaving || !quickText.trim()}
                  className="orion-btn-primary shrink-0 px-3.5 py-2 text-[13px]"
                >
                  {quickSaving ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Send className="h-3.5 w-3.5" />
                  )}
                  {tr("记下", "Save")}
                </button>
              </div>
              <div className="flex items-center gap-2">
                <input
                  type="text"
                  list="dashboard-research-lines"
                  value={quickLine}
                  onChange={(e) => setQuickLine(e.target.value)}
                  placeholder={tr("研究线（可选）", "Research line (optional)")}
                  className="orion-input w-44 px-2.5 py-1 text-[12px]"
                />
                <datalist id="dashboard-research-lines">
                  {topics.map((t) => (
                    <option key={t.id} value={t.name} />
                  ))}
                </datalist>
                <button
                  type="button"
                  onClick={() => onNavigate("ideas")}
                  className="ml-auto inline-flex items-center gap-1 text-[12px] hover:underline"
                  style={{ color: "var(--text-secondary)" }}
                >
                  {tr("进入 Idea 库", "Open Ideas")}
                  <ArrowRight className="h-3 w-3" />
                </button>
              </div>
            </form>
          </section>

          {/* Recent Lab Experiment Logs */}
          <section className="orion-card p-4">
            <div className="mb-3 flex items-center justify-between">
              <div className="flex items-center gap-2">
                <h2 className="text-[14.5px] font-semibold" style={{ color: "var(--text-primary)" }}>
                  {tr("最近实验记录", "Recent Lab Logs")}
                </h2>
                <Badge variant="emerald" size="xs">
                  {isEn ? (
                    <AnimatedNumber value={overview?.recentLogs.length ?? 0} />
                  ) : (
                    <>
                      <AnimatedNumber value={overview?.recentLogs.length ?? 0} /> 条
                    </>
                  )}
                </Badge>
              </div>
              <button
                type="button"
                onClick={() => onNavigate("lab")}
                className="inline-flex items-center gap-1 text-[12px] font-medium transition-opacity hover:opacity-80"
                style={{ color: "var(--accent)" }}
              >
                {tr("实验中心", "Lab Center")}
                <ArrowRight className="h-3.5 w-3.5" />
              </button>
            </div>

            {!overview || overview.recentLogs.length === 0 ? (
              <EmptyState
                compact
                icon={<FlaskConical className="h-5 w-5" />}
                title={tr("暂无近期实验记录", "No recent lab logs")}
                action={
                  <button
                    type="button"
                    onClick={() => onNavigate("lab", { labTab: "daily" })}
                    className="orion-btn-secondary px-3 py-1.5 text-[12.5px]"
                  >
                    {tr("记录今日实验", "Log Today's Lab")}
                  </button>
                }
              />
            ) : (
              <div className="flex flex-col gap-2">
                {overview.recentLogs.slice(0, 5).map((log) => {
                  const meta = LOG_STATUS_META[log.status];
                  const statusLabel = meta ? (isEn ? meta.en : meta.zh) : log.status;
                  const statusVariant = meta?.variant ?? ("default" as const);
                  const checkedCount = log.stepChecks.filter((s) => s.checked).length;
                  return (
                    <button
                      key={log.id}
                      type="button"
                      onClick={() =>
                        onNavigate("lab", {
                          labTab: "daily",
                          labDate: log.date,
                          logId: log.id,
                        })
                      }
                      className="orion-elevated orion-card-hover flex w-full flex-col gap-1 p-3 text-left"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span
                          className="truncate text-[13px] font-medium"
                          style={{ color: "var(--text-primary)" }}
                        >
                          {log.title}
                        </span>
                        <Badge variant={statusVariant} size="xs" className="shrink-0">
                          {statusLabel}
                        </Badge>
                      </div>
                      <div
                        className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11.5px]"
                        style={{ color: "var(--text-muted)" }}
                      >
                        <span className="tabular-nums">{fmtDate(log.date)}</span>
                        {log.sopTitle && <span>· {log.sopTitle}</span>}
                        {log.stepChecks.length > 0 && (
                          <span className="inline-flex items-center gap-0.5 tabular-nums">
                            · <CheckCircle2 className="h-3 w-3" /> {checkedCount}/
                            {log.stepChecks.length} {tr("步", "steps")}
                          </span>
                        )}
                      </div>
                      {log.conclusions && (
                        <p
                          className="line-clamp-1 text-[12px]"
                          style={{ color: "var(--text-secondary)" }}
                        >
                          {log.conclusions}
                        </p>
                      )}
                    </button>
                  );
                })}
              </div>
            )}
          </section>

          {/* Research Briefing Panel (Live Streaming + Cancel) */}
          <section className="orion-card flex flex-col p-4">
            <div className="mb-3 flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Sparkles className="h-4 w-4" style={{ color: "var(--accent)" }} />
                <h2 className="text-[14.5px] font-semibold" style={{ color: "var(--text-primary)" }}>
                  {tr("科研简报", "Research Briefing")}
                </h2>
                {briefRunning && <PulseDot color="var(--accent)" size={6} />}
              </div>

              <div className="flex items-center gap-1.5">
                {briefRunning ? (
                  <button
                    type="button"
                    onClick={() => void handleCancelBrief()}
                    className="orion-btn-danger px-2.5 py-1 text-[12px]"
                  >
                    <Square className="h-3 w-3 fill-current" />
                    {tr("停止", "Stop")}
                  </button>
                ) : (
                  <>
                    {briefMarkdown && (
                      <button
                        type="button"
                        onClick={() => {
                          void navigator.clipboard.writeText(briefMarkdown);
                          toast.success(tr("已复制科研简报", "Briefing copied"));
                        }}
                        className="orion-btn-ghost p-1.5"
                        title={tr("复制 Markdown", "Copy Markdown")}
                        aria-label={tr("复制 Markdown", "Copy Markdown")}
                      >
                        <Copy className="h-3.5 w-3.5" />
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => void handleGenerateBrief()}
                      className="orion-btn-primary px-3 py-1 text-[12px]"
                    >
                      <Sparkles className="h-3 w-3" />
                      {briefMarkdown ? tr("重新生成", "Regenerate") : tr("生成简报", "Generate")}
                    </button>
                  </>
                )}
              </div>
            </div>

            {(briefRunning || briefStatusText) && (
              <div
                className="mb-2.5 flex items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-[11.5px]"
                style={{
                  backgroundColor: "var(--bg-elevated)",
                  color: "var(--text-secondary)",
                }}
              >
                <span className="inline-flex min-w-0 items-center gap-1.5 truncate">
                  {briefRunning && (
                    <Loader2
                      className="h-3.5 w-3.5 shrink-0 animate-spin"
                      style={{ color: "var(--accent)" }}
                    />
                  )}
                  <span className="truncate">{briefStatusText}</span>
                </span>
                {briefUsage && (
                  <span className="shrink-0 tabular-nums" style={{ color: "var(--text-muted)" }}>
                    {briefUsage.inputTokens + briefUsage.outputTokens} tok
                  </span>
                )}
              </div>
            )}

            {briefError && (
              <div
                className="mb-2.5 rounded-lg px-3 py-2 text-[12.5px]"
                style={{
                  backgroundColor: "var(--danger-soft)",
                  border: "1px solid var(--danger-border)",
                  color: "var(--danger)",
                }}
              >
                {briefError}
              </div>
            )}

            <RevealBox show={Boolean(briefMarkdown)}>
              <div
                className="max-h-[340px] overflow-y-auto rounded-lg p-3"
                style={{
                  backgroundColor: "var(--bg-elevated)",
                  border: "1px solid var(--border-subtle)",
                }}
              >
                <MarkdownView content={briefMarkdown} />
              </div>
            </RevealBox>
            {!briefMarkdown && (
              <div
                className="rounded-lg px-3.5 py-5 text-center"
                style={{
                  backgroundColor: "var(--bg-elevated)",
                  border: "1px dashed var(--border-strong)",
                }}
              >
                <p className="text-[12.5px] leading-relaxed" style={{ color: "var(--text-muted)" }}>
                  {tr(
                    "点击「生成简报」，汇总近期节点、文献与实验动态。",
                    "Click Generate to summarize upcoming milestones, papers, and lab logs.",
                  )}
                </p>
                {briefSessionKey && briefRunning && (
                  <p className="mt-1.5 text-[11px]" style={{ color: "var(--text-muted)" }}>
                    {tr("正在流式接收输出...", "Streaming response...")}
                  </p>
                )}
              </div>
            )}
          </section>
        </div>
      </div>

      {/* Quick In-App Codex Login Modal (triggered from top AI status pill when unauthenticated) */}
      <Modal
        open={quickLoginOpen}
        onClose={() => setQuickLoginOpen(false)}
        size="md"
        title={tr("登录 GPT / Codex 引擎", "Sign in to GPT / Codex")}
      >
        <CodexLoginPanel
          compact
          status={aiStatus?.codex ?? null}
          onStatusChange={(nextCodex) => {
            setAiStatus((prev) =>
              prev
                ? {
                    ...prev,
                    codex: nextCodex,
                    ready:
                      prev.activeProvider === "codex_cli"
                        ? nextCodex.binaryExists && nextCodex.authenticated
                        : prev.ready,
                  }
                : prev,
            );
            if (nextCodex.authenticated) {
              setQuickLoginOpen(false);
              void loadAll(true);
            }
          }}
          onSwitchToCustomApi={() => {
            setQuickLoginOpen(false);
            onNavigate("settings", { settingsCategory: "ai" });
          }}
        />
      </Modal>
    </div>
  );
}
