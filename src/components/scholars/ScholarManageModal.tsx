import { useState } from "react";
import { motion } from "motion/react";
import {
  BookOpen,
  Building2,
  Check,
  Edit3,
  FileText,
  Loader2,
  Plus,
  Search,
  Sparkles,
  Stethoscope,
  Trash2,
  UserPlus,
  X,
} from "lucide-react";
import type {
  ResearchTopic,
  Scholar,
  ScholarInput,
  ScholarSearchCandidate,
} from "../../types/orion";
import {
  scholarDelete,
  scholarSearchAuthors,
  scholarUpsert,
  topicDelete,
  topicUpsert,
} from "../../lib/tauri";
import { AnimatedNumber, ORION_SPRING_PILL, SpringModal } from "../Motion";
import { formatNumberCompact } from "./useOrionTheme";

interface ScholarManageModalProps {
  open: boolean;
  onClose: () => void;
  scholars: Scholar[];
  topics: ResearchTopic[];
  onChanged: () => Promise<void>;
}

type SearchSourceFilter = "all" | "pubmed" | "openalex";

const EMPTY_SCHOLAR: ScholarInput = {
  id: null,
  name: "",
  affiliation: "",
  researchFocus: "",
  homepageUrl: "",
  orcid: "",
  openalexId: "",
  pubmedQuery: "",
  googleScholarId: "",
  hIndex: 0,
  worksCount: 0,
  citationsCount: 0,
  tags: [],
  active: true,
};

const TOPIC_COLORS = ["#f97316", "#3b82f6", "#10b981", "#a855f7", "#ec4899", "#eab308"];

const SOURCE_META: Record<
  string,
  { label: string; className: string }
> = {
  pubmed: {
    label: "PubMed 医学",
    className: "border-emerald-500/35 bg-emerald-500/12 text-[var(--emerald,#10b981)]",
  },
  europepmc: {
    label: "Europe PMC",
    className: "border-teal-500/35 bg-teal-500/12 text-teal-400",
  },
  openalex: {
    label: "OpenAlex",
    className: "border-blue-500/35 bg-blue-500/12 text-[var(--accent)]",
  },
  merged: {
    label: "PubMed + OpenAlex",
    className: "border-purple-500/35 bg-purple-500/12 text-[var(--purple,#a855f7)]",
  },
};

