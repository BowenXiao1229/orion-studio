import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { motion } from "motion/react";
import {
  AlertTriangle,
  BookOpen,
  ChevronDown,
  ChevronRight,
  ClipboardList,
  Cpu,
  Download,
  Edit3,
  Eye,
  FileUp,
  FlaskConical,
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
  labSopUpsert,
  timelineList,
} from "../lib/tauri";
import type { PageProps } from "../components/scholars/useOrionTheme";
import { parseMarkdownToSopDraft, SopEditorView } from "../components/lab/SopEditorView";
import { LabNotebookView } from "../components/lab/LabNotebookView";
import { LabCodexModal } from "../components/lab/LabCodexModal";
import { AnimatedNumber, ORION_SPRING_PILL } from "../components/Motion";
import "../components/lab/lab-print.css";

type LabRightMode = "preview" | "edit" | "logs";

interface LabSopSeedReport {
  inserted: number;
  skipped: number;
  total: number;
  insertedTitles: string[];
}

const WET_GROUP_ORDER = [
  "组织染色",
  "蛋白与免疫",
  "分子生物学",
  "细胞培养与原代提取",
  "动物模型与鉴定",
];

const DRY_GROUP_ORDER = ["生物信息学", "数据科学", "计算建模"];

function formatShortDate(iso: string): string {
  if (!iso) return "";
  const clean = iso.slice(0, 10);
  const parts = clean.split("-");
  if (parts.length === 3) return `${parts[1]}.${parts[2]}`;
  return clean;
}

function groupSopsByDomain(
  items: LabSop[],
  preferredOrder: string[],
): Array<{ groupName: string; items: LabSop[] }> {
  const buckets = new Map<string, LabSop[]>();
  for (const item of items) {
    const key = item.groupName?.trim() || "未分组";
    const list = buckets.get(key) ?? [];
    list.push(item);
    buckets.set(key, list);
  }

  const orderIndex = new Map<string, number>();
  preferredOrder.forEach((name, idx) => orderIndex.set(name, idx));

  return Array.from(buckets.entries())
    .sort(([a], [b]) => {
      const ia = orderIndex.get(a);
      const ib = orderIndex.get(b);
      if (ia !== undefined && ib !== undefined) return ia - ib;
      if (ia !== undefined) return -1;
      if (ib !== undefined) return 1;
      return a.localeCompare(b, "zh-CN");
    })
    .map(([groupName, groupItems]) => ({ groupName, items: groupItems }));
}

function isDraftSop(sop: LabSop): boolean {
  return (
    sop.version.toLowerCase().includes("draft") ||
    sop.tags.some((t) => t.includes("待校准") || t.includes("待完善"))
  );
}

