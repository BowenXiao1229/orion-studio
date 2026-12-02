import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { EChartsOption } from "echarts";
import { motion } from "motion/react";
import {
  BookOpen,
  Check,
  Copy,
  Edit3,
  FileText,
  GitBranch,
  Image as ImageIcon,
  Layers,
  Lightbulb,
  Loader2,
  Plus,
  Search,
  Sparkles,
  Square,
  Trash2,
  X,
} from "lucide-react";
import type {
  CodexUsage,
  Idea,
  IdeaPriority,
  IdeaStatus,
} from "../types/orion";
import {
  codexCancel,
  convertAssetUrl,
  ideaAiOrganize,
  ideaCreate,
  ideaDelete,
  ideaList,
  ideaUpdate,
  isTauriRuntime,
  listenCodexDone,
  listenCodexError,
  listenCodexEvent,
  topicList,
} from "../lib/tauri";
import {
  Badge,
  ConfirmDialog,
  EChartBox,
  EmptyState,
  MarkdownView,
  Modal,
  type PageProps,
  cn,
  getChartThemePalette,
  getErrorMessage,
} from "../components/SharedUi";
import type { ContrastPreference } from "../components/ThemeContext";
import { useI18n } from "../components/I18nContext";
import {
  AnimatedNumber,
  AnimatedProgressBar,
  CheckBounce,
  MotionCollapse,
  ORION_SPRING_PILL,
  SpringModal,
  StaggerItem,
} from "../components/Motion";
import { useToast } from "../components/ToastContext";

type StatusTab = "pending" | "organized" | "discarded" | "all";

const STATUS_BADGE: Record<
  IdeaStatus,
  { zh: string; en: string; variant: "accent" | "amber" | "emerald" | "muted" }
> = {
  inbox: { zh: "新", en: "New", variant: "accent" },
  kept: { zh: "保留", en: "Kept", variant: "amber" },
  organized: { zh: "已整理", en: "Organized", variant: "emerald" },
  discarded: { zh: "丢弃", en: "Discarded", variant: "muted" },
};

const PRIORITY_LABEL: Record<IdeaPriority, { zh: string; en: string }> = {
  high: { zh: "高优先", en: "High" },
  medium: { zh: "中优先", en: "Medium" },
  low: { zh: "低优先", en: "Low" },
};

interface IdeaFormState {
  id: string | null;
  title: string;
  content: string;
  researchLine: string;
  priority: IdeaPriority;
  status: IdeaStatus;
  source: string;
  tagsText: string;
}

const EMPTY_FORM: IdeaFormState = {
  id: null,
  title: "",
  content: "",
  researchLine: "",
  priority: "medium",
  status: "inbox",
  source: "",
  tagsText: "",
};

function getMondayOfWeek(d: Date): Date {
  const copy = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  const day = copy.getDay();
  const diff = day === 0 ? -6 : 1 - day;
  copy.setDate(copy.getDate() + diff);
  return copy;
}

