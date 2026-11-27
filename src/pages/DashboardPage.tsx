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
  formatSlashDate,
  getErrorMessage,
} from "../components/SharedUi";
import { AiModelSelector } from "../components/AiModelSelector";
import { CodexLoginPanel } from "../components/CodexLoginPanel";
import {
  AnimatedNumber,
  AnimatedProgressBar,
  PulseDot,
  RevealBox,
  StaggerGrid,
  StaggerItem,
} from "../components/Motion";
import { useToast } from "../components/ToastContext";

function formatTodayCn(): string {
  const now = new Date();
  const weekdays = ["星期日", "星期一", "星期二", "星期三", "星期四", "星期五", "星期六"];
  return `${now.getFullYear()}年${now.getMonth() + 1}月${now.getDate()}日 · ${weekdays[now.getDay()]}`;
}

const LOG_STATUS_META: Record<
  LabLogStatus,
  { label: string; variant: "accent" | "emerald" | "danger" | "amber" | "muted" }
> = {
  planned: { label: "待开始", variant: "muted" },
  running: { label: "进行中", variant: "accent" },
  completed: { label: "已完成", variant: "emerald" },
  failed: { label: "异常", variant: "danger" },
  archived: { label: "已归档", variant: "muted" },
};

const EVENT_TYPE_COLOR: Record<TimelineEventType, string> = {
  milestone: "var(--emerald)",
  submission: "var(--amber)",
  deadline: "var(--amber)",
  meeting: "var(--accent)",
};

const EVENT_TYPE_LABEL: Record<TimelineEventType, string> = {
  milestone: "里程碑",
  submission: "投稿目标",
  deadline: "截止日",
  meeting: "组会节点",
};

