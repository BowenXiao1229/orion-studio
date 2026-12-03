import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  BookOpen,
  CalendarCheck2,
  ChevronDown,
  ChevronRight,
  ClipboardList,
  Cpu,
  Download,
  Edit3,
  Eye,
  FileUp,
  FlaskConical,
  GitBranch,
  Loader2,
  Plus,
  Printer,
  Search,
  Sparkles,
} from "lucide-react";
import type {
  LabCategory,
  LabLog,
  LabLogInput,
  LabSop,
  LabSopInput,
  TimelineEvent,
} from "../types/orion";
import {
  isTauriRuntime,
  labLogDelete,
  labLogList,
  labLogUpsert,
  labSopDelete,
  labSopList,
  labSopSyncBuiltin,
  labSopUpsert,
  timelineList,
} from "../lib/tauri";
import type { PageProps } from "../components/SharedUi";
import { type AppLocale, useI18n } from "../components/I18nContext";
import {
  formatSopGroupName,
  parseMarkdownToSopDraft,
  SopEditorView,
} from "../components/lab/SopEditorView";
import { LabNotebookView } from "../components/lab/LabNotebookView";
import { LabCodexModal } from "../components/lab/LabCodexModal";
import { LabDailyLogView } from "../components/lab/LabDailyLogView";
import { LabExportModal } from "../components/lab/LabExportModal";
import {
  ActivePill,
  AnimatedNumber,
  DocumentStage,
  MotionCollapse,
  StaggerItem,
} from "../components/Motion";
import "../components/lab/lab-print.css";

type LabWorkspaceTab = "daily" | "library";
type LabRightMode = "preview" | "edit" | "logs";

const WET_GROUP_ORDER = [
  "组织染色",
  "蛋白与免疫",
  "分子生物学",
  "细胞培养与原代提取",
  "细胞培养",
  "动物模型与鉴定",
];

const DRY_GROUP_ORDER = [
  "生物信息学",
  "数据科学",
  "计算建模",
  "计算与方法学",
  "评测基准",
];

function groupSopsByDomain(
  items: LabSop[],
  preferredOrder: string[],
  isEn: boolean,
): Array<{ groupName: string; items: LabSop[] }> {
  const buckets = new Map<string, LabSop[]>();
  for (const item of items) {
    const key = formatSopGroupName(item.groupName || "", isEn);
    const list = buckets.get(key) ?? [];
    list.push(item);
    buckets.set(key, list);
  }

  const orderIndex = new Map<string, number>();
  preferredOrder.forEach((name, idx) =>
    orderIndex.set(formatSopGroupName(name, isEn), idx),
  );

  return Array.from(buckets.entries())
    .sort(([a], [b]) => {
      const ia = orderIndex.get(a);
      const ib = orderIndex.get(b);
      if (ia !== undefined && ib !== undefined) return ia - ib;
      if (ia !== undefined) return -1;
      if (ib !== undefined) return 1;
      return a.localeCompare(b, isEn ? "en-US" : "zh-CN");
    })
    .map(([groupName, groupItems]) => ({ groupName, items: groupItems }));
}

function isDraftSop(sop: LabSop): boolean {
  return (
    sop.version.toLowerCase().includes("draft") ||
    sop.tags.some((t) => t.includes("待校准") || t.includes("待完善"))
  );
}

function buildSopMarkdown(sop: LabSop, locale: AppLocale): string {
  const isEn = locale === "en";
  if (isEn) {
    const lines: string[] = [
      `# ${sop.title}`,
      "",
      `- **Category**: ${sop.category === "wet" ? "Wet Lab" : "Dry Lab"} / ${formatSopGroupName(sop.groupName, true)}`,
      `- **Version**: ${sop.version} · **Updated**: ${sop.updatedAt.slice(0, 10)}`,
      sop.tags.length > 0 ? `- **Tags**: ${sop.tags.join(", ")}` : "",
      "",
      "## Summary",
      sop.summary || "(None)",
      "",
      "## Objective",
      sop.objective || "(None)",
      "",
      "## Principle",
      sop.principle || "(None)",
      "",
      `## ${sop.category === "wet" ? "Applicable Sample Types" : "Applicable Data Types"}`,
      sop.sampleTypes || "(None)",
      "",
      `## ${sop.category === "wet" ? "Reagents & Consumables" : "Compute Environment & Dependencies"}`,
      sop.reagentsOrEnv || "(None)",
      "",
      "## Standard Procedure",
      "",
    ].filter((x) => x !== undefined);

    for (const s of sop.steps) {
      lines.push(`### Step ${s.step} · ${s.title}`);
      if (s.purpose) lines.push(`- **Purpose**: ${s.purpose}`);
      if (s.operation) lines.push(`- **Operation**: ${s.operation}`);
      if (s.params) lines.push(`- **Parameters**: ${s.params}`);
      if (s.notes) lines.push(`- **Notes**: ${s.notes}`);
      lines.push("");
    }
    return lines.join("\n");
  }

  const lines: string[] = [
    `# ${sop.title}`,
    "",
    `- **分类**：${sop.category === "wet" ? "湿实验 Wet Lab" : "干实验 Dry Lab"} / ${sop.groupName}`,
    `- **版本**：${sop.version} · **更新时间**：${sop.updatedAt.slice(0, 10)}`,
    sop.tags.length > 0 ? `- **标签**：${sop.tags.join(", ")}` : "",
    "",
    "## 实验简介",
    sop.summary || "（无）",
    "",
    "## 实验目的",
    sop.objective || "（无）",
    "",
    "## 实验原理",
    sop.principle || "（无）",
    "",
    `## ${sop.category === "wet" ? "适用样本类型" : "适用数据类型"}`,
    sop.sampleTypes || "（无）",
    "",
    `## ${sop.category === "wet" ? "试剂与耗材" : "计算环境与依赖"}`,
    sop.reagentsOrEnv || "（无）",
    "",
    "## 标准实验流程",
    "",
  ].filter((x) => x !== undefined);

  for (const s of sop.steps) {
    lines.push(`### Step ${s.step} · ${s.title}`);
    if (s.purpose) lines.push(`- **目的**：${s.purpose}`);
    if (s.operation) lines.push(`- **操作**：${s.operation}`);
    if (s.params) lines.push(`- **参数**：${s.params}`);
    if (s.notes) lines.push(`- **注意事项**：${s.notes}`);
    lines.push("");
  }
  return lines.join("\n");
}