function buildSopMarkdown(sop: LabSop): string {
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
  const match = line.match(/^(【[^】]+】)\s*(.*)$/);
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
  const [sops, setSops] = useState<LabSop[]>([]);
  const [logs, setLogs] = useState<LabLog[]>([]);
  const [timelineEvents, setTimelineEvents] = useState<TimelineEvent[]>([]);
  const [loading, setLoading] = useState(true);
  const [savingSop, setSavingSop] = useState(false);
  const [syncingBuiltin, setSyncingBuiltin] = useState(false);
  const [importingMd, setImportingMd] = useState(false);

  // Sidebar state
  const [searchQuery, setSearchQuery] = useState("");
  const [wetExpanded, setWetExpanded] = useState(true);
  const [dryExpanded, setDryExpanded] = useState(true);
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});

  // Selected SOP & Workspace Mode
  const [selectedSopId, setSelectedSopId] = useState<string | null>(
    navContext?.sopId ?? null,
  );
  const [creatingNew, setCreatingNew] = useState(false);
  const [newCategory, setNewCategory] = useState<LabCategory>("wet");
  const [rightMode, setRightMode] = useState<LabRightMode>("preview");
  const [codexOpen, setCodexOpen] = useState(false);
  const [toastMsg, setToastMsg] = useState<string | null>(null);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);

  const mdImportInputRef = useRef<HTMLInputElement | null>(null);

  const showToast = useCallback((msg: string) => {
    setToastMsg(msg);
    window.setTimeout(() => {
      setToastMsg((curr) => (curr === msg ? null : curr));
    }, 3600);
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
      setSelectedSopId(navContext.sopId);
      setCreatingNew(false);
      setRightMode("preview");
    }
  }, [navContext?.sopId]);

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
      const hay = `${s.title} ${s.groupName} ${s.tags.join(" ")} ${s.summary} ${s.reagentsOrEnv} ${stepHay}`.toLowerCase();
      return hay.includes(q);
    });
  }, [sops, searchQuery]);

  const wetSops = useMemo(
    () => filteredSops.filter((s) => s.category === "wet"),
    [filteredSops],
  );
  const drySops = useMemo(
    () => filteredSops.filter((s) => s.category === "dry"),
    [filteredSops],
  );

  const wetGroups = useMemo(
    () => groupSopsByDomain(wetSops, WET_GROUP_ORDER),
    [wetSops],
  );
  const dryGroups = useMemo(
    () => groupSopsByDomain(drySops, DRY_GROUP_ORDER),
    [drySops],
  );

  const activeSop = useMemo(
    () => sops.find((s) => s.id === selectedSopId) ?? null,
    [sops, selectedSopId],
  );

  function toggleGroup(key: string) {
    setCollapsedGroups((prev) => ({ ...prev, [key]: !prev[key] }));
  }

  async function handleSaveSop(payload: LabSopInput) {
    setSavingSop(true);
    try {
      const saved = await labSopUpsert(payload);
      await loadSopsAndTimeline();
      setSelectedSopId(saved.id);
      setCreatingNew(false);
      setRightMode("preview");
      showToast(`已保存 SOP「${saved.title}」`);
    } finally {
      setSavingSop(false);
    }
  }

  async function handleDeleteSop(id: string) {
    await labSopDelete(id);
    setCreatingNew(false);
    setRightMode("preview");
    await loadSopsAndTimeline();
    showToast("已删除该 SOP");
  }

  async function handleSyncBuiltinSops() {
    if (!isTauriRuntime()) {
      setErrorBanner("请在 Orion Studio 桌面端中执行内置 SOP 库导入。");
      return;
    }
    setSyncingBuiltin(true);
    setErrorBanner(null);
    try {
      const report = await invoke<LabSopSeedReport>("lab_sop_sync_builtin");
      await loadSopsAndTimeline();
      if (report.inserted > 0) {
        showToast(
          `已导入 ${report.inserted} 份内置实验 SOP（保留 ${report.skipped} 份已存在，不会覆盖个人修改）`,
        );
      } else {
        showToast(`内置 ${report.total} 份实验 SOP 模板均已存在，未覆盖你的任何自定义修改`);
      }
    } catch (err) {
      setErrorBanner(`导入内置 SOP 库失败：${err instanceof Error ? err.message : String(err)}`);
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
        const draft = parseMarkdownToSopDraft(stem, text, activeSop?.category ?? "wet");
        const saved = await labSopUpsert(draft);
        created.push(saved);
      }
      await loadSopsAndTimeline();
      if (created.length > 0) {
        setSelectedSopId(created[0].id);
        setCreatingNew(false);
        setRightMode("preview");
        showToast(
          created.length === 1
            ? `已导入本地 Markdown SOP「${created[0].title}」`
            : `已批量导入 ${created.length} 份本地 Markdown SOP`,
        );
      }
    } catch (err) {
      setErrorBanner(`导入本地 Markdown 失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setImportingMd(false);
    }
  }

  async function handleUpsertLog(payload: LabLogInput) {
    await labLogUpsert(payload);
    await loadLogsForSop(selectedSopId);
    showToast("实验记录已保存");
  }

  async function handleDeleteLog(id: string) {
    await labLogDelete(id);
    await loadLogsForSop(selectedSopId);
    showToast("实验记录已删除");
  }

  function handleExportMarkdown() {
    if (!activeSop) return;
    const md = buildSopMarkdown(activeSop);
    const blob = new Blob([md], { type: "text/markdown;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${activeSop.title.replace(/[\\/:*?"<>|]/g, "_")}_${activeSop.version}.md`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
    showToast("已导出 Markdown 文件");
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
    <div className="orion-lab-root flex h-full w-full gap-4 overflow-hidden bg-[var(--bg-canvas)] p-4 text-[var(--text-primary)]">
      {/* Hidden multi-file Markdown picker */}
      <input
        ref={mdImportInputRef}
        type="file"
        accept=".md,.markdown,.txt"
        multiple
        onChange={(e) => void handleImportLocalMarkdownFiles(e)}
        className="hidden"
      />

      {/* LEFT SOP CATALOG SIDEBAR */}
      <aside className="orion-lab-no-print flex h-full w-[276px] shrink-0 flex-col rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5 shadow-xs">
        <div className="mb-3 flex items-center justify-between">
          <h2 className="text-sm font-bold tracking-tight text-[var(--text-primary)]">
            实验 SOP 知识库
          </h2>
          <span className="rounded-md bg-[var(--bg-canvas)] px-2 py-0.5 text-[11px] tabular-nums text-[var(--text-muted)]">
            <AnimatedNumber value={filteredSops.length} />/<AnimatedNumber value={sops.length} /> 份
          </span>
        </div>

        {/* Search Input */}
        <div className="relative mb-3">
          <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="搜实验名、试剂、参数、标签..."
            className="h-8 w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] pr-2.5 pl-8 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none focus:border-[var(--accent)]"
          />
        </div>

        {/* Grouped Collapsible Wet Lab & Dry Lab Catalog */}
        <div className="flex-1 space-y-3 overflow-y-auto pr-0.5">
          {/* Wet Lab Section */}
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
              <span>湿实验 Wet Lab</span>
              <span className="ml-auto text-[11px] tabular-nums opacity-75">
                <AnimatedNumber value={wetSops.length} />
              </span>
            </button>

            {wetExpanded && (
              <div className="mt-1 space-y-2">
                {wetGroups.map(({ groupName, items }) => {
                  const groupKey = `wet:${groupName}`;
                  const isGroupCollapsed = Boolean(collapsedGroups[groupKey]) && !searchQuery.trim();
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
                        <span className="ml-auto tabular-nums opacity-65">{items.length}</span>
                      </button>

                      {!isGroupCollapsed && (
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
                                    title="含待校准/待完善项"
                                    className="shrink-0 rounded bg-amber-500/15 px-1 py-0.5 text-[9px] font-medium text-amber-500"
                                  >
                                    待校
                                  </span>
                                )}
                              </button>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  );
                })}
                {wetSops.length === 0 && (
                  <div className="px-3 py-1.5 text-[11px] text-[var(--text-muted)]">
                    暂无匹配的湿实验 SOP
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Dry Lab Section */}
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
              <span>干实验 Dry Lab</span>
              <span className="ml-auto text-[11px] tabular-nums opacity-75">
                <AnimatedNumber value={drySops.length} />
              </span>
            </button>

            {dryExpanded && (
              <div className="mt-1 space-y-2">
                {dryGroups.map(({ groupName, items }) => {
                  const groupKey = `dry:${groupName}`;
                  const isGroupCollapsed = Boolean(collapsedGroups[groupKey]) && !searchQuery.trim();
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
                        <span className="ml-auto tabular-nums opacity-65">{items.length}</span>
                      </button>

                      {!isGroupCollapsed && (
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
                      )}
                    </div>
                  );
                })}
                {drySops.length === 0 && (
                  <div className="px-3 py-1.5 text-[11px] text-[var(--text-muted)]">
                    暂无匹配的干实验 SOP
                  </div>
                )}
              </div>
            )}
          </div>
        </div>

        {/* Bottom Actions: Create + Sync Built-in Library + Import Local Markdown */}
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
            新建 SOP
          </button>

          <div className="grid grid-cols-2 gap-1.5">
            <button
              type="button"
              disabled={syncingBuiltin}
              onClick={() => void handleSyncBuiltinSops()}
              title="补全内置湿/干实验 SOP 模板库（不覆盖已修改条目）"
              className="inline-flex h-8 items-center justify-center gap-1 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2 text-[11px] font-medium text-[var(--text-secondary)] transition-colors hover:border-[var(--accent)] hover:text-[var(--accent)] disabled:opacity-50"
            >
              {syncingBuiltin ? (
                <Loader2 className="h-3 w-3 animate-spin" />
              ) : (
                <BookOpen className="h-3 w-3" />
              )}
              <span className="truncate">导入内置库</span>
            </button>

            <button
              type="button"
              disabled={importingMd}
              onClick={() => mdImportInputRef.current?.click()}
              title="选择一个或多个本地 .md 实验笔记导入为 SOP"
              className="inline-flex h-8 items-center justify-center gap-1 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2 text-[11px] font-medium text-[var(--text-secondary)] transition-colors hover:border-[var(--accent)] hover:text-[var(--accent)] disabled:opacity-50"
            >
              {importingMd ? (
                <Loader2 className="h-3 w-3 animate-spin" />
              ) : (
                <FileUp className="h-3 w-3" />
              )}
              <span className="truncate">导入本地 MD</span>
            </button>
          </div>
        </div>
      </aside>

      {/* RIGHT SOP & LAB NOTEBOOK WORKSPACE */}
      <main className="orion-lab-printable flex min-w-0 flex-1 flex-col overflow-y-auto pr-1">
        {errorBanner && (
          <div className="orion-lab-no-print mb-3 flex items-center justify-between gap-2 rounded-xl border border-red-500/35 bg-red-500/10 px-4 py-2 text-xs text-[var(--danger,#ef4444)]">
            <span>{errorBanner}</span>
            <button
              type="button"
              onClick={() => void loadSopsAndTimeline()}
              className="rounded-md bg-red-500/15 px-2.5 py-0.5 font-medium hover:bg-red-500/25"
            >
              重试
            </button>
          </div>
        )}
        {toastMsg && (
          <div className="orion-lab-no-print mb-3 rounded-xl border border-emerald-500/35 bg-emerald-500/10 px-4 py-2 text-xs text-[var(--emerald,#10b981)]">
            {toastMsg}
          </div>
        )}

        {loading ? (
          <div className="flex flex-1 items-center justify-center gap-2 text-xs text-[var(--text-muted)]">
            <Loader2 className="h-4 w-4 animate-spin text-[var(--accent)]" />
            正在载入实验 SOP 与记录...
          </div>
        ) : creatingNew ? (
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
        ) : !activeSop ? (
          <div className="flex flex-1 flex-col items-center justify-center rounded-2xl border border-dashed border-[var(--border-subtle)] bg-[var(--bg-surface)] p-10 text-center">
            <FlaskConical className="mb-3 h-10 w-10 text-[var(--text-muted)]/40" />
            <h3 className="text-sm font-semibold text-[var(--text-primary)]">
              暂无实验 SOP 模板
            </h3>
            <p className="mt-1 max-w-md text-xs text-[var(--text-muted)]">
              一键导入 Orion Studio 内置湿/干实验 SOP 模板库（涵盖组织染色、WB/BCA/IF、RNA/质粒/引物、原代细胞提取与小鼠基因型鉴定），或直接新建/导入本地 Markdown 笔记。
            </p>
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
                导入内置实验 SOP 模板库
              </button>
              <button
                type="button"
                onClick={() => mdImportInputRef.current?.click()}
                className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-4 py-2 text-xs font-medium text-[var(--text-primary)] hover:border-[var(--accent)]"
              >
                <FileUp className="h-3.5 w-3.5" />
                导入本地 Markdown SOP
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
                新建第一份 SOP
              </button>
            </div>
          </div>
        ) : (
          <div className="space-y-4 pb-6">
            {/* TOP HEADER CARD */}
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
                    {activeSop.category === "wet" ? "湿实验" : "干实验"}
                  </span>
                  {activeSop.groupName && (
                    <span className="rounded-full bg-[var(--accent-soft)] px-2.5 py-0.5 text-xs font-medium text-[var(--accent)]">
                      {activeSop.groupName}
                    </span>
                  )}
                  <span className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2 py-0.5 font-mono text-[11px] text-[var(--text-muted)]">
                    {activeSop.version || "v1.0"}
                  </span>
                  <span className="text-xs text-[var(--text-muted)] tabular-nums">
                    最近更新时间：{formatShortDate(activeSop.updatedAt)}
                  </span>
                </div>
              </div>

              {/* Draft / Calibration Notice Banner */}
              {activeIsDraft && (
                <div className="mt-3 flex items-start gap-2 rounded-xl border border-amber-500/35 bg-amber-500/10 px-3.5 py-2 text-xs text-amber-500">
                  <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  <span>
                    本 SOP 包含需按实际实验条件/样本体系校准的参数或待完善项，正式实验前请点击「编辑模式」核对并完善细节。
                  </span>
                </div>
              )}

              {/* Tags + Action Bar Row */}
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
                        { id: "preview" as LabRightMode, label: "预览", icon: Eye },
                        { id: "edit" as LabRightMode, label: "编辑模式", icon: Edit3 },
                        {
                          id: "logs" as LabRightMode,
                          label: "实验记录",
                          icon: ClipboardList,
                          count: logs.length,
                        },
                      ] as Array<{
                        id: LabRightMode;
                        label: string;
                        icon: typeof Eye;
                        count?: number;
                      }>
                    ).map((item) => {
                      const Icon = item.icon;
                      const active = rightMode === item.id;
                      return (
                        <button
                          key={item.id}
                          type="button"
                          data-ripple="true"
                          onClick={() => setRightMode(item.id)}
                          className={`relative inline-flex h-7 items-center gap-1.5 rounded-[10px] px-3 text-xs font-medium transition-colors ${
                            active
                              ? "text-white"
                              : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                          }`}
                        >
                          {active && (
                            <motion.span
                              layoutId="lab-right-mode"
                              transition={ORION_SPRING_PILL}
                              className="pointer-events-none absolute inset-0 rounded-[10px] bg-[var(--accent)] shadow-xs"
                            />
                          )}
                          <Icon className="relative z-10 h-3.5 w-3.5" />
                          <span className="relative z-10 inline-flex items-center gap-1">
                            {item.label}
                            {item.count !== undefined && (
                              <span className="tabular-nums opacity-85">
                                (<AnimatedNumber value={item.count} />)
                              </span>
                            )}
                          </span>
                        </button>
                      );
                    })}
                  </div>

                  <button
                    type="button"
                    data-ripple="true"
                    onClick={handleExportMarkdown}
                    className="inline-flex h-8 items-center gap-1 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 text-xs font-medium text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
                  >
                    <Download className="h-3.5 w-3.5" />
                    导出 MD
                  </button>

                  <button
                    type="button"
                    data-ripple="true"
                    onClick={handleExportPdf}
                    className="inline-flex h-8 items-center gap-1 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 text-xs font-medium text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
                  >
                    <Printer className="h-3.5 w-3.5" />
                    导出 PDF
                  </button>

                  <button
                    type="button"
                    data-ripple="true"
                    onClick={() => setCodexOpen(true)}
                    className="inline-flex h-8 items-center gap-1.5 rounded-xl border border-[var(--accent)]/45 bg-[var(--accent-soft)] px-3 text-xs font-semibold text-[var(--accent)] hover:opacity-90"
                  >
                    <Sparkles className="h-3.5 w-3.5" />
                    AI 优化方案
                  </button>
                </div>
              </div>
            </header>

            {/* BODY BY MODE */}
            {rightMode === "preview" && (
              <div className="space-y-4">
                {/* Card 1: 实验简介 */}
                <section className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 shadow-xs">
                  <h2 className="text-sm font-bold text-[var(--text-primary)]">实验简介</h2>
                  <p className="mt-2 whitespace-pre-wrap text-xs leading-6 text-[var(--text-secondary)]">
                    {activeSop.summary || "暂无实验简介，点击「编辑模式」补充。"}
                  </p>
                </section>

                {/* Card 2: 实验目的 */}
                <section className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 shadow-xs">
                  <h2 className="text-sm font-bold text-[var(--text-primary)]">实验目的</h2>
                  <p className="mt-2 whitespace-pre-wrap text-xs leading-6 text-[var(--text-secondary)]">
                    {activeSop.objective || "暂无实验目的说明。"}
                  </p>
                </section>

                {/* Card 3: 实验原理 */}
                <section className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 shadow-xs">
                  <h2 className="text-sm font-bold text-[var(--text-primary)]">实验原理</h2>
                  <p className="mt-2 whitespace-pre-wrap text-xs leading-6 text-[var(--text-secondary)]">
                    {activeSop.principle || "暂无实验原理说明。"}
                  </p>
                </section>

                {/* Card 4: 适用样本 / 数据类型 */}
                <section className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 shadow-xs">
                  <div className="flex items-center justify-between">
                    <h2 className="text-sm font-bold text-[var(--text-primary)]">
                      {activeSop.category === "wet" ? "适用样本类型" : "适用数据类型"}
                    </h2>
                    <button
                      type="button"
                      onClick={() => setRightMode("edit")}
                      className="orion-lab-no-print rounded-lg border border-[var(--border-subtle)] px-2.5 py-1 text-[11px] text-[var(--text-muted)] hover:border-[var(--accent)] hover:text-[var(--text-primary)]"
                    >
                      编辑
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
                      <span className="text-xs text-[var(--text-muted)]">未指定</span>
                    )}
                  </div>
                </section>

                {/* Card 5: 试剂耗材 / 计算环境 */}
                <section className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 shadow-xs">
                  <h2 className="text-sm font-bold text-[var(--text-primary)]">
                    {activeSop.category === "wet" ? "试剂配方、耗材与设备清单" : "计算环境与软件依赖"}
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
                    <p className="mt-2 text-xs text-[var(--text-muted)]">暂无记录</p>
                  )}
                </section>

                {/* Card 6: 标准实验流程 */}
                <section className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 shadow-xs">
                  <div className="mb-4 flex items-center justify-between">
                    <h2 className="text-sm font-bold text-[var(--text-primary)]">标准实验流程</h2>
                    <span className="text-xs tabular-nums text-[var(--text-muted)]">
                      共 <AnimatedNumber value={activeSop.steps.length} /> 步
                    </span>
                  </div>

                  {activeSop.steps.length === 0 ? (
                    <p className="text-xs text-[var(--text-muted)]">
                      暂无实验步骤，点击上方「编辑模式」添加。
                    </p>
                  ) : (
                    <div className="space-y-3">
                      {activeSop.steps.map((step) => (
                        <div
                          key={step.step}
                          className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/70 p-4"
                        >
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
                                <span className="w-12 shrink-0 text-[var(--text-muted)]">目的：</span>
                                <span className="text-[var(--text-secondary)]">{step.purpose}</span>
                              </div>
                            )}
                            {step.operation && (
                              <div className="flex gap-2.5">
                                <span className="w-12 shrink-0 text-[var(--text-muted)]">操作：</span>
                                <span className="whitespace-pre-wrap text-[var(--text-primary)]">
                                  {step.operation}
                                </span>
                              </div>
                            )}
                            {(step.params || step.notes) && (
                              <div className="grid grid-cols-1 gap-2 border-t border-[var(--border-subtle)] pt-2.5 sm:grid-cols-2">
                                <div className="flex gap-2">
                                  <span className="shrink-0 text-[var(--text-muted)]">参数：</span>
                                  <span className="whitespace-pre-wrap font-medium text-[var(--text-primary)]">
                                    {step.params || "—"}
                                  </span>
                                </div>
                                <div className="flex gap-2">
                                  <span className="shrink-0 text-[var(--text-muted)]">注意事项：</span>
                                  <span className="whitespace-pre-wrap text-[var(--amber,#f59e0b)]">
                                    {step.notes || "—"}
                                  </span>
                                </div>
                              </div>
                            )}
                          </div>
                        </div>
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
          </div>
        )}
      </main>

      <LabCodexModal
        open={codexOpen}
        sop={activeSop}
        onClose={() => setCodexOpen(false)}
      />
    </div>
  );
}

export default LabCenterPage;