export default function DashboardPage({ onNavigate }: PageProps) {
  const toast = useToast();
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

  // Codex Research Briefing streaming state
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
      setLoadError("当前处于浏览器预览模式，请通过 Orion Studio 桌面端运行以加载本地数据。");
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
    return () => {
      window.removeEventListener("orion:idea-created", onRefresh);
      window.removeEventListener("orion:settings-updated", onRefresh);
      window.removeEventListener("orion:ai-updated", onRefresh);
      window.removeEventListener("orion:research-lines-updated", onRefresh);
    };
  }, [loadAll]);

  // Codex event streaming subscription for the dashboard briefing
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
        if (ev.kind === "status" && ev.status) {
          setBriefStatusText(ev.status);
        } else if (ev.kind === "thinking") {
          setBriefStatusText(
            ev.text ? `思考：${ev.text.slice(0, 60)}` : "AI 正在分析进展...",
          );
        } else if (ev.kind === "tool_start") {
          setBriefStatusText(`调用工具：${ev.toolName || "检索"}...`);
        } else if (ev.kind === "tool_end") {
          setBriefStatusText("工具调用完成，正在汇总简报...");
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
        setBriefStatusText(`已完成（${(payload.durationMs / 1000).toFixed(1)}s）`);
        setBriefRunId(null);
        briefRunIdRef.current = null;
      }),
      listenCodexError((payload) => {
        if (!matchesActiveRun(payload.runId, payload.sessionKey)) return;
        setBriefRunning(false);
        setBriefRunId(null);
        briefRunIdRef.current = null;
        if (payload.cancelled) {
          setBriefStatusText("已停止生成");
        } else {
          setBriefError(payload.message || "简报生成失败");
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
      toast.success("已更新个人署名");
    } catch (err) {
      toast.error(getErrorMessage(err), "更新失败");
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
        source: "总看板快记",
      });
      setQuickText("");
      toast.success("已存入 Idea 灵感库");
      window.dispatchEvent(new CustomEvent("orion:idea-created", { detail: created }));
      void loadAll(true);
    } catch (err) {
      toast.error(getErrorMessage(err), "保存失败");
    } finally {
      setQuickSaving(false);
    }
  };

  const handleGenerateBrief = async () => {
    if (!isTauriRuntime()) {
      toast.warning("请在桌面端运行以调用 AI 引擎");
      return;
    }
    const sessionKey = `dashboard:brief:${Date.now()}`;
    setBriefSessionKey(sessionKey);
    briefSessionKeyRef.current = sessionKey;
    setBriefMarkdown("");
    setBriefError(null);
    setBriefUsage(null);
    setBriefStatusText(
      activeModel ? `正在调用 ${activeModel} 生成简报...` : "正在启动 AI 引擎...",
    );
    setBriefRunning(true);

    const deadlinesSummary =
      overview && overview.upcomingDeadlines.length > 0
        ? overview.upcomingDeadlines
            .slice(0, 6)
            .map(
              (ev) =>
                `- [${EVENT_TYPE_LABEL[ev.eventType]}] ${ev.title}（${ev.targetDate}，距今 ${daysUntil(ev.targetDate)} 天，进度 ${ev.progress}%）`,
            )
            .join("\n")
        : "（暂无近期 30 天节点）";

    const papersSummary =
      overview && overview.recentPapers.length > 0
        ? overview.recentPapers
            .slice(0, 5)
            .map(
              (p) =>
                `- ${p.title}（${p.venue || "预印本"} ${p.year ?? ""}，相关度 ${p.relevanceScore}%，匹配：${p.matchedTopics.join("/") || "综合"}）`,
            )
            .join("\n")
        : "（暂无近期论文）";

    const logsSummary =
      overview && overview.recentLogs.length > 0
        ? overview.recentLogs
            .slice(0, 4)
            .map((l) => `- ${l.date} ${l.title}（状态：${LOG_STATUS_META[l.status]?.label ?? l.status}）`)
            .join("\n")
        : "（暂无近期实验记录）";

    const ownerName = settings?.userName?.trim()
      ? `（服务对象：${settings.userName.trim()}）`
      : "";
    const prompt = `你是我的科研助理（Orion Studio${ownerName}）。请根据以下今日科研工作台实时快照，用简体中文输出一份精炼、可直接执行的「今日科研简报」（使用 Markdown，分 3 个小节：1. 紧急节点与推进建议；2. 值得优先精读的文献与切入点；3. 今日行动清单 Top 3，总字数控制在 350 字以内，不要客套话）：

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
      setBriefStatusText("正在生成简报...");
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
      toast.error(getErrorMessage(err), "取消失败");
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
    (theme: "dark" | "light"): EChartsOption => {
      const stats = overview?.researchLineStats ?? [];
      const isDark = theme === "dark";
      const textColor = isDark ? "#8b949e" : "#5a6577";
      const splitColor = isDark ? "#222733" : "#e5e9f0";
      const tooltipBg = isDark ? "#191d26" : "#ffffff";
      const tooltipBorder = isDark ? "#2f3646" : "#d0d7e2";
      const tooltipText = isDark ? "#e6edf3" : "#1a202c";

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
          data: stats.map((s) => s.name || "未分类"),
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
            name: "Idea",
            type: "bar",
            stack: "total",
            barMaxWidth: 16,
            itemStyle: { color: isDark ? "#2f81f7" : "#1677ff", borderRadius: [0, 0, 0, 0] },
            data: stats.map((s) => s.ideas),
          },
          {
            name: "时间节点",
            type: "bar",
            stack: "total",
            barMaxWidth: 16,
            itemStyle: { color: isDark ? "#f0883e" : "#d97706" },
            data: stats.map((s) => s.events),
          },
          {
            name: "实验记录",
            type: "bar",
            stack: "total",
            barMaxWidth: 16,
            itemStyle: { color: isDark ? "#2ea043" : "#16a34a", borderRadius: [0, 4, 4, 0] },
            data: stats.map((s) => s.logs),
          },
        ],
      };
    },
    [overview?.researchLineStats],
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
                placeholder="输入您的名字或称呼..."
                autoFocus
                className="orion-input h-8 w-44 px-2.5 text-[13px] font-medium"
              />
              <input
                type="text"
                value={affiliationDraft}
                onChange={(e) => setAffiliationDraft(e.target.value)}
                placeholder="所属机构 / 课题组（可选）"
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
                保存
              </button>
              <button
                type="button"
                onClick={() => setEditingProfile(false)}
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
                title={trimmedName ? "修改用户名与机构" : "设置您的用户名"}
                className="orion-btn-ghost inline-flex h-7 items-center gap-1 rounded-md px-1.5 text-[11.5px]"
              >
                <Edit3 className="h-3.5 w-3.5" />
                {!trimmedName && <span>自定义署名</span>}
              </button>
              {trimmedAffiliation && (
                <Badge variant="muted" size="xs">
                  {trimmedAffiliation}
                </Badge>
              )}
              <span className="text-[12.5px]" style={{ color: "var(--text-muted)" }}>
                {formatTodayCn()}
              </span>
            </div>
          )}

          {/* Live Zotero + Codex Status Pills + Direct Model Switcher */}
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
              onClick={() => onNavigate(zoteroStatus?.dbExists ? "zotero" : "settings")}
              title="点击进入 Zotero 伴读或检查配置"
            >
              {zoteroStatus ? (
                zoteroStatus.dbExists ? (
                  <>
                    Zotero 已连接 · <AnimatedNumber value={zoteroStatus.totalItems} /> 篇
                    {zoteroStatus.zoteroRunning ? "（运行中）" : ""}
                  </>
                ) : (
                  "Zotero 数据库未就绪"
                )
              ) : (
                "正在检测 Zotero..."
              )}
            </Badge>

            {pendingWritesCount > 0 && (
              <Badge
                variant="amber"
                size="sm"
                onClick={() => onNavigate("settings")}
                title="点击前往设置页一键同步回写 Zotero"
              >
                <UploadCloud className="h-3 w-3" />
                Zotero 待同步回写 <AnimatedNumber value={pendingWritesCount} />
              </Badge>
            )}

            {aiStatus ? (
              aiStatus.activeProvider === "custom_api" ? (
                <Badge
                  variant={aiStatus.ready ? "emerald" : "amber"}
                  size="sm"
                  dot
                  onClick={() => onNavigate("settings")}
                  title={aiStatus.summary || "点击前往设置中心配置自定义 OpenAI 兼容 API"}
                >
                  <Globe className="h-3 w-3" />
                  {aiStatus.ready
                    ? `自定义 API · ${aiStatus.activeModel || "已就绪"}`
                    : "自定义 API 待配置 · 点击设置"}
                </Badge>
              ) : (
                <Badge
                  variant={aiStatus.ready ? "emerald" : "danger"}
                  size="sm"
                  dot
                  onClick={() => {
                    if (aiStatus.ready) {
                      onNavigate("settings");
                    } else {
                      setQuickLoginOpen(true);
                    }
                  }}
                  title={
                    aiStatus.ready
                      ? aiStatus.summary || "点击管理 GPT / Codex 设置"
                      : `${aiStatus.summary || "未登录"}（点击立即登录或切换自定义 API）`
                  }
                >
                  {aiStatus.ready ? (
                    <Terminal className="h-3 w-3" />
                  ) : (
                    <LogIn className="h-3 w-3" />
                  )}
                  {aiStatus.ready
                    ? `GPT / Codex 已就绪${aiStatus.codex.authMode === "chatgpt" ? " (ChatGPT)" : ""}`
                    : aiStatus.codex.binaryExists
                      ? "GPT 未登录 · 点击登录"
                      : "未安装 Codex · 点击配置"}
                </Badge>
              )
            ) : (
              <Badge variant="muted" size="sm" dot onClick={() => onNavigate("settings")}>
                <Terminal className="h-3 w-3" />
                正在检测 AI 引擎...
              </Badge>
            )}

            <Badge
              variant="accent"
              size="sm"
              onClick={() => window.dispatchEvent(new Event("orion:open-research-lines"))}
              title="管理研究线与课题关键词"
            >
              <GitBranch className="h-3 w-3" />
              研究线 <AnimatedNumber value={topics.length} /> 条
            </Badge>

            <AiModelSelector
              variant="inline"
              value={activeModel || aiStatus?.activeModel || ""}
              onChange={(model) => {
                setActiveModel(model);
                toast.info(`已切换默认模型为 ${model}`);
              }}
              persistSelection
              onOpenSettings={() => onNavigate("settings")}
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
            快速记 Idea
          </button>
          <button
            type="button"
            onClick={() => onNavigate("zotero")}
            className="orion-btn-secondary px-3 py-1.5 text-[12.5px]"
          >
            <BookOpen className="h-3.5 w-3.5" />
            打开 Zotero 伴读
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
            科研简报
          </button>
          <button
            type="button"
            onClick={() => void loadAll()}
            className="orion-btn-ghost p-2"
            title="刷新总看板"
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
            className="orion-card orion-card-hover flex h-full w-full flex-col items-start p-4 text-left"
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
              追踪学者数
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
            onClick={() => onNavigate("scholars")}
            className="orion-card orion-card-hover flex h-full w-full flex-col items-start p-4 text-left"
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
              未读新论文
            </div>
            <div className="mt-0.5 text-[11.5px]" style={{ color: "var(--text-muted)" }}>
              近期学者与课题动态
            </div>
          </button>
        </StaggerItem>

        {/* KPI 3: Pending Ideas */}
        <StaggerItem>
          <button
            type="button"
            data-ripple="true"
            onClick={() => onNavigate("ideas")}
            className="orion-card orion-card-hover flex h-full w-full flex-col items-start p-4 text-left"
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
              待处理 Idea
            </div>
            <div className="mt-0.5 text-[11.5px]" style={{ color: "var(--text-muted)" }}>
              累计 <AnimatedNumber value={overview?.ideaTotalCount ?? 0} /> 条灵感记录
            </div>
          </button>
        </StaggerItem>

        {/* KPI 4: Nearest Deadline Countdown */}
        <StaggerItem>
          <button
            type="button"
            data-ripple="true"
            onClick={() => onNavigate("timeline")}
            className="orion-card orion-card-hover flex h-full w-full flex-col items-start p-4 text-left"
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
                  {nearestDays === null ? "节点" : nearestDays < 0 ? "天逾期" : "天"}
                </span>
              </div>
              <CalendarClock className="h-4 w-4" style={{ color: "var(--accent)" }} />
            </div>
            <div className="mt-2.5 text-[13px] font-medium" style={{ color: "var(--text-primary)" }}>
              近期节点倒计时
            </div>
            <div
              className="mt-0.5 w-full truncate text-[11.5px]"
              style={{ color: "var(--text-muted)" }}
            >
              {nearestDeadline ? nearestDeadline.title : "未来 30 天暂无截止节点"}
            </div>
          </button>
        </StaggerItem>

        {/* KPI 5: Active Lab SOPs + Zotero pending sync badge */}
        <StaggerItem>
          <button
            type="button"
            data-ripple="true"
            onClick={() => onNavigate("lab")}
            className="orion-card orion-card-hover flex h-full w-full flex-col items-start p-4 text-left"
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
                  回写 <AnimatedNumber value={pendingWritesCount} />
                </Badge>
              ) : (
                <FlaskConical className="h-4 w-4" style={{ color: "var(--emerald)" }} />
              )}
            </div>
            <div className="mt-2.5 text-[13px] font-medium" style={{ color: "var(--text-primary)" }}>
              实验中心 / SOP
            </div>
            <div className="mt-0.5 text-[11.5px]" style={{ color: "var(--text-muted)" }}>
              {pendingWritesCount > 0 ? (
                <>
                  另有 <AnimatedNumber value={pendingWritesCount} /> 条 Zotero 待回写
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
                  近期触及课题文献
                </h2>
                <Badge variant="amber" size="xs">
                  <AnimatedNumber value={overview?.recentPapers.length ?? 0} /> 篇
                </Badge>
              </div>
              <button
                type="button"
                onClick={() => onNavigate("scholars")}
                className="inline-flex items-center gap-1 text-[12px] font-medium transition-opacity hover:opacity-80"
                style={{ color: "var(--accent)" }}
              >
                全部动态
                <ArrowRight className="h-3.5 w-3.5" />
              </button>
            </div>

            {!overview || overview.recentPapers.length === 0 ? (
              <EmptyState
                compact
                icon={<Radar className="h-5 w-5" />}
                title="暂无近期学者文献"
                action={
                  <button
                    type="button"
                    onClick={() => onNavigate("scholars")}
                    className="orion-btn-secondary px-3 py-1.5 text-[12.5px]"
                  >
                    前往学者追踪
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
                        相关 <AnimatedNumber value={Math.round(paper.relevanceScore)} suffix="%" />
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
                      {paper.year && <span className="tabular-nums">{paper.year}</span>}
                      {paper.matchedTopics.slice(0, 3).map((topic) => (
                        <Badge key={topic} variant="accent" size="xs">
                          {topic}
                        </Badge>
                      ))}
                      {!paper.isRead && (
                        <Badge variant="emerald" size="xs" dot>
                          未读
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
                  未来 30 天时间轴预览
                </h2>
                <Badge variant="accent" size="xs">
                  <AnimatedNumber value={overview?.upcomingDeadlines.length ?? 0} /> 个节点
                </Badge>
              </div>
              <button
                type="button"
                onClick={() => onNavigate("timeline")}
                className="inline-flex items-center gap-1 text-[12px] font-medium transition-opacity hover:opacity-80"
                style={{ color: "var(--accent)" }}
              >
                打开时间轴
                <ArrowRight className="h-3.5 w-3.5" />
              </button>
            </div>

            {!overview || overview.upcomingDeadlines.length === 0 ? (
              <EmptyState
                compact
                icon={<CalendarClock className="h-5 w-5" />}
                title="未来 30 天暂无待办节点"
                action={
                  <button
                    type="button"
                    onClick={() => onNavigate("timeline")}
                    className="orion-btn-secondary px-3 py-1.5 text-[12.5px]"
                  >
                    规划节点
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
                            <span>{EVENT_TYPE_LABEL[ev.eventType]}</span>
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
                          {formatSlashDate(ev.targetDate)}
                        </span>
                        <Badge
                          variant={d < 0 ? "danger" : d <= 7 ? "amber" : "accent"}
                          size="xs"
                          className="min-w-[64px] justify-center tabular-nums"
                        >
                          {d < 0 ? `逾期 ${Math.abs(d)} 天` : d === 0 ? "就是今天" : `剩 ${d} 天`}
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
                  研究线分布
                </h2>
                <Badge variant="muted" size="xs">
                  <AnimatedNumber value={topics.length} /> 条
                </Badge>
              </div>
              <button
                type="button"
                onClick={() => window.dispatchEvent(new Event("orion:open-research-lines"))}
                className="inline-flex items-center gap-1 text-[12px] font-medium transition-opacity hover:opacity-80"
                style={{ color: "var(--accent)" }}
              >
                <GitBranch className="h-3.5 w-3.5" />
                管理研究线
              </button>
            </div>

            {!overview || overview.researchLineStats.length === 0 ? (
              <EmptyState
                compact
                icon={<GitBranch className="h-5 w-5" />}
                title="暂无研究线统计"
                action={
                  <button
                    type="button"
                    onClick={() => window.dispatchEvent(new Event("orion:open-research-lines"))}
                    className="orion-btn-secondary px-3 py-1.5 text-[12.5px]"
                  >
                    配置研究线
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
                  快速记下 Idea
                </h2>
              </div>
              <span className="text-[11px]" style={{ color: "var(--text-muted)" }}>
                全局快捷键 Ctrl+I
              </span>
            </div>

            <form onSubmit={(e) => void handleInlineIdeaSubmit(e)} className="flex flex-col gap-2">
              <div className="flex gap-2">
                <input
                  ref={inlineInputRef}
                  type="text"
                  value={quickText}
                  onChange={(e) => setQuickText(e.target.value)}
                  placeholder="一句话记下灵感或假设，回车保存..."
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
                  记下
                </button>
              </div>
              <div className="flex items-center gap-2">
                <input
                  type="text"
                  list="dashboard-research-lines"
                  value={quickLine}
                  onChange={(e) => setQuickLine(e.target.value)}
                  placeholder="研究线（可选）"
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
                  进入 Idea 库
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
                  最近实验记录
                </h2>
                <Badge variant="emerald" size="xs">
                  <AnimatedNumber value={overview?.recentLogs.length ?? 0} /> 条
                </Badge>
              </div>
              <button
                type="button"
                onClick={() => onNavigate("lab")}
                className="inline-flex items-center gap-1 text-[12px] font-medium transition-opacity hover:opacity-80"
                style={{ color: "var(--accent)" }}
              >
                实验中心
                <ArrowRight className="h-3.5 w-3.5" />
              </button>
            </div>

            {!overview || overview.recentLogs.length === 0 ? (
              <EmptyState
                compact
                icon={<FlaskConical className="h-5 w-5" />}
                title="暂无近期实验记录"
                action={
                  <button
                    type="button"
                    onClick={() => onNavigate("lab", { labTab: "daily" })}
                    className="orion-btn-secondary px-3 py-1.5 text-[12.5px]"
                  >
                    记录今日实验
                  </button>
                }
              />
            ) : (
              <div className="flex flex-col gap-2">
                {overview.recentLogs.slice(0, 5).map((log) => {
                  const meta = LOG_STATUS_META[log.status] ?? {
                    label: log.status,
                    variant: "default" as const,
                  };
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
                        <Badge variant={meta.variant} size="xs" className="shrink-0">
                          {meta.label}
                        </Badge>
                      </div>
                      <div
                        className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11.5px]"
                        style={{ color: "var(--text-muted)" }}
                      >
                        <span className="tabular-nums">{log.date}</span>
                        {log.sopTitle && <span>· {log.sopTitle}</span>}
                        {log.stepChecks.length > 0 && (
                          <span className="inline-flex items-center gap-0.5 tabular-nums">
                            · <CheckCircle2 className="h-3 w-3" /> {checkedCount}/
                            {log.stepChecks.length} 步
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

          {/* Codex Research Briefing Panel (Live Streaming + Cancel) */}
          <section className="orion-card flex flex-col p-4">
            <div className="mb-3 flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Sparkles className="h-4 w-4" style={{ color: "var(--accent)" }} />
                <h2 className="text-[14.5px] font-semibold" style={{ color: "var(--text-primary)" }}>
                  科研简报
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
                    停止
                  </button>
                ) : (
                  <>
                    {briefMarkdown && (
                      <button
                        type="button"
                        onClick={() => {
                          void navigator.clipboard.writeText(briefMarkdown);
                          toast.success("已复制科研简报");
                        }}
                        className="orion-btn-ghost p-1.5"
                        title="复制 Markdown"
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
                      {briefMarkdown ? "重新生成" : "生成简报"}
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
                  点击「生成简报」，汇总近期节点、文献与实验动态。
                </p>
                {briefSessionKey && briefRunning && (
                  <p className="mt-1.5 text-[11px]" style={{ color: "var(--text-muted)" }}>
                    正在流式接收输出...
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
        title="登录 GPT / Codex 引擎"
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
            onNavigate("settings");
          }}
        />
      </Modal>
    </div>
  );
}