function renderReagentLine(line: string) {
  const match = line.match(/^((?:【[^】]+】|\[[^\]]+\]))\s*(.*)$/);
  if (match) {
    return (
      <span>
        <span className="font-semibold text-[var(--text-primary)]">{match[1]}</span>
        {match[2] ? ` ${match[2]}` : ""}
      </span>
    );
  }
  return <span>{line}</span>;
}

export function LabCenterPage({ onNavigate, navContext }: PageProps) {
  const { locale, isEn, tr, fmtDate } = useI18n();
  const [workspaceTab, setWorkspaceTab] = useState<LabWorkspaceTab>(() =>
    navContext?.sopId || navContext?.labTab === "library" ? "library" : "daily",
  );
  const [sops, setSops] = useState<LabSop[]>([]);
  const [logs, setLogs] = useState<LabLog[]>([]);
  const [timelineEvents, setTimelineEvents] = useState<TimelineEvent[]>([]);
  const [loading, setLoading] = useState(true);
  const [savingSop, setSavingSop] = useState(false);
  const [syncingBuiltin, setSyncingBuiltin] = useState(false);
  const [importingMd, setImportingMd] = useState(false);

  const [searchQuery, setSearchQuery] = useState("");
  const [wetExpanded, setWetExpanded] = useState(true);
  const [dryExpanded, setDryExpanded] = useState(true);
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});

  const [selectedSopId, setSelectedSopId] = useState<string | null>(
    navContext?.sopId ?? null,
  );
  const [creatingNew, setCreatingNew] = useState(false);
  const [newCategory, setNewCategory] = useState<LabCategory>("wet");
  const [rightMode, setRightMode] = useState<LabRightMode>("preview");
  const [codexOpen, setCodexOpen] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
  const [exportPresetDate, setExportPresetDate] = useState<string | null>(null);
  const [toastMsg, setToastMsg] = useState<string | null>(null);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);

  const mdImportInputRef = useRef<HTMLInputElement | null>(null);

  const showToast = useCallback((msg: string) => {
    setToastMsg(msg);
    window.setTimeout(() => {
      setToastMsg((curr) => (curr === msg ? null : curr));
    }, 3400);
  }, []);

  const loadSopsAndTimeline = useCallback(async () => {
    setLoading(true);
    setErrorBanner(null);
    try {
      const [sopData, tlData] = await Promise.all([
        labSopList(),
        timelineList().catch(() => [] as TimelineEvent[]),
      ]);
      setSops(sopData);
      setTimelineEvents(tlData);
      setSelectedSopId((curr) => {
        if (navContext?.sopId && sopData.some((s) => s.id === navContext.sopId)) {
          return navContext.sopId;
        }
        if (curr && sopData.some((s) => s.id === curr)) return curr;
        return sopData[0]?.id ?? null;
      });
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [navContext?.sopId]);

  const loadLogsForSop = useCallback(async (sopId: string | null) => {
    if (!sopId) {
      setLogs([]);
      return;
    }
    try {
      const list = await labLogList({ sopId });
      setLogs(list);
    } catch {
      setLogs([]);
    }
  }, []);

  useEffect(() => {
    void loadSopsAndTimeline();
  }, [loadSopsAndTimeline]);

  useEffect(() => {
    if (navContext?.sopId) {
      setWorkspaceTab("library");
      setSelectedSopId(navContext.sopId);
      setCreatingNew(false);
      setRightMode("preview");
    } else if (navContext?.labTab === "library") {
      setWorkspaceTab("library");
    } else if (navContext?.labTab === "daily" || navContext?.labDate || navContext?.logId) {
      setWorkspaceTab("daily");
    }
  }, [navContext?.sopId, navContext?.labTab, navContext?.labDate, navContext?.logId]);

  useEffect(() => {
    void loadLogsForSop(selectedSopId);
  }, [selectedSopId, loadLogsForSop]);

  const filteredSops = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return sops;
    return sops.filter((s) => {
      const stepHay = s.steps
        .map((st) => `${st.title} ${st.operation} ${st.params} ${st.notes}`)
        .join(" ");
      const displayGroup = formatSopGroupName(s.groupName || "", isEn);
      const hay = `${s.title} ${s.groupName} ${displayGroup} ${s.tags.join(" ")} ${s.summary} ${s.reagentsOrEnv} ${stepHay}`.toLowerCase();
      return hay.includes(q);
    });
  }, [sops, searchQuery, isEn]);

  const wetSops = useMemo(
    () => filteredSops.filter((s) => s.category === "wet"),
    [filteredSops],
  );
  const drySops = useMemo(
    () => filteredSops.filter((s) => s.category === "dry"),
    [filteredSops],
  );

  const wetGroups = useMemo(
    () => groupSopsByDomain(wetSops, WET_GROUP_ORDER, isEn),
    [wetSops, isEn],
  );
  const dryGroups = useMemo(
    () => groupSopsByDomain(drySops, DRY_GROUP_ORDER, isEn),
    [drySops, isEn],
  );

  const activeSop = useMemo(
    () => sops.find((s) => s.id === selectedSopId) ?? null,
    [sops, selectedSopId],
  );

  function toggleGroup(key: string) {
    setCollapsedGroups((prev) => ({ ...prev, [key]: !prev[key] }));
  }

  function handleOpenSopFromDaily(sopId: string) {
    setSelectedSopId(sopId);
    setCreatingNew(false);
    setRightMode("preview");
    setWorkspaceTab("library");
  }

  async function handleSaveSop(payload: LabSopInput) {
    setSavingSop(true);
    try {
      const saved = await labSopUpsert(payload);
      await loadSopsAndTimeline();
      setSelectedSopId(saved.id);
      setCreatingNew(false);
      setRightMode("preview");
      showToast(tr("已保存 SOP「{title}」", 'Saved SOP "{title}"', { title: saved.title }));
    } finally {
      setSavingSop(false);
    }
  }

  async function handleDeleteSop(id: string) {
    await labSopDelete(id);
    setCreatingNew(false);
    setRightMode("preview");
    await loadSopsAndTimeline();
    showToast(tr("已删除该 SOP", "SOP deleted"));
  }

  async function handleSyncBuiltinSops() {
    if (!isTauriRuntime()) {
      setErrorBanner(
        tr(
          "请在桌面端执行内置 SOP 导入。",
          "Built-in SOP import is only available in the desktop app.",
        ),
      );
      return;
    }
    setSyncingBuiltin(true);
    setErrorBanner(null);
    try {
      const report = await labSopSyncBuiltin();
      await loadSopsAndTimeline();
      if (report.inserted > 0) {
        showToast(
          tr(
            "已导入 {inserted} 份内置 SOP（保留已有 {skipped} 份）",
            "Imported {inserted} built-in SOPs ({skipped} existing kept)",
            { inserted: report.inserted, skipped: report.skipped },
          ),
        );
      } else {
        showToast(
          tr(
            "内置 {total} 份 SOP 均已存在",
            "All {total} built-in SOPs are already imported",
            { total: report.total },
          ),
        );
      }
    } catch (err) {
      setErrorBanner(
        tr("导入内置 SOP 失败：{err}", "Failed to import built-in SOPs: {err}", {
          err: err instanceof Error ? err.message : String(err),
        }),
      );
    } finally {
      setSyncingBuiltin(false);
    }
  }

  async function handleImportLocalMarkdownFiles(e: React.ChangeEvent<HTMLInputElement>) {
    const fileList = e.target.files;
    if (!fileList || fileList.length === 0) return;
    const files = Array.from(fileList);
    e.target.value = "";

    setImportingMd(true);
    setErrorBanner(null);
    try {
      const created: LabSop[] = [];
      for (const file of files) {
        const text = await file.text();
        const stem = file.name.replace(/\.(md|markdown|txt)$/i, "");
        const draft = parseMarkdownToSopDraft(stem, text, activeSop?.category ?? "wet", locale);
        const saved = await labSopUpsert(draft);
        created.push(saved);
      }
      await loadSopsAndTimeline();
      if (created.length > 0) {
        setSelectedSopId(created[0].id);
        setCreatingNew(false);
        setRightMode("preview");
        setWorkspaceTab("library");
        showToast(
          created.length === 1
            ? tr("已导入「{title}」", 'Imported "{title}"', { title: created[0].title })
            : tr("已导入 {count} 份 Markdown SOP", "Imported {count} Markdown SOPs", {
                count: created.length,
              }),
        );
      }
    } catch (err) {
      setErrorBanner(
        tr("导入 Markdown 失败：{err}", "Failed to import Markdown: {err}", {
          err: err instanceof Error ? err.message : String(err),
        }),
      );
    } finally {
      setImportingMd(false);
    }
  }

  async function handleUpsertLog(payload: LabLogInput) {
    await labLogUpsert(payload);
    await loadLogsForSop(selectedSopId);
    showToast(tr("实验记录已保存", "Lab log saved"));
  }

  async function handleDeleteLog(id: string) {
    await labLogDelete(id);
    await loadLogsForSop(selectedSopId);
    showToast(tr("实验记录已删除", "Lab log deleted"));
  }

  function handleExportMarkdown() {
    if (!activeSop) return;
    const md = buildSopMarkdown(activeSop, locale);
    const blob = new Blob([md], { type: "text/markdown;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${activeSop.title.replace(/[\\/:*?"<>|]/g, "_")}_${activeSop.version}.md`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
    showToast(tr("已导出 Markdown", "Exported Markdown"));
  }

  function handleExportPdf() {
    if (!activeSop) return;
    setRightMode("preview");
    window.setTimeout(() => {
      window.print();
    }, 100);
  }

  const sampleChips = useMemo(() => {
    if (!activeSop?.sampleTypes) return [];
    return activeSop.sampleTypes
      .split(/[,，、;；\n]/)
      .map((s) => s.trim())
      .filter(Boolean);
  }, [activeSop]);

  const reagentLines = useMemo(() => {
    if (!activeSop?.reagentsOrEnv) return [];
    return activeSop.reagentsOrEnv
      .split(/\n/)
      .map((s) => s.trim())
      .filter(Boolean);
  }, [activeSop]);

  const activeIsDraft = activeSop ? isDraftSop(activeSop) : false;

  return (
    <div className="orion-lab-root flex h-full w-full flex-col gap-3 overflow-hidden bg-[var(--bg-canvas)] p-4 text-[var(--text-primary)]">
      <input
        ref={mdImportInputRef}
        type="file"
        accept=".md,.markdown,.txt"
        multiple
        onChange={(e) => void handleImportLocalMarkdownFiles(e)}
        className="hidden"
      />

      {/* TOP WORKSPACE TAB BAR */}
      <div className="orion-lab-no-print flex flex-wrap items-center justify-between gap-2">
        <div className="inline-flex items-center gap-0.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-1 shadow-xs">
          {(
            [
              {
                id: "daily" as LabWorkspaceTab,
                label: tr("今日实验", "Today's Lab"),
                icon: CalendarCheck2,
              },
              {
                id: "library" as LabWorkspaceTab,
                label: tr("SOP 知识库", "SOP Library"),
                icon: BookOpen,
                count: sops.length,
              },
            ] as Array<{
              id: LabWorkspaceTab;
              label: string;
              icon: typeof BookOpen;
              count?: number;
            }>
          ).map((tab) => {
            const TabIcon = tab.icon;
            const active = workspaceTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                data-ripple=""
                onClick={() => setWorkspaceTab(tab.id)}
                className={`relative inline-flex h-8 items-center gap-1.5 rounded-lg px-3.5 text-xs font-medium transition-colors ${
                  active
                    ? "text-white"
                    : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                }`}
              >
                {active && (
                  <ActivePill
                    layoutId="lab-workspace-tab"
                    className="pointer-events-none absolute inset-0 rounded-lg bg-[var(--accent)] shadow-xs"
                  />
                )}
                <span className="relative z-10 inline-flex items-center gap-1.5">
                  <TabIcon className="h-3.5 w-3.5" />
                  <span>{tab.label}</span>
                  {tab.count !== undefined && (
                    <span
                      className={`rounded-md px-1.5 py-0.5 text-[10px] tabular-nums ${
                        active
                          ? "bg-white/20 text-white"
                          : "bg-[var(--bg-canvas)] text-[var(--text-muted)]"
                      }`}
                    >
                      <AnimatedNumber value={tab.count} />
                    </span>
                  )}
                </span>
              </button>
            );
          })}
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            data-ripple=""
            onClick={() => {
              setExportPresetDate(null);
              setExportOpen(true);
            }}
            className="inline-flex h-8 items-center gap-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:border-[var(--accent)] hover:text-[var(--accent)]"
          >
            <Download className="h-3.5 w-3.5" />
            {tr("导出实验记录", "Export Records")}
          </button>
          <button
            type="button"
            onClick={() => window.dispatchEvent(new Event("orion:open-research-lines"))}
            className="inline-flex h-8 items-center gap-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:border-[var(--accent)] hover:text-[var(--accent)]"
          >
            <GitBranch className="h-3.5 w-3.5" />
            {tr("研究线", "Research Lines")}
          </button>
        </div>
      </div>

      {errorBanner && (
        <div className="orion-lab-no-print flex items-center justify-between gap-2 rounded-xl border border-red-500/35 bg-red-500/10 px-4 py-2 text-xs text-[var(--danger,#ef4444)]">
          <span>{errorBanner}</span>
          <button
            type="button"
            onClick={() => void loadSopsAndTimeline()}
            className="rounded-md bg-red-500/15 px-2.5 py-0.5 font-medium hover:bg-red-500/25"
          >
            {tr("重试", "Retry")}
          </button>
        </div>
      )}
      {toastMsg && (
        <div className="orion-lab-no-print rounded-xl border border-emerald-500/35 bg-emerald-500/10 px-4 py-2 text-xs text-[var(--emerald,#10b981)]">
          {toastMsg}
        </div>
      )}

      <DocumentStage docKey={workspaceTab} className="flex min-h-0 flex-1 overflow-hidden">
        {workspaceTab === "daily" ? (
          <LabDailyLogView
            sops={sops}
            timelineEvents={timelineEvents}
            initialDate={navContext?.labDate ?? null}
            highlightLogId={navContext?.logId ?? null}
            onOpenSop={handleOpenSopFromDaily}
            onJumpTimeline={() => onNavigate("timeline")}
            onLogsMutated={() => void loadLogsForSop(selectedSopId)}
            onOpenExport={(presetDate) => {
              setExportPresetDate(presetDate ?? null);
              setExportOpen(true);
            }}
            showToast={showToast}
          />
        ) : (
          <div className="flex min-h-0 flex-1 gap-4 overflow-hidden">
            <aside className="orion-lab-no-print flex h-full w-[276px] shrink-0 flex-col rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5 shadow-xs">
              <div className="mb-3 flex items-center justify-between">
                <h2 className="text-sm font-bold tracking-tight text-[var(--text-primary)]">
                  {tr("SOP 目录", "SOP Catalog")}
                </h2>
                <span className="rounded-md bg-[var(--bg-canvas)] px-2 py-0.5 text-[11px] tabular-nums text-[var(--text-muted)]">
                  <AnimatedNumber value={filteredSops.length} />/<AnimatedNumber value={sops.length} />
                </span>
              </div>

              <div className="relative mb-3">
                <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder={tr("搜名称、试剂、参数、标签...", "Search title, reagents, params, tags...")}
                  className="h-8 w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] pr-2.5 pl-8 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none focus:border-[var(--accent)]"
                />
              </div>

              <div className="flex-1 space-y-3 overflow-y-auto pr-0.5">
                <div>
                  <button
                    type="button"
                    onClick={() => setWetExpanded((v) => !v)}
                    className="flex w-full items-center gap-1.5 px-1.5 py-1 text-xs font-semibold text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                  >
                    {wetExpanded ? (
                      <ChevronDown className="h-3.5 w-3.5" />
                    ) : (
                      <ChevronRight className="h-3.5 w-3.5" />
                    )}
                    <FlaskConical className="h-3.5 w-3.5 text-sky-400" />
                    <span>{tr("湿实验 Wet Lab", "Wet Lab")}</span>
                    <span className="ml-auto text-[11px] tabular-nums opacity-75">
                      <AnimatedNumber value={wetSops.length} />
                    </span>
                  </button>

                  <MotionCollapse open={wetExpanded}>
                    <div className="mt-1 space-y-2">
                      {wetGroups.map(({ groupName, items }) => {
                        const groupKey = `wet:${groupName}`;
                        const isGroupCollapsed =
                          Boolean(collapsedGroups[groupKey]) && !searchQuery.trim();
                        return (
                          <div key={groupKey} className="pl-1">
                            <button
                              type="button"
                              onClick={() => toggleGroup(groupKey)}
                              className="flex w-full items-center gap-1 px-1.5 py-0.5 text-[11px] font-medium text-[var(--text-muted)] hover:text-[var(--text-secondary)]"
                            >
                              {isGroupCollapsed ? (
                                <ChevronRight className="h-3 w-3 opacity-70" />
                              ) : (
                                <ChevronDown className="h-3 w-3 opacity-70" />
                              )}
                              <span className="truncate">{groupName}</span>
                              <span className="ml-auto tabular-nums opacity-65">
                                {items.length}
                              </span>
                            </button>

                            <MotionCollapse open={!isGroupCollapsed}>
                              <div className="mt-0.5 space-y-0.5 border-l border-[var(--border-subtle)] pl-2">
                                {items.map((sop) => {
                                  const active = !creatingNew && selectedSopId === sop.id;
                                  const draft = isDraftSop(sop);
                                  return (
                                    <button
                                      key={sop.id}
                                      type="button"
                                      title={sop.title}
                                      onClick={() => {
                                        setSelectedSopId(sop.id);
                                        setCreatingNew(false);
                                        if (rightMode === "edit") setRightMode("preview");
                                      }}
                                      className={`flex w-full items-center justify-between gap-1.5 rounded-xl px-2.5 py-1.5 text-left text-xs transition-colors ${
                                        active
                                          ? "bg-[var(--accent-soft)] font-semibold text-[var(--accent)]"
                                          : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                                      }`}
                                    >
                                      <span className="truncate">{sop.title}</span>
                                      {draft && (
                                        <span
                                          title={tr(
                                            "含待校准/待完善项",
                                            "Contains items pending calibration / refinement",
                                          )}
                                          className="shrink-0 rounded bg-amber-500/15 px-1 py-0.5 text-[9px] font-medium text-amber-500"
                                        >
                                          {tr("待校", "Draft")}
                                        </span>
                                      )}
                                    </button>
                                  );
                                })}
                              </div>
                            </MotionCollapse>
                          </div>
                        );
                      })}
                      {wetSops.length === 0 && (
                        <div className="px-3 py-1.5 text-[11px] text-[var(--text-muted)]">
                          {tr("暂无匹配条目", "No matching items")}
                        </div>
                      )}
                    </div>
                  </MotionCollapse>
                </div>

                <div>
                  <button
                    type="button"
                    onClick={() => setDryExpanded((v) => !v)}
                    className="flex w-full items-center gap-1.5 px-1.5 py-1 text-xs font-semibold text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                  >
                    {dryExpanded ? (
                      <ChevronDown className="h-3.5 w-3.5" />
                    ) : (
                      <ChevronRight className="h-3.5 w-3.5" />
                    )}
                    <Cpu className="h-3.5 w-3.5 text-violet-400" />
                    <span>{tr("干实验 Dry Lab", "Dry Lab")}</span>
                    <span className="ml-auto text-[11px] tabular-nums opacity-75">
                      <AnimatedNumber value={drySops.length} />
                    </span>
                  </button>

                  <MotionCollapse open={dryExpanded}>
                    <div className="mt-1 space-y-2">
                      {dryGroups.map(({ groupName, items }) => {
                        const groupKey = `dry:${groupName}`;
                        const isGroupCollapsed =
                          Boolean(collapsedGroups[groupKey]) && !searchQuery.trim();
                        return (
                          <div key={groupKey} className="pl-1">
                            <button
                              type="button"
                              onClick={() => toggleGroup(groupKey)}
                              className="flex w-full items-center gap-1 px-1.5 py-0.5 text-[11px] font-medium text-[var(--text-muted)] hover:text-[var(--text-secondary)]"
                            >
                              {isGroupCollapsed ? (
                                <ChevronRight className="h-3 w-3 opacity-70" />
                              ) : (
                                <ChevronDown className="h-3 w-3 opacity-70" />
                              )}
                              <span className="truncate">{groupName}</span>
                              <span className="ml-auto tabular-nums opacity-65">
                                {items.length}
                              </span>
                            </button>

                            <MotionCollapse open={!isGroupCollapsed}>
                              <div className="mt-0.5 space-y-0.5 border-l border-[var(--border-subtle)] pl-2">
                                {items.map((sop) => {
                                  const active = !creatingNew && selectedSopId === sop.id;
                                  return (
                                    <button
                                      key={sop.id}
                                      type="button"
                                      title={sop.title}
                                      onClick={() => {
                                        setSelectedSopId(sop.id);
                                        setCreatingNew(false);
                                        if (rightMode === "edit") setRightMode("preview");
                                      }}
                                      className={`flex w-full items-center justify-between rounded-xl px-2.5 py-1.5 text-left text-xs transition-colors ${
                                        active
                                          ? "bg-[var(--accent-soft)] font-semibold text-[var(--accent)]"
                                          : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                                      }`}
                                    >
                                      <span className="truncate">{sop.title}</span>
                                    </button>
                                  );
                                })}
                              </div>
                            </MotionCollapse>
                          </div>
                        );
                      })}
                      {drySops.length === 0 && (
                        <div className="px-3 py-1.5 text-[11px] text-[var(--text-muted)]">
                          {tr("暂无匹配条目", "No matching items")}
                        </div>
                      )}
                    </div>
                  </MotionCollapse>
                </div>
              </div>

              <div className="mt-3 space-y-2 border-t border-[var(--border-subtle)] pt-3">
                <button
                  type="button"
                  onClick={() => {
                    setNewCategory(activeSop?.category ?? "wet");
                    setCreatingNew(true);
                    setRightMode("edit");
                  }}
                  className="flex h-9 w-full items-center justify-center gap-1.5 rounded-xl border border-dashed border-[var(--border-strong)] bg-[var(--bg-canvas)]/50 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:border-[var(--accent)] hover:text-[var(--accent)]"
                >
                  <Plus className="h-3.5 w-3.5" />
                  {tr("新建 SOP", "New SOP")}
                </button>

                <div className="grid grid-cols-2 gap-1.5">
                  <button
                    type="button"
                    disabled={syncingBuiltin}
                    onClick={() => void handleSyncBuiltinSops()}
                    title={tr(
                      "补全内置湿/干实验 SOP 模板（不覆盖个人修改）",
                      "Import built-in wet/dry lab SOP templates without overwriting edits",
                    )}
                    className="inline-flex h-8 items-center justify-center gap-1 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2 text-[11px] font-medium text-[var(--text-secondary)] transition-colors hover:border-[var(--accent)] hover:text-[var(--accent)] disabled:opacity-50"
                  >
                    {syncingBuiltin ? (
                      <Loader2 className="h-3 w-3 animate-spin" />
                    ) : (
                      <BookOpen className="h-3 w-3" />
                    )}
                    <span className="truncate">{tr("导入内置库", "Built-in SOPs")}</span>
                  </button>

                  <button
                    type="button"
                    disabled={importingMd}
                    onClick={() => mdImportInputRef.current?.click()}
                    title={tr("导入本地 .md 文件为 SOP", "Import local .md files as SOPs")}
                    className="inline-flex h-8 items-center justify-center gap-1 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2 text-[11px] font-medium text-[var(--text-secondary)] transition-colors hover:border-[var(--accent)] hover:text-[var(--accent)] disabled:opacity-50"
                  >
                    {importingMd ? (
                      <Loader2 className="h-3 w-3 animate-spin" />
                    ) : (
                      <FileUp className="h-3 w-3" />
                    )}
                    <span className="truncate">{tr("导入 MD", "Import MD")}</span>
                  </button>
                </div>
              </div>
            </aside>

            <main className="orion-lab-printable flex min-w-0 flex-1 flex-col overflow-y-auto pr-1">
              {loading ? (
                <div className="flex flex-1 items-center justify-center gap-2 text-xs text-[var(--text-muted)]">
                  <Loader2 className="h-4 w-4 animate-spin text-[var(--accent)]" />
                  {tr("载入中...", "Loading...")}
                </div>
              ) : creatingNew ? (
                <DocumentStage docKey="new-sop">
                  <SopEditorView
                    key="new-sop"
                    initialSop={null}
                    defaultCategory={newCategory}
                    saving={savingSop}
                    onSave={handleSaveSop}
                    onCancel={() => {
                      setCreatingNew(false);
                      setRightMode("preview");
                    }}
                  />
                </DocumentStage>
              ) : !activeSop ? (
                <div className="flex flex-1 flex-col items-center justify-center rounded-2xl border border-dashed border-[var(--border-subtle)] bg-[var(--bg-surface)] p-10 text-center">
                  <FlaskConical className="mb-3 h-9 w-9 text-[var(--text-muted)]/40" />
                  <h3 className="text-sm font-semibold text-[var(--text-primary)]">
                    {tr("暂无 SOP", "No SOPs Yet")}
                  </h3>
                  <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
                    <button
                      type="button"
                      disabled={syncingBuiltin}
                      onClick={() => void handleSyncBuiltinSops()}
                      className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--accent)] px-4 py-2 text-xs font-semibold text-white hover:opacity-90 disabled:opacity-50"
                    >
                      {syncingBuiltin ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <BookOpen className="h-3.5 w-3.5" />
                      )}
                      {tr("导入内置库", "Import Built-in")}
                    </button>
                    <button
                      type="button"
                      onClick={() => mdImportInputRef.current?.click()}
                      className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-4 py-2 text-xs font-medium text-[var(--text-primary)] hover:border-[var(--accent)]"
                    >
                      <FileUp className="h-3.5 w-3.5" />
                      {tr("导入 MD", "Import MD")}
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setCreatingNew(true);
                        setRightMode("edit");
                      }}
                      className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-4 py-2 text-xs font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                    >
                      <Plus className="h-3.5 w-3.5" />
                      {tr("新建 SOP", "New SOP")}
                    </button>
                  </div>
                </div>
              ) : (
                <DocumentStage docKey={activeSop.id} className="space-y-4 pb-6">
                  <header className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-5 py-4 shadow-xs">
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <div className="flex flex-wrap items-center gap-2.5">
                        <h1 className="text-xl font-bold tracking-tight text-[var(--text-primary)]">
                          {activeSop.title}
                        </h1>
                        <span
                          className={`rounded-full px-2.5 py-0.5 text-xs font-medium ${
                            activeSop.category === "wet"
                              ? "bg-sky-500/15 text-sky-400"
                              : "bg-violet-500/15 text-violet-400"
                          }`}
                        >
                          {activeSop.category === "wet"
                            ? tr("湿实验", "Wet Lab")
                            : tr("干实验", "Dry Lab")}
                        </span>
                        {activeSop.groupName && (
                          <span className="rounded-full bg-[var(--accent-soft)] px-2.5 py-0.5 text-xs font-medium text-[var(--accent)]">
                            {formatSopGroupName(activeSop.groupName, isEn)}
                          </span>
                        )}
                        <span className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2 py-0.5 font-mono text-[11px] text-[var(--text-muted)]">
                          {activeSop.version || "v1.0"}
                        </span>
                        <span className="text-xs text-[var(--text-muted)] tabular-nums">
                          {tr("更新 {date}", "Updated {date}", {
                            date: fmtDate(activeSop.updatedAt),
                          })}
                        </span>
                      </div>
                    </div>

                    {activeIsDraft && (
                      <div className="mt-3 flex items-center gap-2 rounded-xl border border-amber-500/35 bg-amber-500/10 px-3.5 py-2 text-xs text-amber-500">
                        <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                        <span>
                          {tr(
                            "含待校准参数，正式实验前请在编辑模式核对。",
                            "Contains parameters pending calibration. Review in Edit mode before running.",
                          )}
                        </span>
                      </div>
                    )}

                    <div className="orion-lab-no-print mt-3 flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-1.5">
                        {activeSop.tags.map((tag) => (
                          <span
                            key={tag}
                            className="rounded-full border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-0.5 text-[11px] text-[var(--text-secondary)]"
                          >
                            #{tag}
                          </span>
                        ))}
                      </div>

                      <div className="flex flex-wrap items-center gap-1.5">
                        <div className="inline-flex items-center gap-0.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-0.5">
                          {(
                            [
                              { id: "preview" as LabRightMode, label: tr("预览", "Preview"), icon: Eye },
                              { id: "edit" as LabRightMode, label: tr("编辑", "Edit"), icon: Edit3 },
                              {
                                id: "logs" as LabRightMode,
                                label: tr("记录", "Logs"),
                                icon: ClipboardList,
                              },
                            ] as const
                          ).map((m) => {
                            const ModeIcon = m.icon;
                            const active = rightMode === m.id;
                            return (
                              <button
                                key={m.id}
                                type="button"
                                data-ripple=""
                                onClick={() => setRightMode(m.id)}
                                className={`relative inline-flex h-7 items-center gap-1.5 rounded-[9px] px-3 text-xs font-medium transition-colors ${
                                  active
                                    ? "text-white"
                                    : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                                }`}
                              >
                                {active && (
                                  <ActivePill
                                    layoutId="lab-mode-pill"
                                    className="pointer-events-none absolute inset-0 rounded-[9px] bg-[var(--accent)] shadow-xs"
                                  />
                                )}
                                <span className="relative z-10 inline-flex items-center gap-1.5">
                                  <ModeIcon className="h-3.5 w-3.5" />
                                  <span>{m.label}</span>
                                  {m.id === "logs" && (
                                    <span className="tabular-nums">
                                      (<AnimatedNumber value={logs.length} />)
                                    </span>
                                  )}
                                </span>
                              </button>
                            );
                          })}
                        </div>

                        <button
                          type="button"
                          data-ripple=""
                          onClick={handleExportMarkdown}
                          className="orion-btn-secondary h-8 rounded-xl px-3 text-xs"
                        >
                          <Download className="h-3.5 w-3.5" />
                          {tr("导出 MD", "Export MD")}
                        </button>

                        <button
                          type="button"
                          data-ripple=""
                          onClick={handleExportPdf}
                          className="orion-btn-secondary h-8 rounded-xl px-3 text-xs"
                        >
                          <Printer className="h-3.5 w-3.5" />
                          {tr("导出 PDF", "Export PDF")}
                        </button>

                        <button
                          type="button"
                          data-ripple=""
                          onClick={() => setCodexOpen(true)}
                          className="inline-flex h-8 items-center gap-1.5 rounded-xl border border-[var(--accent)]/45 bg-[var(--accent-soft)] px-3 text-xs font-semibold text-[var(--accent)] transition-all hover:opacity-90 active:scale-[0.965]"
                        >
                          <Sparkles className="h-3.5 w-3.5" />
                          {tr("AI 审阅", "AI Review")}
                        </button>
                      </div>
                    </div>
                  </header>

                  {rightMode === "preview" && (
                    <div className="space-y-4">
                      <section className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 shadow-xs">
                        <h2 className="text-sm font-bold text-[var(--text-primary)]">
                          {tr("实验简介", "Summary")}
                        </h2>
                        <p className="mt-2 whitespace-pre-wrap text-xs leading-6 text-[var(--text-secondary)]">
                          {activeSop.summary || "—"}
                        </p>
                      </section>

                      <section className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 shadow-xs">
                        <h2 className="text-sm font-bold text-[var(--text-primary)]">
                          {tr("实验目的", "Objective")}
                        </h2>
                        <p className="mt-2 whitespace-pre-wrap text-xs leading-6 text-[var(--text-secondary)]">
                          {activeSop.objective || "—"}
                        </p>
                      </section>

                      <section className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 shadow-xs">
                        <h2 className="text-sm font-bold text-[var(--text-primary)]">
                          {tr("实验原理", "Principle")}
                        </h2>
                        <p className="mt-2 whitespace-pre-wrap text-xs leading-6 text-[var(--text-secondary)]">
                          {activeSop.principle || "—"}
                        </p>
                      </section>

                      <section className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 shadow-xs">
                        <div className="flex items-center justify-between">
                          <h2 className="text-sm font-bold text-[var(--text-primary)]">
                            {activeSop.category === "wet"
                              ? tr("适用样本类型", "Applicable Sample Types")
                              : tr("适用数据类型", "Applicable Data Types")}
                          </h2>
                          <button
                            type="button"
                            onClick={() => setRightMode("edit")}
                            className="orion-lab-no-print rounded-lg border border-[var(--border-subtle)] px-2.5 py-1 text-[11px] text-[var(--text-muted)] hover:border-[var(--accent)] hover:text-[var(--text-primary)]"
                          >
                            {tr("编辑", "Edit")}
                          </button>
                        </div>
                        <div className="mt-3 flex flex-wrap gap-2">
                          {sampleChips.length > 0 ? (
                            sampleChips.map((chip) => (
                              <span
                                key={chip}
                                className="rounded-full border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 py-1 text-xs font-medium text-[var(--text-secondary)]"
                              >
                                {chip}
                              </span>
                            ))
                          ) : (
                            <span className="text-xs text-[var(--text-muted)]">
                              {tr("未指定", "Not specified")}
                            </span>
                          )}
                        </div>
                      </section>

                      <section className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 shadow-xs">
                        <h2 className="text-sm font-bold text-[var(--text-primary)]">
                          {activeSop.category === "wet"
                            ? tr("试剂、耗材与设备", "Reagents, Consumables & Equipment")
                            : tr("计算环境与依赖", "Compute Environment & Dependencies")}
                        </h2>
                        {reagentLines.length > 0 ? (
                          <div className="mt-2.5 space-y-1.5 text-xs leading-relaxed text-[var(--text-secondary)]">
                            {reagentLines.map((line, i) => (
                              <div key={i} className="flex items-start gap-2">
                                <span className="mt-2 h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--accent)]" />
                                {renderReagentLine(line)}
                              </div>
                            ))}
                          </div>
                        ) : (
                          <p className="mt-2 text-xs text-[var(--text-muted)]">—</p>
                        )}
                      </section>

                      <section className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 shadow-xs">
                        <div className="mb-4 flex items-center justify-between">
                          <h2 className="text-sm font-bold text-[var(--text-primary)]">
                            {tr("标准实验流程", "Standard Procedure")}
                          </h2>
                          <span className="text-xs tabular-nums text-[var(--text-muted)]">
                            <AnimatedNumber value={activeSop.steps.length} />{" "}
                            {tr("步", "steps")}
                          </span>
                        </div>

                        {activeSop.steps.length === 0 ? (
                          <p className="text-xs text-[var(--text-muted)]">
                            {tr("暂无步骤", "No steps yet")}
                          </p>
                        ) : (
                          <div className="space-y-3">
                            {activeSop.steps.map((step, idx) => (
                              <StaggerItem key={step.step} index={idx}>
                                <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/70 p-4">
                                  <div className="flex items-center gap-2.5">
                                    <span className="rounded-md bg-[var(--accent-soft)] px-2.5 py-0.5 text-xs font-bold text-[var(--accent)]">
                                      Step {step.step}
                                    </span>
                                    <h3 className="text-sm font-bold text-[var(--text-primary)]">
                                      {step.title}
                                    </h3>
                                  </div>

                                  <div className="mt-3 space-y-2 text-xs leading-relaxed">
                                    {step.purpose && (
                                      <div className="flex gap-2.5">
                                        <span
                                          className={`shrink-0 text-[var(--text-muted)] ${isEn ? "w-20" : "w-12"}`}
                                        >
                                          {tr("目的：", "Purpose:")}
                                        </span>
                                        <span className="text-[var(--text-secondary)]">
                                          {step.purpose}
                                        </span>
                                      </div>
                                    )}
                                    {step.operation && (
                                      <div className="flex gap-2.5">
                                        <span
                                          className={`shrink-0 text-[var(--text-muted)] ${isEn ? "w-20" : "w-12"}`}
                                        >
                                          {tr("操作：", "Operation:")}
                                        </span>
                                        <span className="whitespace-pre-wrap text-[var(--text-primary)]">
                                          {step.operation}
                                        </span>
                                      </div>
                                    )}
                                    {(step.params || step.notes) && (
                                      <div className="grid grid-cols-1 gap-2 border-t border-[var(--border-subtle)] pt-2.5 sm:grid-cols-2">
                                        <div className="flex gap-2">
                                          <span className="shrink-0 text-[var(--text-muted)]">
                                            {tr("参数：", "Parameters:")}
                                          </span>
                                          <span className="whitespace-pre-wrap font-medium text-[var(--text-primary)]">
                                            {step.params || "—"}
                                          </span>
                                        </div>
                                        <div className="flex gap-2">
                                          <span className="shrink-0 text-[var(--text-muted)]">
                                            {tr("注意：", "Notes:")}
                                          </span>
                                          <span className="whitespace-pre-wrap text-[var(--amber,#f59e0b)]">
                                            {step.notes || "—"}
                                          </span>
                                        </div>
                                      </div>
                                    )}
                                  </div>
                                </div>
                              </StaggerItem>
                            ))}
                          </div>
                        )}
                      </section>
                    </div>
                  )}

                  {rightMode === "edit" && (
                    <SopEditorView
                      key={activeSop.id}
                      initialSop={activeSop}
                      saving={savingSop}
                      onSave={handleSaveSop}
                      onDelete={handleDeleteSop}
                      onCancel={() => setRightMode("preview")}
                    />
                  )}

                  {rightMode === "logs" && (
                    <LabNotebookView
                      sop={activeSop}
                      logs={logs}
                      timelineEvents={timelineEvents}
                      onUpsertLog={handleUpsertLog}
                      onDeleteLog={handleDeleteLog}
                      onJumpTimeline={() => onNavigate("timeline")}
                    />
                  )}
                </DocumentStage>
              )}
            </main>
          </div>
        )}
      </DocumentStage>

      <LabCodexModal
        open={codexOpen}
        sop={activeSop}
        onClose={() => setCodexOpen(false)}
      />

      <LabExportModal
        open={exportOpen}
        initialDate={exportPresetDate}
        onClose={() => setExportOpen(false)}
        onToast={showToast}
      />
    </div>
  );
}

export default LabCenterPage;