export default function IdeasPage({ onNavigate, navContext }: PageProps) {
  const toast = useToast();
  const { tr, locale, isEn, fmtDateTime } = useI18n();
  const trRef = useRef(tr);
  trRef.current = tr;

  const [ideas, setIdeas] = useState<Idea[]>([]);
  const [topicNames, setTopicNames] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);

  // Quick capture bar
  const [quickInput, setQuickInput] = useState("");
  const [quickSaving, setQuickSaving] = useState(false);

  // Filters
  const [statusTab, setStatusTab] = useState<StatusTab>("pending");
  const [selectedLine, setSelectedLine] = useState<string>("__all__");
  const [selectedTag, setSelectedTag] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState("");

  // Inline tag adding on a card
  const [addingTagIdeaId, setAddingTagIdeaId] = useState<string | null>(null);
  const [inlineTagDraft, setInlineTagDraft] = useState("");

  // Merge mode
  const [mergeMode, setMergeMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [mergeModalOpen, setMergeModalOpen] = useState(false);
  const [mergeTitle, setMergeTitle] = useState("");
  const [mergeContent, setMergeContent] = useState("");
  const [mergeLine, setMergeLine] = useState("");
  const [mergeArchiveOriginals, setMergeArchiveOriginals] = useState(true);
  const [mergeSubmitting, setMergeSubmitting] = useState(false);

  // Create / Edit modal
  const [editorOpen, setEditorOpen] = useState(false);
  const [form, setForm] = useState<IdeaFormState>(EMPTY_FORM);
  const [savingForm, setSavingForm] = useState(false);

  // Delete confirmation & Image clip preview lightbox
  const [deleteTarget, setDeleteTarget] = useState<Idea | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [previewImagePath, setPreviewImagePath] = useState<string | null>(null);

  // AI Organize & Organized Note Modal
  const [organizeIdea, setOrganizeIdea] = useState<Idea | null>(null);
  const [organizeInstruction, setOrganizeInstruction] = useState("");
  const [organizeMode, setOrganizeMode] = useState<"preview" | "edit">("preview");
  const [organizeMarkdown, setOrganizeMarkdown] = useState("");
  const [organizeStreaming, setOrganizeStreaming] = useState(false);
  const [organizeRunId, setOrganizeRunId] = useState<string | null>(null);
  const [organizeStatusText, setOrganizeStatusText] = useState("");
  const [organizeUsage, setOrganizeUsage] = useState<CodexUsage | null>(null);
  const [organizeError, setOrganizeError] = useState<string | null>(null);
  const [savingMarkdown, setSavingMarkdown] = useState(false);

  const organizeRunIdRef = useRef<string | null>(null);
  const organizeIdeaIdRef = useRef<string | null>(null);

  const loadData = useCallback(async (silent = false) => {
    if (!isTauriRuntime()) {
      setLoading(false);
      return;
    }
    if (!silent) setLoading(true);
    try {
      const [list, topics] = await Promise.all([ideaList(), topicList().catch(() => [])]);
      setIdeas(list);
      setTopicNames(topics.map((t) => t.name).filter(Boolean));
    } catch (err) {
      toast.error(getErrorMessage(err), trRef.current("加载 Idea 失败", "Failed to load ideas"));
    } finally {
      setLoading(false);
    }
  }, [toast]);

  useEffect(() => {
    void loadData();
    const onRefresh = () => void loadData(true);
    window.addEventListener("orion:idea-created", onRefresh);
    window.addEventListener("orion:research-lines-updated", onRefresh);
    return () => {
      window.removeEventListener("orion:idea-created", onRefresh);
      window.removeEventListener("orion:research-lines-updated", onRefresh);
    };
  }, [loadData]);

  // If navigated with a specific ideaId, open its note or focus it
  useEffect(() => {
    if (!navContext?.ideaId || ideas.length === 0) return;
    const match = ideas.find((i) => i.id === navContext.ideaId);
    if (match) {
      setStatusTab("all");
      if (match.organizedMarkdown) {
        openNoteModal(match, false);
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [navContext?.ideaId, ideas.length]);

  // Subscribe to AI streaming for Idea Organize
  useEffect(() => {
    let u1: (() => void) | undefined;
    let u2: (() => void) | undefined;
    let u3: (() => void) | undefined;
    let disposed = false;

    const matches = (runId: string, sessionKey: string) => {
      if (organizeRunIdRef.current && runId === organizeRunIdRef.current) return true;
      if (organizeIdeaIdRef.current && sessionKey === `idea:${organizeIdeaIdRef.current}`) {
        return true;
      }
      return false;
    };

    Promise.all([
      listenCodexEvent((ev) => {
        if (!matches(ev.runId, ev.sessionKey)) return;
        const t = trRef.current;
        if (ev.kind === "status" && ev.status) {
          setOrganizeStatusText(ev.status);
        } else if (ev.kind === "thinking") {
          setOrganizeStatusText(
            ev.text
              ? t("推理：{text}", "Reasoning: {text}", { text: ev.text.slice(0, 64) })
              : t(
                  "AI 正在整理假设与验证方案...",
                  "AI is structuring hypotheses & validation plan...",
                ),
          );
        } else if (ev.kind === "tool_start") {
          setOrganizeStatusText(
            t("调用工具：{tool}...", "Running tool: {tool}...", {
              tool: ev.toolName || t("学术检索", "literature search"),
            }),
          );
        } else if (ev.kind === "tool_end") {
          setOrganizeStatusText(
            t("检索完成，正在撰写结构化笔记...", "Search complete. Drafting structured note..."),
          );
        } else if (ev.kind === "message_delta" && ev.text) {
          setOrganizeMarkdown((prev) => prev + ev.text);
        } else if (ev.kind === "message" && ev.text) {
          setOrganizeMarkdown(ev.text);
        } else if (ev.kind === "usage" && ev.usage) {
          setOrganizeUsage(ev.usage);
        }
      }),
      listenCodexDone((payload) => {
        if (!matches(payload.runId, payload.sessionKey)) return;
        const text = payload.finalText || "";
        if (text) {
          setOrganizeMarkdown(text);
        }
        if (payload.usage) {
          setOrganizeUsage(payload.usage);
        }
        setOrganizeStreaming(false);
        setOrganizeRunId(null);
        organizeRunIdRef.current = null;
        setOrganizeStatusText(
          trRef.current("整理完成（{sec}s）", "Done ({sec}s)", {
            sec: (payload.durationMs / 1000).toFixed(1),
          }),
        );

        // Persist into organizedMarkdown & refresh ideas list
        const targetId = organizeIdeaIdRef.current;
        if (targetId && text) {
          ideaUpdate(targetId, {
            organizedMarkdown: text,
            status: "organized",
          })
            .then((updated) => {
              setIdeas((prev) => prev.map((it) => (it.id === updated.id ? updated : it)));
              setOrganizeIdea(updated);
              toast.success(
                trRef.current("已自动保存为结构化 Idea 笔记", "Structured idea note saved"),
              );
            })
            .catch(() => {
              // Backend may have already saved it; refresh list anyway
              void loadData(true);
            });
        } else {
          void loadData(true);
        }
      }),
      listenCodexError((payload) => {
        if (!matches(payload.runId, payload.sessionKey)) return;
        setOrganizeStreaming(false);
        setOrganizeRunId(null);
        organizeRunIdRef.current = null;
        if (payload.cancelled) {
          setOrganizeStatusText(trRef.current("已取消整理", "Organize cancelled"));
        } else {
          setOrganizeError(payload.message || trRef.current("AI 整理失败", "AI organize failed"));
          setOrganizeStatusText("");
        }
      }),
    ]).then(([a, b, c]) => {
      if (disposed) {
        a();
        b();
        c();
      } else {
        u1 = a;
        u2 = b;
        u3 = c;
      }
    });

    return () => {
      disposed = true;
      u1?.();
      u2?.();
      u3?.();
    };
  }, [loadData, toast]);

  // Derived analytics (exact Ref 5 funnel + 12-week weekly series + research lines)
  const analytics = useMemo(() => {
    const activeCaptured = ideas.filter((i) => i.status !== "discarded").length;
    const keptOrOrg = ideas.filter((i) => i.status === "kept" || i.status === "organized").length;
    const organized = ideas.filter((i) => i.status === "organized").length;
    const discarded = ideas.filter((i) => i.status === "discarded").length;
    const pending = ideas.filter((i) => i.status === "inbox" || i.status === "kept").length;

    // 12-week buckets
    const currentMonday = getMondayOfWeek(new Date());
    const weekStarts: Date[] = [];
    for (let i = 11; i >= 0; i -= 1) {
      const d = new Date(currentMonday);
      d.setDate(d.getDate() - i * 7);
      weekStarts.push(d);
    }
    const counts = new Array<number>(12).fill(0);
    const earliestTime = weekStarts[0].getTime();
    let last12WeeksCount = 0;

    for (const idea of ideas) {
      const created = new Date(idea.createdAt);
      if (Number.isNaN(created.getTime())) continue;
      const t = created.getTime();
      if (t >= earliestTime) {
        last12WeeksCount += 1;
        const diffWeeks = Math.floor((t - earliestTime) / (7 * 86_400_000));
        const idx = Math.min(11, Math.max(0, diffWeeks));
        counts[idx] += 1;
      }
    }

    const weekFmt = isEn
      ? new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric" })
      : null;
    const weekLabels = weekStarts.map((d) =>
      weekFmt ? weekFmt.format(d) : `${d.getMonth() + 1}/${d.getDate()}`,
    );

    // Research lines count
    const lineCounts = new Map<string, number>();
    for (const idea of ideas) {
      const line = idea.researchLine.trim();
      if (line) {
        lineCounts.set(line, (lineCounts.get(line) ?? 0) + 1);
      }
    }
    const researchLines = Array.from(lineCounts.entries()).sort((a, b) => b[1] - a[1]);

    // Tags count
    const tagCounts = new Map<string, number>();
    for (const idea of ideas) {
      for (const tag of idea.tags) {
        const clean = tag.trim();
        if (clean) tagCounts.set(clean, (tagCounts.get(clean) ?? 0) + 1);
      }
    }
    const topTags = Array.from(tagCounts.entries()).sort((a, b) => b[1] - a[1]);

    return {
      total: ideas.length,
      activeCaptured,
      keptOrOrg,
      organized,
      discarded,
      pending,
      last12WeeksCount,
      weekLabels,
      weekCounts: counts,
      researchLines,
      topTags,
    };
  }, [ideas, isEn]);

  const allKnownLines = useMemo(() => {
    const set = new Set<string>(topicNames);
    for (const [line] of analytics.researchLines) set.add(line);
    return Array.from(set);
  }, [topicNames, analytics.researchLines]);

  const filteredIdeas = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return ideas.filter((idea) => {
      if (statusTab === "pending" && idea.status !== "inbox" && idea.status !== "kept") {
        return false;
      }
      if (statusTab === "organized" && idea.status !== "organized") return false;
      if (statusTab === "discarded" && idea.status !== "discarded") return false;

      if (selectedLine !== "__all__" && idea.researchLine.trim() !== selectedLine) {
        return false;
      }
      if (selectedTag && !idea.tags.includes(selectedTag)) {
        return false;
      }
      if (q) {
        const hay =
          `${idea.title} ${idea.content} ${idea.researchLine} ${idea.tags.join(" ")}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [ideas, statusTab, selectedLine, selectedTag, searchQuery]);

  // Ref 5 weekly sparkline ECharts config
  const sparklineOption = useCallback(
    (theme: "dark" | "light", contrast: ContrastPreference = "default"): EChartsOption => {
      const palette = getChartThemePalette(theme, contrast);
      const accent = palette.accent;
      const tooltipBg = palette.tooltipBg;
      const tooltipBorder = palette.tooltipBorder;
      const tooltipText = palette.tooltipText;
      const maxVal = Math.max(2, ...analytics.weekCounts);

      return {
        backgroundColor: "transparent",
        tooltip: {
          trigger: "axis",
          backgroundColor: tooltipBg,
          borderColor: tooltipBorder,
          textStyle: { color: tooltipText, fontSize: 12 },
          formatter: (params: unknown) => {
            const arr = Array.isArray(params) ? params : [params];
            const first = arr[0] as { name?: string; value?: number } | undefined;
            if (!first) return "";
            return tr("{week} 当周：<b>{count}</b> 条", "Week of {week}: <b>{count}</b>", {
              week: first.name ?? "",
              count: first.value ?? 0,
            });
          },
        },
        grid: { left: 6, right: 8, top: 10, bottom: 8 },
        xAxis: {
          type: "category",
          boundaryGap: false,
          show: false,
          data: analytics.weekLabels,
        },
        yAxis: {
          type: "value",
          show: false,
          min: 0,
          max: maxVal,
        },
        series: [
          {
            type: "line",
            smooth: 0.25,
            showSymbol: true,
            symbol: "circle",
            symbolSize: (_val: unknown, params: { dataIndex: number }) =>
              params.dataIndex === analytics.weekCounts.length - 1 ? 6 : 0,
            lineStyle: { color: accent, width: 2 },
            itemStyle: { color: accent },
            areaStyle: {
              color: {
                type: "linear",
                x: 0,
                y: 0,
                x2: 0,
                y2: 1,
                colorStops: [
                  { offset: 0, color: palette.accentSoft },
                  { offset: 1, color: "rgba(47, 117, 195, 0.0)" },
                ],
              },
            },
            data: analytics.weekCounts,
          },
        ],
      };
    },
    [analytics.weekCounts, analytics.weekLabels, locale, tr],
  );

  // Handlers
  const handleQuickCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    const text = quickInput.trim();
    if (!text) return;
    setQuickSaving(true);
    try {
      const created = await ideaCreate({
        title: text,
        content: "",
        status: "inbox",
        researchLine: selectedLine !== "__all__" ? selectedLine : "",
        tags: selectedTag ? [selectedTag] : [],
        source: tr("快速记下", "Quick Capture"),
        priority: "medium",
      });
      setIdeas((prev) => [created, ...prev]);
      setQuickInput("");
      toast.success(tr("已记下新 Idea", "Idea captured"));
    } catch (err) {
      toast.error(getErrorMessage(err), tr("创建失败", "Create failed"));
    } finally {
      setQuickSaving(false);
    }
  };

  const handlePatchIdea = async (
    idea: Idea,
    patch: Parameters<typeof ideaUpdate>[1],
    successMsg?: string,
  ) => {
    try {
      const updated = await ideaUpdate(idea.id, patch);
      setIdeas((prev) => prev.map((it) => (it.id === updated.id ? updated : it)));
      if (successMsg) toast.success(successMsg);
    } catch (err) {
      toast.error(getErrorMessage(err), tr("更新失败", "Update failed"));
    }
  };

  const handleCommitInlineTag = async (idea: Idea) => {
    const clean = inlineTagDraft.trim().replace(/^#/, "");
    setAddingTagIdeaId(null);
    setInlineTagDraft("");
    if (!clean || idea.tags.includes(clean)) return;
    await handlePatchIdea(idea, { tags: [...idea.tags, clean] });
  };

  const handleRemoveTag = async (idea: Idea, tagToRemove: string) => {
    await handlePatchIdea(idea, { tags: idea.tags.filter((t) => t !== tagToRemove) });
  };

  const openCreateModal = () => {
    setForm({
      ...EMPTY_FORM,
      source: tr("手动创建", "Manual"),
      researchLine: selectedLine !== "__all__" ? selectedLine : "",
      tagsText: selectedTag ?? "",
    });
    setEditorOpen(true);
  };

  const openEditModal = (idea: Idea) => {
    setForm({
      id: idea.id,
      title: idea.title,
      content: idea.content,
      researchLine: idea.researchLine,
      priority: idea.priority,
      status: idea.status,
      source: idea.source || tr("手动创建", "Manual"),
      tagsText: idea.tags.join(", "),
    });
    setEditorOpen(true);
  };

  const handleSaveForm = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!form.title.trim()) {
      toast.warning(tr("请输入 Idea 标题", "Please enter an idea title"));
      return;
    }
    const tags = Array.from(
      new Set(
        form.tagsText
          .split(/[,，\s#]+/)
          .map((s) => s.trim())
          .filter(Boolean),
      ),
    );
    setSavingForm(true);
    try {
      if (form.id) {
        const updated = await ideaUpdate(form.id, {
          title: form.title.trim(),
          content: form.content.trim(),
          researchLine: form.researchLine.trim(),
          priority: form.priority,
          status: form.status,
          source: form.source.trim(),
          tags,
        });
        setIdeas((prev) => prev.map((it) => (it.id === updated.id ? updated : it)));
        toast.success(tr("已更新 Idea", "Idea updated"));
      } else {
        const created = await ideaCreate({
          title: form.title.trim(),
          content: form.content.trim(),
          researchLine: form.researchLine.trim(),
          priority: form.priority,
          status: form.status,
          source: form.source.trim() || tr("手动创建", "Manual"),
          tags,
        });
        setIdeas((prev) => [created, ...prev]);
        toast.success(tr("已新建 Idea", "Idea created"));
      }
      setEditorOpen(false);
    } catch (err) {
      toast.error(getErrorMessage(err), tr("保存失败", "Save failed"));
    } finally {
      setSavingForm(false);
    }
  };

  const handleConfirmDelete = async () => {
    if (!deleteTarget) return;
    setDeleting(true);
    try {
      await ideaDelete(deleteTarget.id);
      setIdeas((prev) => prev.filter((it) => it.id !== deleteTarget.id));
      setSelectedIds((prev) => prev.filter((id) => id !== deleteTarget.id));
      toast.success(tr("已删除该 Idea", "Idea deleted"));
      setDeleteTarget(null);
    } catch (err) {
      toast.error(getErrorMessage(err), tr("删除失败", "Delete failed"));
    } finally {
      setDeleting(false);
    }
  };

  // Merge selected ideas
  const openMergeDialog = () => {
    const picked = ideas.filter((i) => selectedIds.includes(i.id));
    if (picked.length < 2) {
      toast.warning(tr("请至少勾选 2 条 Idea 进行合并", "Select at least 2 ideas to merge"));
      return;
    }
    setMergeTitle(picked.map((p) => p.title.slice(0, 28)).join(" + "));
    setMergeContent(
      picked
        .map(
          (p, idx) =>
            `${idx + 1}. **${p.title}**${p.content ? `\n   ${p.content}` : ""}`,
        )
        .join("\n\n"),
    );
    setMergeLine(picked.find((p) => p.researchLine)?.researchLine ?? "");
    setMergeModalOpen(true);
  };

  const handleExecuteMerge = async () => {
    const picked = ideas.filter((i) => selectedIds.includes(i.id));
    if (picked.length < 2 || !mergeTitle.trim()) return;
    const mergedTags = Array.from(new Set(picked.flatMap((p) => p.tags)));
    const firstZoteroKey = picked.find((p) => p.linkedZoteroKey)?.linkedZoteroKey ?? null;

    setMergeSubmitting(true);
    try {
      const created = await ideaCreate({
        title: mergeTitle.trim(),
        content: mergeContent.trim(),
        researchLine: mergeLine.trim(),
        tags: mergedTags,
        status: "kept",
        priority: "high",
        source: tr("合并自 {n} 条 Idea", "Merged from {n} ideas", { n: picked.length }),
        linkedZoteroKey: firstZoteroKey,
      });

      if (mergeArchiveOriginals) {
        await Promise.allSettled(
          picked.map((p) => ideaUpdate(p.id, { status: "discarded" })),
        );
      }

      await loadData(true);
      setMergeModalOpen(false);
      setMergeMode(false);
      setSelectedIds([]);
      toast.success(
        tr("已合并 {n} 条 Idea 为「{title}」", "Merged {n} ideas into \"{title}\"", {
          n: picked.length,
          title: created.title.slice(0, 18),
        }),
      );
    } catch (err) {
      toast.error(getErrorMessage(err), tr("合并失败", "Merge failed"));
    } finally {
      setMergeSubmitting(false);
    }
  };

  // Open AI Organize / Note Viewer Modal
  const openNoteModal = (idea: Idea, autoTriggerAi: boolean) => {
    setOrganizeIdea(idea);
    organizeIdeaIdRef.current = idea.id;
    setOrganizeMarkdown(idea.organizedMarkdown || "");
    setOrganizeMode("preview");
    setOrganizeError(null);
    setOrganizeUsage(null);
    setOrganizeStatusText("");
    setOrganizeInstruction("");

    if (autoTriggerAi) {
      void startAiOrganize(idea, "");
    }
  };

  const startAiOrganize = async (idea: Idea, instruction: string) => {
    if (!isTauriRuntime()) {
      toast.warning(
        tr("请在桌面端运行以使用 AI 整理功能", "Run the desktop app to use AI organize"),
      );
      return;
    }
    setOrganizeStreaming(true);
    setOrganizeError(null);
    setOrganizeMarkdown("");
    setOrganizeMode("preview");
    setOrganizeUsage(null);
    setOrganizeStatusText(tr("正在整理结构化笔记...", "Structuring idea note..."));

    try {
      const handle = await ideaAiOrganize(
        idea.id,
        instruction.trim() ? instruction.trim() : undefined,
      );
      setOrganizeRunId(handle.runId);
      organizeRunIdRef.current = handle.runId;
    } catch (err) {
      setOrganizeStreaming(false);
      setOrganizeError(getErrorMessage(err));
      setOrganizeStatusText("");
    }
  };

  const handleSaveOrganizedNote = async () => {
    if (!organizeIdea) return;
    setSavingMarkdown(true);
    try {
      const updated = await ideaUpdate(organizeIdea.id, {
        organizedMarkdown: organizeMarkdown,
        status: organizeMarkdown.trim() ? "organized" : organizeIdea.status,
      });
      setIdeas((prev) => prev.map((it) => (it.id === updated.id ? updated : it)));
      setOrganizeIdea(updated);
      toast.success(tr("已保存整理笔记", "Note saved"));
    } catch (err) {
      toast.error(getErrorMessage(err), tr("保存笔记失败", "Failed to save note"));
    } finally {
      setSavingMarkdown(false);
    }
  };

  const funnelBase = Math.max(1, analytics.activeCaptured);
  const keptPct = analytics.activeCaptured
    ? Math.round((analytics.keptOrOrg / analytics.activeCaptured) * 100)
    : 0;
  const orgPct = analytics.activeCaptured
    ? Math.round((analytics.organized / analytics.activeCaptured) * 100)
    : 0;

  return (
    <div className="mx-auto max-w-[1360px] px-6 py-6">
      {/* Header (Ref 5) */}
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1
            className="text-[24px] font-semibold tracking-tight"
            style={{ color: "var(--text-primary)" }}
          >
            {tr("Idea", "Ideas")}
          </h1>
          <p className="mt-1 text-[12.5px] tabular-nums" style={{ color: "var(--text-muted)" }}>
            {isEn ? (
              <>
                <AnimatedNumber value={analytics.total} /> total ·{" "}
                <AnimatedNumber value={analytics.last12WeeksCount} /> captured in last 12 weeks
              </>
            ) : (
              <>
                共 <AnimatedNumber value={analytics.total} /> 条 · 近 12 周记下{" "}
                <AnimatedNumber value={analytics.last12WeeksCount} /> 条
              </>
            )}
          </p>
        </div>

        <div className="flex items-center gap-2">
          {mergeMode && selectedIds.length >= 2 && (
            <button
              type="button"
              onClick={openMergeDialog}
              className="orion-btn-primary px-3.5 py-1.5 text-[12.5px]"
            >
              <Layers className="h-3.5 w-3.5" />
              {tr("合并所选 ({n})", "Merge Selected ({n})", { n: selectedIds.length })}
            </button>
          )}
          <button
            type="button"
            onClick={openCreateModal}
            className="orion-btn-secondary px-3.5 py-1.5 text-[12.5px]"
          >
            <Plus className="h-3.5 w-3.5" />
            {tr("详细新建", "New Idea")}
          </button>
        </div>
      </div>

      {/* Top Quick Input Bar (Ref 5) */}
      <form onSubmit={(e) => void handleQuickCreate(e)} className="mt-4 flex items-center gap-2.5">
        <input
          type="text"
          value={quickInput}
          onChange={(e) => setQuickInput(e.target.value)}
          placeholder={tr("记下 Idea，回车保存（Ctrl+I）", "Capture an idea, press Enter (Ctrl+I)")}
          className="orion-input h-11 flex-1 px-4 text-[13.5px]"
        />
        <button
          type="submit"
          disabled={quickSaving || !quickInput.trim()}
          className="orion-btn-primary h-11 shrink-0 px-6 text-[13.5px]"
        >
          {quickSaving ? <Loader2 className="h-4 w-4 animate-spin" /> : tr("记下", "Save")}
        </button>
      </form>

      {/* Side-by-Side Analytics Card (Exact Ref 5 Funnel + 12-Week Sparkline) */}
      <section className="orion-card mt-4 grid grid-cols-1 gap-6 p-5 md:grid-cols-12">
        {/* Left: Conversion Funnel */}
        <div className="md:col-span-6">
          <div className="mb-3.5 flex items-baseline gap-2.5">
            <h2 className="text-[13.5px] font-semibold" style={{ color: "var(--text-primary)" }}>
              {tr("漏斗", "Funnel")}
            </h2>
            <span className="text-[12px] tabular-nums" style={{ color: "var(--text-muted)" }}>
              {isEn ? (
                <>
                  <AnimatedNumber value={analytics.discarded} /> discarded (archived)
                </>
              ) : (
                <>
                  丢弃 <AnimatedNumber value={analytics.discarded} /> 条（保留记录）
                </>
              )}
            </span>
          </div>

          <div className="space-y-3">
            {/* Row 1: Captured */}
            <div className="grid grid-cols-[72px_1fr_76px] items-center gap-3">
              <span className="text-[12.5px]" style={{ color: "var(--text-secondary)" }}>
                {tr("记下", "Captured")}
              </span>
              <AnimatedProgressBar
                value={analytics.activeCaptured > 0 ? 100 : 0}
                className="h-2 rounded-full"
                barStyle={{ backgroundColor: "var(--accent)" }}
              />
              <div className="flex items-baseline justify-end gap-1.5 tabular-nums">
                <span className="text-[14px] font-semibold" style={{ color: "var(--text-primary)" }}>
                  <AnimatedNumber value={analytics.activeCaptured} />
                </span>
                <span className="w-8 text-right text-[11px]" style={{ color: "var(--text-muted)" }}>
                  100%
                </span>
              </div>
            </div>

            {/* Row 2: Kept */}
            <div className="grid grid-cols-[72px_1fr_76px] items-center gap-3">
              <span className="text-[12.5px]" style={{ color: "var(--text-secondary)" }}>
                {tr("保留", "Kept")}
              </span>
              <AnimatedProgressBar
                value={Math.round((analytics.keptOrOrg / funnelBase) * 100)}
                className="h-2 rounded-full"
                barStyle={{ backgroundColor: "var(--accent)" }}
              />
              <div className="flex items-baseline justify-end gap-1.5 tabular-nums">
                <span className="text-[14px] font-semibold" style={{ color: "var(--text-primary)" }}>
                  <AnimatedNumber value={analytics.keptOrOrg} />
                </span>
                <span className="w-8 text-right text-[11px]" style={{ color: "var(--text-muted)" }}>
                  <AnimatedNumber value={keptPct} suffix="%" />
                </span>
              </div>
            </div>

            {/* Row 3: Organized */}
            <div className="grid grid-cols-[72px_1fr_76px] items-center gap-3">
              <span className="text-[12.5px]" style={{ color: "var(--text-secondary)" }}>
                {tr("已整理", "Organized")}
              </span>
              <AnimatedProgressBar
                value={Math.round((analytics.organized / funnelBase) * 100)}
                className="h-2 rounded-full"
                barStyle={{ backgroundColor: "var(--emerald)" }}
              />
              <div className="flex items-baseline justify-end gap-1.5 tabular-nums">
                <span className="text-[14px] font-semibold" style={{ color: "var(--text-primary)" }}>
                  <AnimatedNumber value={analytics.organized} />
                </span>
                <span className="w-8 text-right text-[11px]" style={{ color: "var(--text-muted)" }}>
                  <AnimatedNumber value={orgPct} suffix="%" />
                </span>
              </div>
            </div>
          </div>
        </div>

        {/* Right: Weekly Sparkline + Research Line Pills */}
        <div
          className="flex flex-col justify-between md:col-span-6 md:border-l md:pl-6"
          style={{ borderColor: "var(--border-subtle)" }}
        >
          <div className="flex items-baseline gap-2.5">
            <h2 className="text-[13.5px] font-semibold" style={{ color: "var(--text-primary)" }}>
              {tr("每周记下", "Weekly Capture")}
            </h2>
            <span className="text-[12px]" style={{ color: "var(--text-muted)" }}>
              {tr("近 12 周", "Last 12 weeks")}
            </span>
          </div>

          <div className="my-1">
            <EChartBox option={sparklineOption} height={74} />
          </div>

          {/* Clickable Research-Line Summary Pills */}
          <div className="flex flex-wrap items-center gap-1.5">
            {analytics.researchLines.length === 0 ? (
              <span className="text-[11.5px]" style={{ color: "var(--text-muted)" }}>
                {tr(
                  "为 Idea 指定研究线后将在此聚合统计",
                  "Assign research lines to ideas to see counts here",
                )}
              </span>
            ) : (
              analytics.researchLines.slice(0, 6).map(([line, count]) => {
                const active = selectedLine === line;
                return (
                  <button
                    key={line}
                    type="button"
                    onClick={() => setSelectedLine(active ? "__all__" : line)}
                    className="inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11.5px] transition-colors"
                    style={{
                      backgroundColor: active ? "var(--accent-soft)" : "var(--bg-elevated)",
                      borderColor: active ? "var(--accent-border)" : "var(--border-subtle)",
                      color: active ? "var(--accent)" : "var(--text-secondary)",
                    }}
                  >
                    <span>{line}</span>
                    <span
                      className="tabular-nums font-semibold"
                      style={{ color: active ? "var(--accent)" : "var(--text-primary)" }}
                    >
                      {count}
                    </span>
                  </button>
                );
              })
            )}
          </div>
        </div>
      </section>

      {/* Filter Bar (Ref 5: Status Tabs | Research Line Tabs | Search + Merge Toggle) */}
      <div className="mt-5 flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex flex-wrap items-center gap-2.5">
          {/* Status Tabs */}
          <div className="orion-segment">
            {(
              [
                { id: "pending", label: tr("待处理", "Pending"), count: analytics.pending },
                { id: "organized", label: tr("已整理", "Organized"), count: analytics.organized },
                { id: "discarded", label: tr("丢弃", "Discarded"), count: analytics.discarded },
                { id: "all", label: tr("全部", "All"), count: analytics.total },
              ] as const
            ).map((tab) => {
              const active = statusTab === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  data-ripple="true"
                  onClick={() => setStatusTab(tab.id)}
                  className="orion-segment-item relative inline-flex items-center gap-1.5"
                  style={{
                    color: active ? "var(--text-primary)" : undefined,
                    fontWeight: active ? 500 : undefined,
                  }}
                >
                  {active && (
                    <motion.span
                      layoutId="ideas-status-tab"
                      transition={ORION_SPRING_PILL}
                      className="pointer-events-none absolute inset-0 rounded-[6px]"
                      style={{
                        backgroundColor: "var(--bg-elevated)",
                        boxShadow: "0 1px 2px rgba(0, 0, 0, 0.14)",
                      }}
                    />
                  )}
                  <span className="relative z-10">{tab.label}</span>
                  <span className="relative z-10 tabular-nums text-[11.5px] opacity-75">
                    <AnimatedNumber value={tab.count} />
                  </span>
                </button>
              );
            })}
          </div>

          {/* Research Line Tabs */}
          <div className="orion-segment max-w-full overflow-x-auto">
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
                  layoutId="ideas-line-tab"
                  transition={ORION_SPRING_PILL}
                  className="pointer-events-none absolute inset-0 rounded-[6px]"
                  style={{
                    backgroundColor: "var(--bg-elevated)",
                    boxShadow: "0 1px 2px rgba(0, 0, 0, 0.14)",
                  }}
                />
              )}
              <span className="relative z-10">{tr("全部研究线", "All Lines")}</span>
            </button>
            {analytics.researchLines.slice(0, 6).map(([line]) => {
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
                      layoutId="ideas-line-tab"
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

          <button
            type="button"
            onClick={() => window.dispatchEvent(new Event("orion:open-research-lines"))}
            title={tr("管理研究线", "Manage research lines")}
            className="orion-btn-ghost h-8 px-2.5 text-[12px]"
          >
            <GitBranch className="h-3.5 w-3.5" />
            {tr("管理研究线", "Manage Lines")}
          </button>
        </div>

        {/* Right: Search + Merge Mode Button */}
        <div className="flex items-center gap-2">
          <div className="relative">
            <Search
              className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2"
              style={{ color: "var(--text-muted)" }}
            />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder={tr("搜索灵感...", "Search ideas...")}
              className="orion-input h-8 w-44 pr-2.5 pl-8 text-[12.5px] sm:w-52"
            />
          </div>

          <button
            type="button"
            onClick={() => {
              setMergeMode((prev) => {
                if (prev) setSelectedIds([]);
                return !prev;
              });
            }}
            className={cn(
              mergeMode ? "orion-btn-primary" : "orion-btn-secondary",
              "h-8 px-3 text-[12.5px]",
            )}
          >
            <Layers className="h-3.5 w-3.5" />
            {mergeMode ? tr("退出合并", "Exit Merge") : tr("合并...", "Merge...")}
          </button>
        </div>
      </div>

      {/* Clickable #tag Filter Chips (Ref 5) */}
      {analytics.topTags.length > 0 && (
        <div className="mt-3 flex flex-wrap items-center gap-1.5">
          <span className="mr-1 text-[12px]" style={{ color: "var(--text-muted)" }}>
            {tr("标签", "Tags")}
          </span>
          {analytics.topTags.slice(0, 16).map(([tag, count]) => {
            const active = selectedTag === tag;
            return (
              <button
                key={tag}
                type="button"
                onClick={() => setSelectedTag(active ? null : tag)}
                className="inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11.5px] transition-colors"
                style={{
                  backgroundColor: active ? "var(--accent-soft)" : "var(--bg-surface)",
                  borderColor: active ? "var(--accent-border)" : "var(--border-subtle)",
                  color: active ? "var(--accent)" : "var(--text-secondary)",
                }}
              >
                <span>#{tag}</span>
                <span className="tabular-nums opacity-70">{count}</span>
              </button>
            );
          })}
          {selectedTag && (
            <button
              type="button"
              onClick={() => setSelectedTag(null)}
              className="text-[11.5px] hover:underline"
              style={{ color: "var(--accent)" }}
            >
              {tr("清除筛选", "Clear filter")}
            </button>
          )}
        </div>
      )}

      {/* Merge Action Banner */}
      <MotionCollapse open={mergeMode}>
        <div
          className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-xl px-4 py-2.5 text-[12.5px]"
          style={{
            backgroundColor: "var(--accent-soft)",
            border: "1px solid var(--accent-border)",
            color: "var(--text-primary)",
          }}
        >
          <span>
            {isEn ? (
              <>
                Merge mode: select 2 or more ideas (
                <strong className="tabular-nums">{selectedIds.length}</strong> selected)
              </>
            ) : (
              <>
                合并模式：点击卡片勾选 2 条及以上 Idea（已选{" "}
                <strong className="tabular-nums">{selectedIds.length}</strong> 条）
              </>
            )}
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setSelectedIds([])}
              className="orion-btn-ghost px-2.5 py-1 text-[12px]"
            >
              {tr("清空选择", "Clear")}
            </button>
            <button
              type="button"
              disabled={selectedIds.length < 2}
              onClick={openMergeDialog}
              className="orion-btn-primary px-3 py-1 text-[12px]"
            >
              {tr("合并为一条 Idea", "Merge into One")}
            </button>
          </div>
        </div>
      </MotionCollapse>

      {/* 2-Column Idea Card Grid (Exact Ref 5 Feel) */}
      <div className="mt-4">
        {loading ? (
          <div className="flex items-center justify-center py-16">
            <Loader2 className="h-5 w-5 animate-spin" style={{ color: "var(--accent)" }} />
          </div>
        ) : filteredIdeas.length === 0 ? (
          <div className="orion-card">
            <EmptyState
              icon={<Lightbulb className="h-5 w-5" />}
              title={
                ideas.length === 0
                  ? tr("暂无 Idea", "No ideas yet")
                  : tr("没有匹配的 Idea", "No matching ideas")
              }
              action={
                ideas.length === 0 ? (
                  <button
                    type="button"
                    onClick={openCreateModal}
                    className="orion-btn-primary px-3.5 py-1.5 text-[13px]"
                  >
                    <Plus className="h-4 w-4" />
                    {tr("记下第一条 Idea", "Capture First Idea")}
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => {
                      setStatusTab("all");
                      setSelectedLine("__all__");
                      setSelectedTag(null);
                      setSearchQuery("");
                    }}
                    className="orion-btn-secondary px-3.5 py-1.5 text-[12.5px]"
                  >
                    {tr("显示全部 Idea", "Show All Ideas")}
                  </button>
                )
              }
            />
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-3.5 lg:grid-cols-2">
            {filteredIdeas.map((idea, idx) => {
              const stMeta = STATUS_BADGE[idea.status] ?? STATUS_BADGE.inbox;
              const isSelected = selectedIds.includes(idea.id);
              const isHighlighted = navContext?.ideaId === idea.id;

              return (
                <StaggerItem key={idea.id} index={idx}>
                  <article
                    onClick={() => {
                      if (!mergeMode) return;
                      setSelectedIds((prev) =>
                        prev.includes(idea.id)
                          ? prev.filter((id) => id !== idea.id)
                          : [...prev, idea.id],
                      );
                    }}
                    className={cn(
                      "orion-card orion-card-interactive flex h-full flex-col justify-between p-4",
                      mergeMode && "cursor-pointer",
                    )}
                    style={{
                      borderColor:
                        isSelected || isHighlighted ? "var(--accent)" : undefined,
                      opacity: idea.status === "discarded" ? 0.72 : 1,
                    }}
                  >
                  <div>
                    {/* Card Top Metadata Row */}
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex min-w-0 items-center gap-2">
                        {mergeMode && (
                          <CheckBounce checked={isSelected}>
                            <span
                              className="flex h-4 w-4 shrink-0 items-center justify-center rounded border"
                              style={{
                                backgroundColor: isSelected ? "var(--accent)" : "transparent",
                                borderColor: isSelected ? "var(--accent)" : "var(--border-strong)",
                                color: "#ffffff",
                              }}
                            >
                              {isSelected && <Check className="h-3 w-3" />}
                            </span>
                          </CheckBounce>
                        )}
                        <Badge variant={stMeta.variant} size="xs">
                          {isEn ? stMeta.en : stMeta.zh}
                        </Badge>
                        <span
                          className="truncate text-[11.5px] tabular-nums"
                          style={{ color: "var(--text-muted)" }}
                        >
                          {fmtDateTime(idea.createdAt)}
                          {idea.source ? ` · ${idea.source}` : ""}
                        </span>
                      </div>

                      {/* Inline Research Line Selector Dropdown */}
                      <select
                        value={idea.researchLine}
                        onClick={(e) => e.stopPropagation()}
                        onChange={(e) => {
                          void handlePatchIdea(idea, { researchLine: e.target.value });
                        }}
                        aria-label={tr("研究线分类", "Research line")}
                        className="max-w-[140px] cursor-pointer truncate rounded-md border bg-transparent px-2 py-0.5 text-[11.5px] outline-none"
                        style={{
                          borderColor: "var(--border-subtle)",
                          color: "var(--text-secondary)",
                          backgroundColor: "var(--bg-elevated)",
                        }}
                      >
                        <option value="">{tr("未分研究线", "No line")}</option>
                        {allKnownLines.map((line) => (
                          <option key={line} value={line}>
                            {line}
                          </option>
                        ))}
                        {idea.researchLine && !allKnownLines.includes(idea.researchLine) && (
                          <option value={idea.researchLine}>{idea.researchLine}</option>
                        )}
                      </select>
                    </div>

                    {/* Title & Content */}
                    <div className="mt-2.5">
                      <h3
                        className="text-[14px] font-medium leading-relaxed"
                        style={{ color: "var(--text-primary)" }}
                      >
                        {idea.title}
                      </h3>
                      {idea.content && (
                        <p
                          className="mt-1.5 whitespace-pre-wrap text-[13px] leading-relaxed"
                          style={{ color: "var(--text-secondary)" }}
                        >
                          {idea.content}
                        </p>
                      )}
                      {idea.imagePath && (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            setPreviewImagePath(idea.imagePath ?? null);
                          }}
                          className="group/clip relative mt-2.5 block w-full overflow-hidden rounded-xl border text-left transition-colors hover:border-[var(--accent)]"
                          style={{
                            borderColor: "var(--border-subtle)",
                            backgroundColor: "var(--bg-canvas)",
                          }}
                          title={tr("点击查看大图", "Click to view full image")}
                        >
                          <img
                            src={convertAssetUrl(idea.imagePath)}
                            alt={idea.title}
                            loading="lazy"
                            className="max-h-44 w-full object-contain transition-transform duration-200 group-hover/clip:scale-[1.015]"
                          />
                          <span
                            className="pointer-events-none absolute right-2 bottom-2 inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10px] font-medium opacity-0 transition-opacity group-hover/clip:opacity-100"
                            style={{
                              backgroundColor: "rgba(0,0,0,0.65)",
                              color: "#ffffff",
                            }}
                          >
                            <ImageIcon className="h-2.5 w-2.5" />
                            {tr("查看大图", "View full")}
                          </span>
                        </button>
                      )}
                    </div>

                    {/* Inline #tag chips + quick "+" add tag */}
                    <div
                      className="mt-3 flex flex-wrap items-center gap-1.5"
                      onClick={(e) => e.stopPropagation()}
                    >
                      {idea.tags.map((tag) => (
                        <span
                          key={tag}
                          className="group inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11.5px]"
                          style={{
                            backgroundColor: "var(--bg-elevated)",
                            color: "var(--text-secondary)",
                            border: "1px solid var(--border-subtle)",
                          }}
                        >
                          <button
                            type="button"
                            onClick={() => setSelectedTag(selectedTag === tag ? null : tag)}
                            className="hover:underline"
                          >
                            #{tag}
                          </button>
                          <button
                            type="button"
                            onClick={() => void handleRemoveTag(idea, tag)}
                            className="opacity-0 transition-opacity group-hover:opacity-100"
                            style={{ color: "var(--text-muted)" }}
                            aria-label={tr("移除 #{tag}", "Remove #{tag}", { tag })}
                          >
                            <X className="h-2.5 w-2.5" />
                          </button>
                        </span>
                      ))}

                      {addingTagIdeaId === idea.id ? (
                        <input
                          autoFocus
                          type="text"
                          value={inlineTagDraft}
                          onChange={(e) => setInlineTagDraft(e.target.value)}
                          onBlur={() => void handleCommitInlineTag(idea)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") {
                              e.preventDefault();
                              void handleCommitInlineTag(idea);
                            } else if (e.key === "Escape") {
                              setAddingTagIdeaId(null);
                              setInlineTagDraft("");
                            }
                          }}
                          placeholder={tr("输入标签", "Add tag")}
                          className="orion-input h-6 w-24 px-2 text-[11.5px]"
                        />
                      ) : (
                        <button
                          type="button"
                          onClick={() => {
                            setAddingTagIdeaId(idea.id);
                            setInlineTagDraft("");
                          }}
                          title={tr("添加标签", "Add tag")}
                          aria-label={tr("添加标签", "Add tag")}
                          className="inline-flex h-5 w-5 items-center justify-center rounded-md border transition-colors hover:opacity-90"
                          style={{
                            borderColor: "var(--border-subtle)",
                            color: "var(--text-muted)",
                            backgroundColor: "var(--bg-elevated)",
                          }}
                        >
                          <Plus className="h-3 w-3" />
                        </button>
                      )}
                    </div>

                    {/* Linked Zotero Paper & Organized Note Indicators */}
                    {(idea.linkedZoteroKey || idea.organizedMarkdown) && (
                      <div
                        className="mt-2.5 flex flex-wrap items-center gap-2"
                        onClick={(e) => e.stopPropagation()}
                      >
                        {idea.linkedZoteroKey && (
                          <button
                            type="button"
                            onClick={() =>
                              onNavigate("zotero", {
                                zoteroItemKey: idea.linkedZoteroKey ?? undefined,
                              })
                            }
                            className="inline-flex items-center gap-1.5 rounded-md border px-2 py-1 text-[11.5px] transition-colors hover:opacity-85"
                            style={{
                              backgroundColor: "var(--bg-elevated)",
                              borderColor: "var(--border-subtle)",
                              color: "var(--accent)",
                            }}
                          >
                            <BookOpen className="h-3 w-3" />
                            {tr("关联 Zotero 文献", "Zotero")} · {idea.linkedZoteroKey}
                          </button>
                        )}
                        {idea.organizedMarkdown && (
                          <button
                            type="button"
                            onClick={() => openNoteModal(idea, false)}
                            className="inline-flex items-center gap-1.5 rounded-md border px-2 py-1 text-[11.5px] transition-colors hover:opacity-85"
                            style={{
                              backgroundColor: "var(--emerald-soft)",
                              borderColor: "var(--emerald-border)",
                              color: "var(--emerald)",
                            }}
                          >
                            <FileText className="h-3 w-3" />
                            {tr("查看结构化 Idea 笔记", "View Structured Note")}
                          </button>
                        )}
                      </div>
                    )}
                  </div>

                  {/* Card Footer Action Row */}
                  <div
                    className="mt-3.5 flex flex-wrap items-center justify-between gap-2 border-t pt-3"
                    style={{ borderColor: "var(--border-subtle)" }}
                    onClick={(e) => e.stopPropagation()}
                  >
                    <div className="flex items-center gap-1">
                      {idea.status !== "kept" && idea.status !== "organized" ? (
                        <button
                          type="button"
                          onClick={() =>
                            void handlePatchIdea(
                              idea,
                              { status: "kept" },
                              tr("已标记为保留", "Marked as kept"),
                            )
                          }
                          className="orion-btn-ghost px-2 py-1 text-[12px]"
                        >
                          {tr("保留", "Keep")}
                        </button>
                      ) : (
                        <button
                          type="button"
                          onClick={() =>
                            void handlePatchIdea(
                              idea,
                              { status: "inbox" },
                              tr("已退回待处理", "Moved back to inbox"),
                            )
                          }
                          className="orion-btn-ghost px-2 py-1 text-[12px]"
                        >
                          {tr("待处理", "Inbox")}
                        </button>
                      )}

                      {idea.status !== "discarded" && (
                        <button
                          type="button"
                          onClick={() =>
                            void handlePatchIdea(
                              idea,
                              { status: "discarded" },
                              tr("已归入丢弃记录", "Moved to discarded"),
                            )
                          }
                          className="orion-btn-ghost px-2 py-1 text-[12px]"
                          title={tr("丢弃（保留记录）", "Discard (keep record)")}
                          aria-label={tr("丢弃（保留记录）", "Discard (keep record)")}
                        >
                          <X className="h-3.5 w-3.5" />
                        </button>
                      )}

                      <button
                        type="button"
                        onClick={() => openEditModal(idea)}
                        className="orion-btn-ghost p-1.5"
                        title={tr("编辑 Idea", "Edit idea")}
                        aria-label={tr("编辑 Idea", "Edit idea")}
                      >
                        <Edit3 className="h-3.5 w-3.5" />
                      </button>

                      <button
                        type="button"
                        onClick={() => setDeleteTarget(idea)}
                        className="orion-btn-ghost p-1.5"
                        title={tr("永久删除", "Delete permanently")}
                        aria-label={tr("永久删除", "Delete permanently")}
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>

                    <button
                      type="button"
                      onClick={() => openNoteModal(idea, !idea.organizedMarkdown)}
                      className="orion-btn-secondary px-2.5 py-1 text-[12px]"
                    >
                      <Sparkles className="h-3.5 w-3.5" style={{ color: "var(--accent)" }} />
                      {idea.organizedMarkdown
                        ? tr("Idea 笔记", "View Note")
                        : tr("整理成 Idea 笔记", "Organize Note")}
                    </button>
                  </div>
                  </article>
                </StaggerItem>
              );
            })}
          </div>
        )}
      </div>

      {/* Create / Edit Idea Modal */}
      <Modal
        open={editorOpen}
        onClose={() => setEditorOpen(false)}
        size="md"
        title={form.id ? tr("编辑 Idea", "Edit Idea") : tr("新建 Idea", "New Idea")}
        footer={
          <>
            <button
              type="button"
              onClick={() => setEditorOpen(false)}
              className="orion-btn-secondary px-3.5 py-1.5 text-[13px]"
            >
              {tr("取消", "Cancel")}
            </button>
            <button
              type="button"
              disabled={savingForm || !form.title.trim()}
              onClick={(e) => void handleSaveForm(e)}
              className="orion-btn-primary px-4 py-1.5 text-[13px]"
            >
              {savingForm && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              {tr("保存", "Save")}
            </button>
          </>
        }
      >
        <form onSubmit={(e) => void handleSaveForm(e)} className="space-y-3.5">
          <div>
            <label
              className="mb-1 block text-[12px] font-medium"
              style={{ color: "var(--text-secondary)" }}
            >
              {tr("标题 / 核心想法 *", "Title / Core Idea *")}
            </label>
            <input
              type="text"
              value={form.title}
              onChange={(e) => setForm({ ...form, title: e.target.value })}
              className="orion-input w-full px-3 py-2 text-[13.5px]"
              placeholder={tr(
                "简明概括假设或切入点...",
                "Briefly summarize the hypothesis or angle...",
              )}
            />
          </div>

          <div>
            <label
              className="mb-1 block text-[12px] font-medium"
              style={{ color: "var(--text-secondary)" }}
            >
              {tr("详细内容与验证思路", "Details & Validation Plan")}
            </label>
            <textarea
              rows={4}
              value={form.content}
              onChange={(e) => setForm({ ...form, content: e.target.value })}
              className="orion-input w-full px-3 py-2 text-[13px] leading-relaxed"
              placeholder={tr(
                "补充依据、对照设计、算力或实验成本评估...",
                "Add rationale, control design, compute or lab cost estimates...",
              )}
            />
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div>
              <label
                className="mb-1 block text-[12px] font-medium"
                style={{ color: "var(--text-secondary)" }}
              >
                {tr("研究线", "Research Line")}
              </label>
              <input
                type="text"
                list="ideas-page-lines"
                value={form.researchLine}
                onChange={(e) => setForm({ ...form, researchLine: e.target.value })}
                className="orion-input w-full px-3 py-1.5 text-[13px]"
                placeholder={tr("如 多模态学习 / 计算生物学", "e.g. Multimodal Learning / Comp Bio")}
              />
              <datalist id="ideas-page-lines">
                {allKnownLines.map((line) => (
                  <option key={line} value={line} />
                ))}
              </datalist>
            </div>

            <div>
              <label
                className="mb-1 block text-[12px] font-medium"
                style={{ color: "var(--text-secondary)" }}
              >
                {tr("状态", "Status")}
              </label>
              <select
                value={form.status}
                onChange={(e) => setForm({ ...form, status: e.target.value as IdeaStatus })}
                className="orion-input w-full px-2.5 py-1.5 text-[13px]"
              >
                <option value="inbox">{tr("新（待处理）", "New (Inbox)")}</option>
                <option value="kept">{tr("保留", "Kept")}</option>
                <option value="organized">{tr("已整理", "Organized")}</option>
                <option value="discarded">{tr("丢弃", "Discarded")}</option>
              </select>
            </div>

            <div>
              <label
                className="mb-1 block text-[12px] font-medium"
                style={{ color: "var(--text-secondary)" }}
              >
                {tr("优先级", "Priority")}
              </label>
              <select
                value={form.priority}
                onChange={(e) => setForm({ ...form, priority: e.target.value as IdeaPriority })}
                className="orion-input w-full px-2.5 py-1.5 text-[13px]"
              >
                {(["high", "medium", "low"] as const).map((p) => (
                  <option key={p} value={p}>
                    {isEn ? PRIORITY_LABEL[p].en : PRIORITY_LABEL[p].zh}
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
                {tr("标签（逗号或空格分隔）", "Tags (comma or space separated)")}
              </label>
              <input
                type="text"
                value={form.tagsText}
                onChange={(e) => setForm({ ...form, tagsText: e.target.value })}
                className="orion-input w-full px-3 py-1.5 text-[13px]"
                placeholder={tr("方法学, 湿实验验证, 机制", "methods, wet-lab, mechanism")}
              />
            </div>

            <div>
              <label
                className="mb-1 block text-[12px] font-medium"
                style={{ color: "var(--text-secondary)" }}
              >
                {tr("来源", "Source")}
              </label>
              <input
                type="text"
                value={form.source}
                onChange={(e) => setForm({ ...form, source: e.target.value })}
                className="orion-input w-full px-3 py-1.5 text-[13px]"
                placeholder={tr("文献伴读 / 组会 / 灵感", "Paper reading / Lab meeting / Spark")}
              />
            </div>
          </div>
        </form>
      </Modal>

      {/* Merge Ideas Modal */}
      <Modal
        open={mergeModalOpen}
        onClose={() => setMergeModalOpen(false)}
        size="md"
        title={tr("合并 {n} 条 Idea", "Merge {n} Ideas", { n: selectedIds.length })}
        footer={
          <>
            <button
              type="button"
              onClick={() => setMergeModalOpen(false)}
              className="orion-btn-secondary px-3.5 py-1.5 text-[13px]"
            >
              {tr("取消", "Cancel")}
            </button>
            <button
              type="button"
              disabled={mergeSubmitting || !mergeTitle.trim()}
              onClick={() => void handleExecuteMerge()}
              className="orion-btn-primary px-4 py-1.5 text-[13px]"
            >
              {mergeSubmitting && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              {tr("确认合并", "Merge")}
            </button>
          </>
        }
      >
        <div className="space-y-3.5">
          <div>
            <label
              className="mb-1 block text-[12px] font-medium"
              style={{ color: "var(--text-secondary)" }}
            >
              {tr("合并后标题 *", "Merged Title *")}
            </label>
            <input
              type="text"
              value={mergeTitle}
              onChange={(e) => setMergeTitle(e.target.value)}
              className="orion-input w-full px-3 py-2 text-[13.5px]"
            />
          </div>
          <div>
            <label
              className="mb-1 block text-[12px] font-medium"
              style={{ color: "var(--text-secondary)" }}
            >
              {tr("研究线", "Research Line")}
            </label>
            <input
              type="text"
              value={mergeLine}
              onChange={(e) => setMergeLine(e.target.value)}
              className="orion-input w-full px-3 py-1.5 text-[13px]"
            />
          </div>
          <div>
            <label
              className="mb-1 block text-[12px] font-medium"
              style={{ color: "var(--text-secondary)" }}
            >
              {tr("合并内容", "Merged Content")}
            </label>
            <textarea
              rows={6}
              value={mergeContent}
              onChange={(e) => setMergeContent(e.target.value)}
              className="orion-input w-full px-3 py-2 text-[13px] leading-relaxed"
            />
          </div>
          <label
            className="flex cursor-pointer items-center gap-2 text-[12.5px]"
            style={{ color: "var(--text-secondary)" }}
          >
            <input
              type="checkbox"
              checked={mergeArchiveOriginals}
              onChange={(e) => setMergeArchiveOriginals(e.target.checked)}
              className="rounded"
            />
            {tr(
              "合并后将原始条目自动归入「丢弃（保留记录）」以保持待处理区整洁",
              "Archive original items as Discarded after merging to keep Pending clean",
            )}
          </label>
        </div>
      </Modal>

      {/* AI Live Streaming Organize & Structured Note Editor Modal */}
      <Modal
        open={Boolean(organizeIdea)}
        onClose={() => {
          if (organizeStreaming && organizeRunId) {
            void codexCancel(organizeRunId);
          }
          setOrganizeIdea(null);
          organizeIdeaIdRef.current = null;
          setOrganizeStreaming(false);
          setOrganizeRunId(null);
          organizeRunIdRef.current = null;
        }}
        size="xl"
        title={
          <span className="inline-flex items-center gap-2">
            <Sparkles className="h-4 w-4" style={{ color: "var(--accent)" }} />
            {tr("结构化 Idea 笔记", "Structured Idea Note")}
          </span>
        }
        subtitle={organizeIdea?.title}
        footer={
          <div className="flex w-full flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              {organizeMarkdown && (
                <button
                  type="button"
                  onClick={() => {
                    void navigator.clipboard.writeText(organizeMarkdown);
                    toast.success(tr("已复制笔记 Markdown", "Markdown copied"));
                  }}
                  className="orion-btn-secondary px-3 py-1.5 text-[12.5px]"
                >
                  <Copy className="h-3.5 w-3.5" />
                  {tr("复制 MD", "Copy MD")}
                </button>
              )}
              {organizeUsage && (
                <span className="text-[11.5px] tabular-nums" style={{ color: "var(--text-muted)" }}>
                  Tokens: {organizeUsage.inputTokens + organizeUsage.outputTokens}
                </span>
              )}
            </div>

            <div className="flex items-center gap-2">
              {organizeStreaming ? (
                <button
                  type="button"
                  onClick={() => organizeRunId && void codexCancel(organizeRunId)}
                  className="orion-btn-danger px-3.5 py-1.5 text-[12.5px]"
                >
                  <Square className="h-3 w-3 fill-current" />
                  {tr("停止生成", "Stop")}
                </button>
              ) : (
                <>
                  <button
                    type="button"
                    onClick={() => {
                      setOrganizeIdea(null);
                      organizeIdeaIdRef.current = null;
                    }}
                    className="orion-btn-secondary px-3.5 py-1.5 text-[12.5px]"
                  >
                    {tr("关闭", "Close")}
                  </button>
                  <button
                    type="button"
                    disabled={savingMarkdown}
                    onClick={() => void handleSaveOrganizedNote()}
                    className="orion-btn-primary px-4 py-1.5 text-[12.5px]"
                  >
                    {savingMarkdown && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                    {tr("保存笔记", "Save Note")}
                  </button>
                </>
              )}
            </div>
          </div>
        }
      >
        <div className="space-y-3.5">
          {/* Prompt bar to trigger or re-run AI Organize */}
          <div className="flex flex-wrap items-center gap-2">
            <input
              type="text"
              value={organizeInstruction}
              onChange={(e) => setOrganizeInstruction(e.target.value)}
              disabled={organizeStreaming}
              placeholder={tr(
                "可选：补充整理指令（如：侧重湿实验对照组设计、预期阴性结果与潜在风险）",
                "Optional instructions (e.g., focus on controls, expected negative results, and risks)",
              )}
              className="orion-input flex-1 px-3 py-1.5 text-[12.5px]"
            />
            <button
              type="button"
              disabled={organizeStreaming || !organizeIdea}
              onClick={() => organizeIdea && void startAiOrganize(organizeIdea, organizeInstruction)}
              className="orion-btn-primary shrink-0 px-3.5 py-1.5 text-[12.5px]"
            >
              {organizeStreaming ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Sparkles className="h-3.5 w-3.5" />
              )}
              {organizeMarkdown
                ? tr("AI 重新整理", "Re-organize with AI")
                : tr("AI 生成笔记", "Organize with AI")}
            </button>

            <div className="orion-segment">
              <button
                type="button"
                data-active={organizeMode === "preview"}
                onClick={() => setOrganizeMode("preview")}
                className="orion-segment-item"
              >
                {tr("预览", "Preview")}
              </button>
              <button
                type="button"
                data-active={organizeMode === "edit"}
                onClick={() => setOrganizeMode("edit")}
                className="orion-segment-item"
              >
                {tr("编辑 MD", "Edit MD")}
              </button>
            </div>
          </div>

          {(organizeStreaming || organizeStatusText) && (
            <div
              className="flex items-center gap-2 rounded-lg px-3 py-2 text-[12px]"
              style={{
                backgroundColor: "var(--bg-elevated)",
                color: "var(--text-secondary)",
              }}
            >
              {organizeStreaming && (
                <Loader2
                  className="h-3.5 w-3.5 shrink-0 animate-spin"
                  style={{ color: "var(--accent)" }}
                />
              )}
              <span>{organizeStatusText || tr("正在连接 AI...", "Connecting to AI...")}</span>
            </div>
          )}

          {organizeError && (
            <div
              className="rounded-lg px-3 py-2 text-[12.5px]"
              style={{
                backgroundColor: "var(--danger-soft)",
                border: "1px solid var(--danger-border)",
                color: "var(--danger)",
              }}
            >
              {organizeError}
            </div>
          )}

          {organizeMode === "edit" ? (
            <textarea
              rows={15}
              value={organizeMarkdown}
              onChange={(e) => setOrganizeMarkdown(e.target.value)}
              placeholder={tr(
                "在此编写或微调结构化科研假设、实验方案与验证标准...",
                "Write or refine structured hypotheses, experimental plan, and validation criteria...",
              )}
              className="orion-input w-full p-3.5 font-mono text-[12.5px] leading-relaxed"
            />
          ) : (
            <div
              className="min-h-[280px] rounded-xl p-4"
              style={{
                backgroundColor: "var(--bg-elevated)",
                border: "1px solid var(--border-subtle)",
              }}
            >
              {organizeMarkdown ? (
                <MarkdownView content={organizeMarkdown} />
              ) : (
                <EmptyState
                  compact
                  icon={<Sparkles className="h-5 w-5" />}
                  title={
                    organizeStreaming
                      ? tr("正在生成笔记...", "Generating note...")
                      : tr("尚无结构化笔记", "No structured note yet")
                  }
                />
              )}
            </div>
          )}
        </div>
      </Modal>

      <ConfirmDialog
        open={Boolean(deleteTarget)}
        onClose={() => setDeleteTarget(null)}
        onConfirm={() => void handleConfirmDelete()}
        loading={deleting}
        title={tr("删除 Idea", "Delete Idea")}
        description={tr(
          "确定永久删除「{title}」？此操作不可撤销。",
          "Permanently delete \"{title}\"? This cannot be undone.",
          { title: deleteTarget?.title ?? "" },
        )}
        confirmText={tr("确认删除", "Delete")}
        cancelText={tr("取消", "Cancel")}
      />

      {/* Image Clip Lightbox Preview */}
      <SpringModal
        open={Boolean(previewImagePath)}
        onClose={() => setPreviewImagePath(null)}
        panelClassName="relative max-h-[88vh] max-w-[88vw] overflow-hidden rounded-2xl border border-[var(--border-strong)] bg-[var(--bg-surface)] p-2 shadow-2xl"
      >
        {previewImagePath && (
          <div className="relative flex items-center justify-center">
            <img
              src={convertAssetUrl(previewImagePath)}
              alt={tr("文献截图预览", "Paper figure preview")}
              className="max-h-[82vh] max-w-[84vw] rounded-xl object-contain"
            />
            <button
              type="button"
              onClick={() => setPreviewImagePath(null)}
              aria-label={tr("关闭预览", "Close preview")}
              className="absolute top-2 right-2 rounded-full bg-black/65 p-1.5 text-white hover:bg-black/85"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        )}
      </SpringModal>
    </div>
  );
}