export function ScholarManageModal({
  open,
  onClose,
  scholars,
  topics,
  onChanged,
}: ScholarManageModalProps) {
  const [tab, setTab] = useState<"scholars" | "topics">("scholars");

  // Multi-source scholar search state (PubMed + Europe PMC + OpenAlex)
  const [searchQuery, setSearchQuery] = useState("");
  const [affiliationFilter, setAffiliationFilter] = useState("");
  const [sourceFilter, setSourceFilter] = useState<SearchSourceFilter>("all");
  const [searchLoading, setSearchLoading] = useState(false);
  const [searchResults, setSearchResults] = useState<ScholarSearchCandidate[]>([]);
  const [searchError, setSearchError] = useState<string | null>(null);

  // Scholar form state
  const [form, setForm] = useState<ScholarInput>(EMPTY_SCHOLAR);
  const [tagsText, setTagsText] = useState("");
  const [savingScholar, setSavingScholar] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  // Topic form state
  const [topicId, setTopicId] = useState<string | null>(null);
  const [topicName, setTopicName] = useState("");
  const [topicKeywords, setTopicKeywords] = useState("");
  const [topicDesc, setTopicDesc] = useState("");
  const [topicColor, setTopicColor] = useState(TOPIC_COLORS[0]);
  const [savingTopic, setSavingTopic] = useState(false);

  async function handleSearchAuthors() {
    const q = searchQuery.trim();
    if (!q) return;
    setSearchLoading(true);
    setSearchError(null);
    try {
      const sources =
        sourceFilter === "pubmed"
          ? ["pubmed", "europepmc"]
          : sourceFilter === "openalex"
            ? ["openalex"]
            : ["pubmed", "europepmc", "openalex"];

      const list = await scholarSearchAuthors({
        query: q,
        sources,
        affiliation: affiliationFilter.trim() || undefined,
      });
      setSearchResults(list);
      if (list.length === 0) {
        setSearchError(
          sourceFilter === "pubmed"
            ? "未在 PubMed / Europe PMC 匹配到医学学者，建议尝试英文拼音（如 Zhang Wei / Wang Y）并搭配医院或科室关键词。"
            : "未找到匹配的学者，可尝试切换至「PubMed 医学」或输入英文姓名 + 机构关键词。",
        );
      }
    } catch (err) {
      setSearchError(err instanceof Error ? err.message : String(err));
    } finally {
      setSearchLoading(false);
    }
  }

  function applyCandidate(cand: ScholarSearchCandidate) {
    const focusParts =
      cand.topics.length > 0
        ? cand.topics.slice(0, 3)
        : cand.recentJournals.slice(0, 2);

    setForm((prev) => ({
      ...prev,
      name: cand.displayName,
      affiliation: cand.affiliation || prev.affiliation || "",
      openalexId: cand.openalexId || prev.openalexId || "",
      pubmedQuery: cand.pubmedQuery || prev.pubmedQuery || "",
      orcid: cand.orcid || prev.orcid || "",
      hIndex: cand.hIndex || prev.hIndex || 0,
      worksCount: cand.worksCount || prev.worksCount || 0,
      citationsCount: cand.citationsCount || prev.citationsCount || 0,
      researchFocus: focusParts.join(" / ") || prev.researchFocus || "",
      active: true,
    }));

    const autoTags =
      cand.topics.length > 0
        ? cand.topics.slice(0, 4)
        : cand.source === "pubmed" || cand.source === "europepmc"
          ? ["PubMed 医学", ...cand.recentJournals.slice(0, 2)]
          : [];
    if (autoTags.length > 0) {
      setTagsText(autoTags.join(", "));
    }
    setSearchResults([]);
  }

  function startEditScholar(s: Scholar) {
    setForm({
      id: s.id,
      name: s.name,
      affiliation: s.affiliation,
      researchFocus: s.researchFocus,
      homepageUrl: s.homepageUrl,
      orcid: s.orcid,
      openalexId: s.openalexId,
      pubmedQuery: s.pubmedQuery ?? "",
      googleScholarId: s.googleScholarId,
      hIndex: s.hIndex,
      worksCount: s.worksCount,
      citationsCount: s.citationsCount,
      tags: s.tags,
      active: s.active,
    });
    setTagsText(s.tags.join(", "));
    setFormError(null);
  }

  function resetScholarForm() {
    setForm(EMPTY_SCHOLAR);
    setTagsText("");
    setFormError(null);
  }

  async function handleSaveScholar(e: React.FormEvent) {
    e.preventDefault();
    if (!form.name.trim()) {
      setFormError("请输入学者姓名");
      return;
    }
    setSavingScholar(true);
    setFormError(null);
    try {
      const parsedTags = tagsText
        .split(/[,，/]/)
        .map((s) => s.trim())
        .filter(Boolean);
      await scholarUpsert({
        ...form,
        name: form.name.trim(),
        pubmedQuery: form.pubmedQuery?.trim() || "",
        tags: parsedTags,
      });
      resetScholarForm();
      await onChanged();
    } catch (err) {
      setFormError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingScholar(false);
    }
  }

  async function handleDeleteScholar(id: string) {
    try {
      await scholarDelete(id);
      if (form.id === id) resetScholarForm();
      await onChanged();
    } catch (err) {
      setFormError(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleSaveTopic(e: React.FormEvent) {
    e.preventDefault();
    if (!topicName.trim()) return;
    setSavingTopic(true);
    try {
      const keywords = topicKeywords
        .split(/[,，\n]/)
        .map((k) => k.trim())
        .filter(Boolean);
      await topicUpsert({
        id: topicId,
        name: topicName.trim(),
        keywords: keywords.length > 0 ? keywords : [topicName.trim()],
        description: topicDesc.trim(),
        color: topicColor,
        active: true,
      });
      setTopicId(null);
      setTopicName("");
      setTopicKeywords("");
      setTopicDesc("");
      await onChanged();
    } finally {
      setSavingTopic(false);
    }
  }

  function startEditTopic(t: ResearchTopic) {
    setTopicId(t.id);
    setTopicName(t.name);
    setTopicKeywords(t.keywords.join(", "));
    setTopicDesc(t.description);
    setTopicColor(t.color || TOPIC_COLORS[0]);
  }

  async function handleDeleteTopic(id: string) {
    await topicDelete(id);
    if (topicId === id) {
      setTopicId(null);
      setTopicName("");
      setTopicKeywords("");
      setTopicDesc("");
    }
    await onChanged();
  }

  return (
    <SpringModal
      open={open}
      onClose={onClose}
      panelClassName="flex max-h-[90vh] w-full max-w-5xl flex-col overflow-hidden rounded-2xl border border-[var(--border-strong)] bg-[var(--bg-surface)] shadow-2xl"
    >
      {/* Header */}
      <div className="flex items-center justify-between border-b border-[var(--border-subtle)] px-5 py-3.5">
        <div className="flex items-center gap-3">
          <h2 className="text-base font-semibold text-[var(--text-primary)]">
            管理追踪名单与研究主题
          </h2>
          <div className="flex rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-0.5 text-xs">
            <button
              type="button"
              data-ripple="true"
              onClick={() => setTab("scholars")}
              className={`relative rounded-md px-3 py-1 font-medium transition-colors ${
                tab === "scholars"
                  ? "text-white"
                  : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              }`}
            >
              {tab === "scholars" && (
                <motion.span
                  layoutId="scholar-manage-tab"
                  transition={ORION_SPRING_PILL}
                  className="pointer-events-none absolute inset-0 rounded-md bg-[var(--accent)]"
                />
              )}
              <span className="relative z-10">
                学者名单 (<AnimatedNumber value={scholars.length} />)
              </span>
            </button>
            <button
              type="button"
              data-ripple="true"
              onClick={() => setTab("topics")}
              className={`relative rounded-md px-3 py-1 font-medium transition-colors ${
                tab === "topics"
                  ? "text-white"
                  : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              }`}
            >
              {tab === "topics" && (
                <motion.span
                  layoutId="scholar-manage-tab"
                  transition={ORION_SPRING_PILL}
                  className="pointer-events-none absolute inset-0 rounded-md bg-[var(--accent)]"
                />
              )}
              <span className="relative z-10">
                研究主题 (<AnimatedNumber value={topics.length} />)
              </span>
            </button>
          </div>
        </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-5">
          {tab === "scholars" ? (
            <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
              {/* Left: Multi-Source Biomedical & Academic Search + Editor Form */}
              <div className="space-y-4 lg:col-span-7">
                {/* Multi-Source Live Search */}
                <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3.5">
                  <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5 text-xs font-medium text-[var(--text-primary)]">
                      <Sparkles className="h-3.5 w-3.5 text-[var(--accent)]" />
                      多源学者搜索（PubMed 医学 + Europe PMC + OpenAlex）
                    </div>

                    {/* Source Selector Chips */}
                    <div className="flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-0.5 text-[11px]">
                      {(
                        [
                          { id: "all" as SearchSourceFilter, label: "全部来源" },
                          { id: "pubmed" as SearchSourceFilter, label: "PubMed 医学" },
                          { id: "openalex" as SearchSourceFilter, label: "OpenAlex 综合" },
                        ] as const
                      ).map((src) => {
                        const active = sourceFilter === src.id;
                        return (
                          <button
                            key={src.id}
                            type="button"
                            onClick={() => setSourceFilter(src.id)}
                            className={`rounded-md px-2 py-0.5 font-medium transition-colors ${
                              active
                                ? "bg-[var(--accent)] text-white"
                                : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                            }`}
                          >
                            {src.label}
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  {/* Query + Optional Affiliation Filter */}
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-12">
                    <div className="relative sm:col-span-6">
                      <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
                      <input
                        type="text"
                        value={searchQuery}
                        onChange={(e) => setSearchQuery(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") {
                            e.preventDefault();
                            void handleSearchAuthors();
                          }
                        }}
                        placeholder="学者姓名 / ORCID，如 Jennifer Doudna / Yann LeCun"
                        className="h-8 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] pr-2.5 pl-8 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                      />
                    </div>
                    <div className="relative sm:col-span-4">
                      <Building2 className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
                      <input
                        type="text"
                        value={affiliationFilter}
                        onChange={(e) => setAffiliationFilter(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") {
                            e.preventDefault();
                            void handleSearchAuthors();
                          }
                        }}
                        placeholder="机构/医院筛选（可选）"
                        className="h-8 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] pr-2.5 pl-8 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                      />
                    </div>
                    <button
                      type="button"
                      disabled={searchLoading || !searchQuery.trim()}
                      onClick={() => void handleSearchAuthors()}
                      className="inline-flex h-8 items-center justify-center gap-1.5 rounded-lg bg-[var(--accent)] px-3 text-xs font-medium text-white hover:opacity-90 disabled:opacity-50 sm:col-span-2"
                    >
                      {searchLoading ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <Search className="h-3.5 w-3.5" />
                      )}
                      搜索
                    </button>
                  </div>

                  {searchError && (
                    <p className="mt-2 text-xs text-[var(--amber,#f59e0b)]">{searchError}</p>
                  )}

                  {searchResults.length > 0 && (
                    <div className="mt-2.5 max-h-64 space-y-2 overflow-y-auto pr-1">
                      {searchResults.map((cand, idx) => {
                        const meta = SOURCE_META[cand.source] ?? {
                          label: cand.source,
                          className:
                            "border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-secondary)]",
                        };
                        const isPubmedOnly =
                          cand.source === "pubmed" || cand.source === "europepmc";
                        const key =
                          cand.openalexId ||
                          cand.pubmedQuery ||
                          cand.orcid ||
                          `${cand.displayName}-${idx}`;

                        return (
                          <button
                            key={key}
                            type="button"
                            onClick={() => applyCandidate(cand)}
                            className="flex w-full flex-col gap-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 text-left transition-colors hover:border-[var(--accent)]"
                          >
                            <div className="flex items-start justify-between gap-2">
                              <div className="min-w-0 flex-1">
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <span className="truncate text-xs font-semibold text-[var(--text-primary)]">
                                    {cand.displayName}
                                  </span>
                                  <span
                                    className={`inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-[10px] font-medium ${meta.className}`}
                                  >
                                    {(cand.source === "pubmed" ||
                                      cand.source === "europepmc" ||
                                      cand.source === "merged") && (
                                      <Stethoscope className="h-2.5 w-2.5" />
                                    )}
                                    {meta.label}
                                  </span>
                                </div>
                                <div className="mt-0.5 truncate text-[11px] text-[var(--text-secondary)]">
                                  {cand.affiliation || "未知机构"}
                                </div>
                                <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 font-mono text-[10px] text-[var(--text-muted)]">
                                  {cand.orcid && <span>ORCID: {cand.orcid}</span>}
                                  {cand.openalexId && <span>OpenAlex: {cand.openalexId}</span>}
                                  {cand.pubmedQuery && (
                                    <span className="max-w-[260px] truncate" title={cand.pubmedQuery}>
                                      PubMed: {cand.pubmedQuery}
                                    </span>
                                  )}
                                </div>
                              </div>

                              <div className="shrink-0 text-right text-[11px] tabular-nums text-[var(--text-secondary)]">
                                {cand.citationsCount > 0 ? (
                                  <div>被引 {formatNumberCompact(cand.citationsCount)}</div>
                                ) : null}
                                <div className="text-[var(--text-muted)]">
                                  {!isPubmedOnly && cand.hIndex > 0 ? `h=${cand.hIndex} · ` : ""}
                                  {cand.worksCount > 0 ? `${cand.worksCount} 篇` : "医学作者"}
                                </div>
                              </div>
                            </div>

                            {/* Recent Journals Chips */}
                            {cand.recentJournals && cand.recentJournals.length > 0 && (
                              <div className="flex flex-wrap items-center gap-1">
                                <BookOpen className="h-3 w-3 shrink-0 text-[var(--text-muted)]" />
                                {cand.recentJournals.slice(0, 3).map((j) => (
                                  <span
                                    key={j}
                                    className="max-w-[160px] truncate rounded bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[10px] text-[var(--text-secondary)]"
                                  >
                                    {j}
                                  </span>
                                ))}
                              </div>
                            )}

                            {/* Sample Papers (helps disambiguate homonymous medical authors!) */}
                            {cand.samplePapers && cand.samplePapers.length > 0 && (
                              <div className="space-y-0.5 border-t border-[var(--border-subtle)] pt-1.5">
                                {cand.samplePapers.slice(0, 2).map((paperTitle, pIdx) => (
                                  <div
                                    key={`${pIdx}-${paperTitle.slice(0, 20)}`}
                                    className="flex items-start gap-1 text-[10.5px] text-[var(--text-muted)]"
                                  >
                                    <FileText className="mt-0.5 h-2.5 w-2.5 shrink-0 opacity-70" />
                                    <span className="line-clamp-1">{paperTitle}</span>
                                  </div>
                                ))}
                              </div>
                            )}
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>

                {/* Scholar upsert form */}
                <form
                  onSubmit={(e) => void handleSaveScholar(e)}
                  className="space-y-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-4"
                >
                  <div className="flex items-center justify-between">
                    <span className="flex items-center gap-1.5 text-xs font-semibold text-[var(--text-primary)]">
                      <UserPlus className="h-3.5 w-3.5 text-[var(--accent)]" />
                      {form.id ? "编辑学者信息" : "新增追踪学者"}
                    </span>
                    {form.id && (
                      <button
                        type="button"
                        onClick={resetScholarForm}
                        className="text-xs text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                      >
                        切换为新增
                      </button>
                    )}
                  </div>

                  <div className="grid grid-cols-2 gap-2.5">
                    <div>
                      <label className="mb-1 block text-[11px] text-[var(--text-muted)]">
                        学者姓名 *
                      </label>
                      <input
                        value={form.name}
                        onChange={(e) => setForm({ ...form, name: e.target.value })}
                        placeholder="如 Jennifer Doudna / Fabian Theis"
                        className="h-8 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                      />
                    </div>
                    <div>
                      <label className="mb-1 block text-[11px] text-[var(--text-muted)]">
                        所属机构 / 医院 / 课题组
                      </label>
                      <input
                        value={form.affiliation ?? ""}
                        onChange={(e) => setForm({ ...form, affiliation: e.target.value })}
                        placeholder="MIT / Stanford / 清华大学"
                        className="h-8 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                      />
                    </div>
                    <div>
                      <label className="mb-1 block text-[11px] text-[var(--text-muted)]">
                        OpenAlex ID
                      </label>
                      <input
                        value={form.openalexId ?? ""}
                        onChange={(e) => setForm({ ...form, openalexId: e.target.value })}
                        placeholder="A5023888391（医学学者可留空）"
                        className="h-8 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 font-mono text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                      />
                    </div>
                    <div>
                      <label className="mb-1 block text-[11px] text-[var(--text-muted)]">
                        ORCID
                      </label>
                      <input
                        value={form.orcid ?? ""}
                        onChange={(e) => setForm({ ...form, orcid: e.target.value })}
                        placeholder="0000-0002-..."
                        className="h-8 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 font-mono text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                      />
                    </div>
                    <div className="col-span-2">
                      <label className="mb-1 flex items-center justify-between text-[11px] text-[var(--text-muted)]">
                        <span className="inline-flex items-center gap-1">
                          <Stethoscope className="h-3 w-3 text-[var(--emerald,#10b981)]" />
                          PubMed 检索式（医学学者同步专用，选中上方 PubMed 候选自动填充）
                        </span>
                      </label>
                      <input
                        value={form.pubmedQuery ?? ""}
                        onChange={(e) => setForm({ ...form, pubmedQuery: e.target.value })}
                        placeholder='例如 Doudna J[Author] AND Berkeley[Affiliation]（留空则按姓名+机构自动检索）'
                        className="h-8 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 font-mono text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                      />
                    </div>
                    <div className="col-span-2">
                      <label className="mb-1 block text-[11px] text-[var(--text-muted)]">
                        研究方向描述
                      </label>
                      <input
                        value={form.researchFocus ?? ""}
                        onChange={(e) => setForm({ ...form, researchFocus: e.target.value })}
                        placeholder="Machine learning, Genomics, Computational biology"
                        className="h-8 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                      />
                    </div>
                    <div className="col-span-2 grid grid-cols-3 gap-2">
                      <div>
                        <label className="mb-1 block text-[11px] text-[var(--text-muted)]">
                          总被引
                        </label>
                        <input
                          type="number"
                          value={form.citationsCount ?? 0}
                          onChange={(e) =>
                            setForm({ ...form, citationsCount: Number(e.target.value) || 0 })
                          }
                          className="h-8 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 text-xs tabular-nums text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                        />
                      </div>
                      <div>
                        <label className="mb-1 block text-[11px] text-[var(--text-muted)]">
                          h-index
                        </label>
                        <input
                          type="number"
                          value={form.hIndex ?? 0}
                          onChange={(e) =>
                            setForm({ ...form, hIndex: Number(e.target.value) || 0 })
                          }
                          className="h-8 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 text-xs tabular-nums text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                        />
                      </div>
                      <div>
                        <label className="mb-1 block text-[11px] text-[var(--text-muted)]">
                          论文总数
                        </label>
                        <input
                          type="number"
                          value={form.worksCount ?? 0}
                          onChange={(e) =>
                            setForm({ ...form, worksCount: Number(e.target.value) || 0 })
                          }
                          className="h-8 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 text-xs tabular-nums text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                        />
                      </div>
                    </div>
                    <div className="col-span-2">
                      <label className="mb-1 block text-[11px] text-[var(--text-muted)]">
                        标签（逗号分隔）
                      </label>
                      <input
                        value={tagsText}
                        onChange={(e) => setTagsText(e.target.value)}
                        placeholder="Machine learning, Bioinformatics, CRISPR"
                        className="h-8 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                      />
                    </div>
                  </div>

                  {formError && (
                    <p className="text-xs text-[var(--danger,#ef4444)]">{formError}</p>
                  )}

                  <div className="flex justify-end gap-2 pt-1">
                    {form.id && (
                      <button
                        type="button"
                        onClick={resetScholarForm}
                        className="rounded-lg border border-[var(--border-subtle)] px-3 py-1.5 text-xs text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                      >
                        取消编辑
                      </button>
                    )}
                    <button
                      type="submit"
                      disabled={savingScholar}
                      className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent)] px-4 py-1.5 text-xs font-medium text-white hover:opacity-90 disabled:opacity-50"
                    >
                      {savingScholar ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <Check className="h-3.5 w-3.5" />
                      )}
                      {form.id ? "保存修改" : "添加到追踪名单"}
                    </button>
                  </div>
                </form>
              </div>

              {/* Right: Current Tracked Scholars List */}
              <div className="space-y-2 lg:col-span-5">
                <div className="text-xs font-semibold text-[var(--text-secondary)]">
                  已追踪学者 ({scholars.length})
                </div>
                <div className="max-h-[540px] space-y-2 overflow-y-auto pr-1">
                  {scholars.map((s) => (
                    <div
                      key={s.id}
                      className="flex items-center justify-between gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 py-2.5"
                    >
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5">
                          <span className="truncate text-xs font-semibold text-[var(--text-primary)]">
                            {s.name}
                          </span>
                          {s.pubmedQuery && (
                            <span className="shrink-0 rounded border border-emerald-500/35 bg-emerald-500/12 px-1 py-0.2 text-[9.5px] font-medium text-[var(--emerald,#10b981)]">
                              PubMed
                            </span>
                          )}
                          {s.openalexId && (
                            <span className="shrink-0 rounded border border-blue-500/30 bg-blue-500/10 px-1 py-0.2 text-[9.5px] font-medium text-[var(--accent)]">
                              OA
                            </span>
                          )}
                        </div>
                        <div className="mt-0.5 truncate text-[11px] text-[var(--text-muted)]">
                          {s.affiliation || "未填机构"}
                          {s.hIndex > 0 ? ` · h=${s.hIndex}` : s.worksCount > 0 ? ` · ${s.worksCount} 篇` : ""}
                        </div>
                      </div>
                      <div className="flex shrink-0 items-center gap-1">
                        <button
                          type="button"
                          onClick={() => startEditScholar(s)}
                          title="编辑"
                          className="rounded-md p-1.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                        >
                          <Edit3 className="h-3.5 w-3.5" />
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleDeleteScholar(s.id)}
                          title="移除"
                          className="rounded-md p-1.5 text-[var(--text-muted)] hover:bg-red-500/10 hover:text-[var(--danger,#ef4444)]"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    </div>
                  ))}
                  {scholars.length === 0 && (
                    <div className="rounded-xl border border-dashed border-[var(--border-subtle)] py-10 text-center text-xs text-[var(--text-muted)]">
                      暂未添加追踪学者
                    </div>
                  )}
                </div>
              </div>
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
              <form
                onSubmit={(e) => void handleSaveTopic(e)}
                className="space-y-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-4 lg:col-span-6"
              >
                <div className="text-xs font-semibold text-[var(--text-primary)]">
                  {topicId ? "编辑研究主题" : "新增研究主题（用于自动命中「触及我的课题」）"}
                </div>
                <div>
                  <label className="mb-1 block text-[11px] text-[var(--text-muted)]">
                    主题名称 *
                  </label>
                  <input
                    value={topicName}
                    onChange={(e) => setTopicName(e.target.value)}
                    placeholder="如 基础模型推理 / 单细胞多组学分析"
                    className="h-8 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-[11px] text-[var(--text-muted)]">
                    匹配关键词（逗号分隔，中英文均可）
                  </label>
                  <textarea
                    rows={3}
                    value={topicKeywords}
                    onChange={(e) => setTopicKeywords(e.target.value)}
                    placeholder="machine learning, genomics, single-cell, foundation models"
                    className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-[11px] text-[var(--text-muted)]">
                    课题说明
                  </label>
                  <input
                    value={topicDesc}
                    onChange={(e) => setTopicDesc(e.target.value)}
                    placeholder="用于指导 Codex 巡检与相关性打分"
                    className="h-8 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                  />
                </div>
                <div className="flex items-center gap-2">
                  <span className="text-[11px] text-[var(--text-muted)]">主题色:</span>
                  {TOPIC_COLORS.map((c) => (
                    <button
                      key={c}
                      type="button"
                      onClick={() => setTopicColor(c)}
                      className={`h-5 w-5 rounded-full transition-transform ${
                        topicColor === c
                          ? "scale-110 ring-2 ring-[var(--text-primary)] ring-offset-1 ring-offset-[var(--bg-canvas)]"
                          : "opacity-75"
                      }`}
                      style={{ backgroundColor: c }}
                    />
                  ))}
                </div>
                <div className="flex justify-end gap-2 pt-1">
                  {topicId && (
                    <button
                      type="button"
                      onClick={() => {
                        setTopicId(null);
                        setTopicName("");
                        setTopicKeywords("");
                        setTopicDesc("");
                      }}
                      className="rounded-lg border border-[var(--border-subtle)] px-3 py-1.5 text-xs text-[var(--text-secondary)]"
                    >
                      取消
                    </button>
                  )}
                  <button
                    type="submit"
                    disabled={savingTopic}
                    className="inline-flex items-center gap-1 rounded-lg bg-[var(--accent)] px-4 py-1.5 text-xs font-medium text-white hover:opacity-90"
                  >
                    <Plus className="h-3.5 w-3.5" />
                    {topicId ? "保存主题" : "添加主题"}
                  </button>
                </div>
              </form>

              <div className="space-y-2 lg:col-span-6">
                <div className="text-xs font-semibold text-[var(--text-secondary)]">
                  已配置主题 ({topics.length})
                </div>
                <div className="max-h-[400px] space-y-2 overflow-y-auto pr-1">
                  {topics.map((t) => (
                    <div
                      key={t.id}
                      className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                          <span
                            className="h-2.5 w-2.5 rounded-full"
                            style={{ backgroundColor: t.color || "#f97316" }}
                          />
                          <span className="text-xs font-semibold text-[var(--text-primary)]">
                            {t.name}
                          </span>
                        </div>
                        <div className="flex items-center gap-1">
                          <button
                            type="button"
                            onClick={() => startEditTopic(t)}
                            className="rounded-md p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                          >
                            <Edit3 className="h-3.5 w-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={() => void handleDeleteTopic(t.id)}
                            className="rounded-md p-1 text-[var(--text-muted)] hover:bg-red-500/10 hover:text-[var(--danger,#ef4444)]"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      </div>
                      <div className="mt-2 flex flex-wrap gap-1">
                        {t.keywords.map((kw) => (
                          <span
                            key={kw}
                            className="rounded bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[11px] text-[var(--text-secondary)]"
                          >
                            {kw}
                          </span>
                        ))}
                      </div>
                    </div>
                  ))}
                  {topics.length === 0 && (
                    <div className="rounded-xl border border-dashed border-[var(--border-subtle)] py-10 text-center text-xs text-[var(--text-muted)]">
                      暂未配置研究主题
                    </div>
                  )}
                </div>
              </div>
            </div>
          )}
        </div>
    </SpringModal>
  );
}
