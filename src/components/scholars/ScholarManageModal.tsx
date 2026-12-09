import { useEffect, useRef, useState } from "react";
import {
  BookOpen,
  Building2,
  Camera,
  Check,
  Edit3,
  FileText,
  Image as ImageIcon,
  Link2,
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
  ScholarAiSearchResponse,
  ScholarAvatarCandidate,
  ScholarInput,
  ScholarSearchCandidate,
} from "../../types/orion";
import {
  aiGetStatus,
  isTauriRuntime,
  pickFile,
  scholarAiSearch,
  scholarDelete,
  scholarResolveAvatar,
  scholarSearchAuthors,
  scholarSetAvatar,
  scholarUpsert,
  topicDelete,
  topicUpsert,
} from "../../lib/tauri";
import { AiModelSelector } from "../AiModelSelector";
import { useI18n } from "../I18nContext";
import { ActivePill, AnimatedNumber, MotionCollapse, SpringModal } from "../Motion";
import { ScholarAvatar } from "./ScholarAvatar";
import { formatNumberCompact } from "./useOrionTheme";

interface ScholarManageModalProps {
  open: boolean;
  onClose: () => void;
  scholars: Scholar[];
  topics: ResearchTopic[];
  onChanged: () => Promise<void>;
  initialSearchMode?: "ai" | "standard";
  initialQuery?: string | null;
  onAvatarUpdated?: (scholarId: string) => void;
}

type SearchMode = "ai" | "standard";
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
  avatarUrl: "",
  hIndex: 0,
  worksCount: 0,
  citationsCount: 0,
  tags: [],
  active: true,
};

const TOPIC_COLORS = ["#f97316", "#3b82f6", "#10b981", "#a855f7", "#ec4899", "#eab308"];

const AI_EXAMPLE_QUERIES_ZH = [
  "清华大学 人工智能 朱军",
  "UC Berkeley CRISPR Jennifer Doudna",
  "NYU 深度学习 Yann LeCun",
];

const AI_EXAMPLE_QUERIES_EN = [
  "Tsinghua University AI Jun Zhu",
  "UC Berkeley CRISPR Jennifer Doudna",
  "NYU Deep Learning Yann LeCun",
];

const SOURCE_META: Record<string, { label: string; className: string }> = {
  pubmed: {
    label: "PubMed",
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
    label: "PubMed + OA",
    className: "border-purple-500/35 bg-purple-500/12 text-[var(--purple,#a855f7)]",
  },
};

function candidateKey(cand: ScholarSearchCandidate, idx: number): string {
  return (
    cand.openalexId ||
    cand.pubmedQuery ||
    cand.orcid ||
    `${cand.displayName}-${cand.affiliation}-${idx}`
  );
}

function formatAvatarSourceLabel(
  source: string,
  tr: (zh: string, en: string) => string,
): string {
  switch (source) {
    case "institution_website_ai":
      return tr("学校/单位官网 (AI)", "Institution Site (AI)");
    case "institution_website":
      return tr("学校/单位官网", "Institution Site");
    case "orcid_homepage":
      return tr("学术主页 / ORCID", "Homepage / ORCID");
    case "wikipedia":
      return tr("维基百科", "Wikipedia");
    case "wikidata":
      return "Wikidata";
    case "baidu_baike":
      return tr("百度百科", "Baidu Baike");
    case "bing_verified":
      return tr("Bing 机构核验", "Bing Verified");
    case "bing_ai_verified":
      return tr("Bing AI 核验", "Bing AI Verified");
    case "bing":
      return tr("Bing 候选", "Bing Candidate");
    case "cache":
      return tr("本地缓存", "Local Cache");
    default:
      return source || tr("未知来源", "Unknown");
  }
}

function formatAvatarShortBadge(
  source: string,
  tr: (zh: string, en: string) => string,
): string {
  switch (source) {
    case "institution_website_ai":
      return tr("AI官网", "AI Site");
    case "institution_website":
      return tr("官网", "Site");
    case "orcid_homepage":
      return tr("主页", "Home");
    case "wikipedia":
      return "Wiki";
    case "wikidata":
      return "WD";
    case "baidu_baike":
      return tr("百科", "Baike");
    case "bing_ai_verified":
      return "AI";
    case "bing_verified":
    case "bing":
      return "Bing";
    default:
      return "";
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number, timeoutMessage: string): Promise<T> {
  let timerId: number | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timerId = window.setTimeout(() => reject(new Error(timeoutMessage)), ms);
  });
  return Promise.race([promise, timeoutPromise]).finally(() => {
    if (timerId !== undefined) window.clearTimeout(timerId);
  });
}

export function ScholarManageModal({
  open,
  onClose,
  scholars,
  topics,
  onChanged,
  initialSearchMode = "ai",
  initialQuery = null,
  onAvatarUpdated,
}: ScholarManageModalProps) {
  const { isEn, tr } = useI18n();
  const aiExampleQueries = isEn ? AI_EXAMPLE_QUERIES_EN : AI_EXAMPLE_QUERIES_ZH;
  const [tab, setTab] = useState<"scholars" | "topics">("scholars");
  const [searchMode, setSearchMode] = useState<SearchMode>(initialSearchMode);

  // AI Natural-Language Search state
  const [aiQuery, setAiQuery] = useState("");
  const [aiModel, setAiModel] = useState("");
  const [aiLoading, setAiLoading] = useState(false);
  const [aiResponse, setAiResponse] = useState<ScholarAiSearchResponse | null>(null);
  const [aiError, setAiError] = useState<string | null>(null);

  // Standard Multi-Source Search state
  const [searchQuery, setSearchQuery] = useState("");
  const [affiliationFilter, setAffiliationFilter] = useState("");
  const [sourceFilter, setSourceFilter] = useState<SearchSourceFilter>("all");
  const [searchLoading, setSearchLoading] = useState(false);
  const [searchResults, setSearchResults] = useState<ScholarSearchCandidate[]>([]);
  const [searchError, setSearchError] = useState<string | null>(null);

  // Per-candidate lazy avatar resolution & quick-add state
  const [candidateAvatars, setCandidateAvatars] = useState<Record<string, string>>({});
  const [resolvingCandKeys, setResolvingCandKeys] = useState<Set<string>>(new Set());
  const [quickAddingKey, setQuickAddingKey] = useState<string | null>(null);
  const [quickAddedKeys, setQuickAddedKeys] = useState<Set<string>>(new Set());
  const searchRunRef = useRef(0);

  // Scholar form state
  const [form, setForm] = useState<ScholarInput>(EMPTY_SCHOLAR);
  const [formChineseName, setFormChineseName] = useState("");
  const [tagsText, setTagsText] = useState("");
  const [savingScholar, setSavingScholar] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  // Form avatar controls
  const [resolvingFormAvatar, setResolvingFormAvatar] = useState(false);
  const [avatarCandidates, setAvatarCandidates] = useState<ScholarAvatarCandidate[]>([]);
  const [avatarNote, setAvatarNote] = useState<string | null>(null);
  const [avatarUrlOpen, setAvatarUrlOpen] = useState(false);
  const [avatarUrlDraft, setAvatarUrlDraft] = useState("");
  const [formAvatarBust, setFormAvatarBust] = useState(0);

  // Topic form state
  const [topicId, setTopicId] = useState<string | null>(null);
  const [topicName, setTopicName] = useState("");
  const [topicKeywords, setTopicKeywords] = useState("");
  const [topicDesc, setTopicDesc] = useState("");
  const [topicColor, setTopicColor] = useState(TOPIC_COLORS[0]);
  const [savingTopic, setSavingTopic] = useState(false);

  useEffect(() => {
    if (!open) return;
    setTab("scholars");
    setSearchMode(initialSearchMode);

    const prefill = initialQuery?.trim() || "";
    if (prefill) {
      setSearchQuery(prefill);
      setAiQuery(prefill);
      setAffiliationFilter("");
      setSourceFilter("all");
      setSearchResults([]);
      setSearchError(null);
      setAiResponse(null);
      setAiError(null);
      setForm({ ...EMPTY_SCHOLAR, name: prefill });
      setFormChineseName("");
      setTagsText("");
      setAvatarCandidates([]);
      setAvatarNote(null);
      setFormError(null);
      if (initialSearchMode === "standard" && isTauriRuntime()) {
        void handleSearchAuthors(prefill);
      }
    }

    if (!isTauriRuntime()) return;
    let active = true;
    const syncModel = () => {
      void aiGetStatus()
        .then((st) => {
          if (!active) return;
          setAiModel(st.activeModel || "");
        })
        .catch(() => {});
    };
    syncModel();
    window.addEventListener("orion:ai-updated", syncModel);
    window.addEventListener("orion:settings-updated", syncModel);
    return () => {
      active = false;
      window.removeEventListener("orion:ai-updated", syncModel);
      window.removeEventListener("orion:settings-updated", syncModel);
    };
  }, [open, initialSearchMode, initialQuery]);

  async function resolveCandidateAvatarsInBg(
    list: ScholarSearchCandidate[],
    runId: number,
  ) {
    if (!isTauriRuntime()) return;
    const targets = list
      .slice(0, 4)
      .map((cand, idx) => ({ cand, key: candidateKey(cand, idx) }))
      .filter(({ cand }) => !cand.avatarUrl?.trim());

    if (targets.length === 0) return;

    const queue = [...targets];
    const workerCount = Math.min(2, queue.length);
    const workers = Array.from({ length: workerCount }, async () => {
      while (queue.length > 0) {
        if (searchRunRef.current !== runId) return;
        const item = queue.shift();
        if (!item) return;
        setResolvingCandKeys((prev) => new Set(prev).add(item.key));
        try {
          const res = await withTimeout(
            scholarResolveAvatar({
              name: item.cand.displayName,
              chineseName: item.cand.chineseName || undefined,
              affiliation: item.cand.affiliation || undefined,
              researchFocus:
                item.cand.topics.slice(0, 3).join(", ") ||
                item.cand.recentJournals.slice(0, 2).join(", ") ||
                undefined,
              orcid: item.cand.orcid || undefined,
              openalexId: item.cand.openalexId || undefined,
              useAiVerify: false,
              forceRefresh: false,
            }),
            18_000,
            tr("头像匹配超时", "Avatar lookup timed out"),
          );
          if (searchRunRef.current !== runId) return;
          if (res.resolved && res.avatarPath) {
            setCandidateAvatars((prev) => ({ ...prev, [item.key]: res.avatarPath! }));
          }
        } catch {
          // Non-fatal fallback to initials
        } finally {
          setResolvingCandKeys((prev) => {
            const next = new Set(prev);
            next.delete(item.key);
            return next;
          });
        }
      }
    });
    await Promise.all(workers);
  }

  async function handleAiSearch(queryOverride?: string) {
    const q = (queryOverride ?? aiQuery).trim();
    if (!q) return;
    if (queryOverride !== undefined) setAiQuery(q);
    if (!isTauriRuntime()) {
      setAiError(tr("需在桌面端运行", "Requires desktop app"));
      return;
    }

    const runId = ++searchRunRef.current;
    setAiLoading(true);
    setAiError(null);
    setAiResponse(null);
    try {
      const res = await scholarAiSearch({
        query: q,
        model: aiModel.trim() || undefined,
        limit: 12,
      });
      if (searchRunRef.current !== runId) return;
      setAiResponse(res);
      if (res.candidates.length === 0) {
        setAiError(
          tr(
            "未匹配到学者，可补充机构或英文姓名重试。",
            "No matching scholars found. Try adding an affiliation or full name.",
          ),
        );
      } else {
        void resolveCandidateAvatarsInBg(res.candidates, runId);
      }
    } catch (err) {
      if (searchRunRef.current !== runId) return;
      setAiError(err instanceof Error ? err.message : String(err));
    } finally {
      if (searchRunRef.current === runId) {
        setAiLoading(false);
      }
    }
  }

  async function handleSearchAuthors(queryOverride?: string) {
    const q = (queryOverride ?? searchQuery).trim();
    if (!q) return;
    if (queryOverride !== undefined) setSearchQuery(q);
    const runId = ++searchRunRef.current;
    setSearchLoading(true);
    setSearchError(null);
    try {
      const sources =
        queryOverride !== undefined
          ? ["pubmed", "europepmc", "openalex"]
          : sourceFilter === "pubmed"
            ? ["pubmed", "europepmc"]
            : sourceFilter === "openalex"
              ? ["openalex"]
              : ["pubmed", "europepmc", "openalex"];

      const list = await scholarSearchAuthors({
        query: q,
        sources,
        affiliation: queryOverride !== undefined ? undefined : affiliationFilter.trim() || undefined,
      });
      if (searchRunRef.current !== runId) return;
      setSearchResults(list);
      if (list.length === 0) {
        setSearchError(
          tr(
            "未匹配到学者，可切换来源或尝试「AI 自然语言」检索。",
            "No scholars found. Try switching sources or using AI Natural Language search.",
          ),
        );
      } else {
        void resolveCandidateAvatarsInBg(list, runId);
      }
    } catch (err) {
      if (searchRunRef.current !== runId) return;
      setSearchError(err instanceof Error ? err.message : String(err));
    } finally {
      if (searchRunRef.current === runId) {
        setSearchLoading(false);
      }
    }
  }

  function isAlreadyTracked(cand: ScholarSearchCandidate): boolean {
    const oa = cand.openalexId.trim().toLowerCase();
    const orcid = cand.orcid.trim().toLowerCase();
    const name = cand.displayName.trim().toLowerCase();
    return scholars.some((s) => {
      if (oa && s.openalexId.trim().toLowerCase() === oa) return true;
      if (orcid && s.orcid.trim().toLowerCase() === orcid) return true;
      if (name && s.name.trim().toLowerCase() === name) return true;
      return false;
    });
  }

  function applyCandidate(cand: ScholarSearchCandidate, key: string) {
    const focusParts =
      cand.topics.length > 0
        ? cand.topics.slice(0, 3)
        : cand.recentJournals.slice(0, 2);
    const resolvedAvatar = candidateAvatars[key] || cand.avatarUrl || "";

    setForm((prev) => ({
      ...prev,
      name: cand.displayName,
      affiliation: cand.affiliation || prev.affiliation || "",
      openalexId: cand.openalexId || prev.openalexId || "",
      pubmedQuery: cand.pubmedQuery || prev.pubmedQuery || "",
      orcid: cand.orcid || prev.orcid || "",
      avatarUrl: resolvedAvatar || prev.avatarUrl || "",
      hIndex: cand.hIndex || prev.hIndex || 0,
      worksCount: cand.worksCount || prev.worksCount || 0,
      citationsCount: cand.citationsCount || prev.citationsCount || 0,
      researchFocus: focusParts.join(" / ") || prev.researchFocus || "",
      active: true,
    }));
    setFormChineseName(cand.chineseName || "");
    setAvatarCandidates([]);
    setAvatarNote(null);

    const autoTags =
      cand.topics.length > 0
        ? cand.topics.slice(0, 4)
        : cand.source === "pubmed" || cand.source === "europepmc"
          ? ["PubMed", ...cand.recentJournals.slice(0, 2)]
          : [];
    if (autoTags.length > 0) {
      setTagsText(autoTags.join(", "));
    }
  }

  async function handleQuickTrackCandidate(cand: ScholarSearchCandidate, key: string) {
    setQuickAddingKey(key);
    setFormError(null);
    try {
      const focusParts =
        cand.topics.length > 0
          ? cand.topics.slice(0, 3)
          : cand.recentJournals.slice(0, 2);
      const autoTags =
        cand.topics.length > 0
          ? cand.topics.slice(0, 4)
          : cand.source === "pubmed" || cand.source === "europepmc"
            ? ["PubMed", ...cand.recentJournals.slice(0, 2)]
            : [];
      const resolvedAvatar = candidateAvatars[key] || cand.avatarUrl || "";

      const saved = await scholarUpsert({
        id: null,
        name: cand.displayName,
        affiliation: cand.affiliation || "",
        researchFocus: focusParts.join(" / "),
        homepageUrl: "",
        orcid: cand.orcid || "",
        openalexId: cand.openalexId || "",
        pubmedQuery: cand.pubmedQuery || "",
        googleScholarId: "",
        avatarUrl: resolvedAvatar,
        hIndex: cand.hIndex || 0,
        worksCount: cand.worksCount || 0,
        citationsCount: cand.citationsCount || 0,
        tags: autoTags,
        active: true,
      });

      if (resolvedAvatar && /^https?:/i.test(resolvedAvatar)) {
        try {
          await scholarSetAvatar({ scholarId: saved.id, avatarSource: resolvedAvatar });
        } catch {
          // Non-fatal
        }
      }

      setQuickAddedKeys((prev) => new Set(prev).add(key));
      await onChanged();
    } catch (err) {
      setFormError(err instanceof Error ? err.message : String(err));
    } finally {
      setQuickAddingKey(null);
    }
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
      avatarUrl: s.avatarUrl ?? "",
      hIndex: s.hIndex,
      worksCount: s.worksCount,
      citationsCount: s.citationsCount,
      tags: s.tags,
      active: s.active,
    });
    setFormChineseName("");
    setTagsText(s.tags.join(", "));
    setAvatarCandidates([]);
    setAvatarNote(null);
    setAvatarUrlOpen(false);
    setAvatarUrlDraft("");
    setFormError(null);
  }

  function resetScholarForm() {
    setForm(EMPTY_SCHOLAR);
    setFormChineseName("");
    setTagsText("");
    setAvatarCandidates([]);
    setAvatarNote(null);
    setAvatarUrlOpen(false);
    setAvatarUrlDraft("");
    setFormError(null);
  }

  async function handleResolveFormAvatar() {
    const name = form.name.trim();
    if (!name) {
      setAvatarNote(tr("请先填写学者姓名", "Enter scholar name first"));
      return;
    }
    if (!isTauriRuntime()) return;
    setResolvingFormAvatar(true);
    setAvatarNote(
      tr(
        "正在检索学术主页、百科与 AI 学校/单位官网...",
        "Searching homepages, encyclopedias & AI institution websites...",
      ),
    );
    try {
      const res = await withTimeout(
        scholarResolveAvatar({
          scholarId: form.id || undefined,
          name,
          chineseName: formChineseName.trim() || undefined,
          affiliation: form.affiliation?.trim() || undefined,
          researchFocus: form.researchFocus?.trim() || undefined,
          orcid: form.orcid?.trim() || undefined,
          openalexId: form.openalexId?.trim() || undefined,
          homepageUrl: form.homepageUrl?.trim() || undefined,
          useAiVerify: true,
          forceRefresh: true,
        }),
        40_000,
        tr("头像匹配超时，已恢复字母头像", "Avatar lookup timed out; reverted to initials"),
      );
      setAvatarCandidates(res.candidates.slice(0, 4));
      if (res.resolved && res.avatarPath) {
        const sourceLabel = formatAvatarSourceLabel(res.source, tr);
        setForm((prev) => ({ ...prev, avatarUrl: res.avatarPath! }));
        setFormAvatarBust((v) => v + 1);
        setAvatarNote(
          res.candidates.length > 1
            ? tr("已匹配 · {source} · 共 {count} 个候选", "Matched · {source} · {count} candidates", {
                source: sourceLabel,
                count: Math.min(4, res.candidates.length),
              })
            : tr("已匹配 · {source}", "Matched · {source}", { source: sourceLabel }),
        );
        if (form.id) {
          onAvatarUpdated?.(form.id);
          await onChanged();
        }
      } else {
        if (form.id && form.avatarUrl?.trim()) {
          setForm((prev) => ({ ...prev, avatarUrl: "" }));
          setFormAvatarBust((v) => v + 1);
          onAvatarUpdated?.(form.id);
          await onChanged();
        }
        setAvatarNote(
          res.message || tr("未找到可信匹配照片，已使用字母头像", "No reliable portrait found; using initials"),
        );
      }
    } catch (err) {
      setAvatarNote(err instanceof Error ? err.message : String(err));
    } finally {
      setResolvingFormAvatar(false);
    }
  }

  async function applyAvatarSourceToForm(source: string) {
    const trimmed = source.trim();
    if (!trimmed) return;
    if (form.id && isTauriRuntime()) {
      setResolvingFormAvatar(true);
      setAvatarNote(null);
      try {
        const updated = await scholarSetAvatar({
          scholarId: form.id,
          avatarSource: trimmed,
        });
        setForm((prev) => ({ ...prev, avatarUrl: updated.avatarUrl }));
        setFormAvatarBust((v) => v + 1);
        setAvatarNote(tr("头像已更新", "Avatar updated"));
        onAvatarUpdated?.(form.id);
        await onChanged();
      } catch (err) {
        setAvatarNote(err instanceof Error ? err.message : String(err));
      } finally {
        setResolvingFormAvatar(false);
      }
    } else {
      setForm((prev) => ({ ...prev, avatarUrl: trimmed }));
      setFormAvatarBust((v) => v + 1);
      setAvatarNote(tr("已选定，保存学者后生效", "Selected; will apply when saved"));
    }
  }

  async function handlePickLocalAvatar() {
    const picked = await pickFile({
      filters: [{ name: "Images", extensions: ["png", "jpg", "jpeg", "webp", "gif"] }],
    });
    if (!picked) return;
    await applyAvatarSourceToForm(picked);
  }

  async function handleClearFormAvatar() {
    if (form.id && isTauriRuntime()) {
      setResolvingFormAvatar(true);
      try {
        await scholarSetAvatar({ scholarId: form.id, avatarSource: "" });
        setForm((prev) => ({ ...prev, avatarUrl: "" }));
        setFormAvatarBust((v) => v + 1);
        setAvatarNote(tr("已清除头像，恢复字母头像", "Avatar cleared; reverted to initials"));
        onAvatarUpdated?.(form.id);
        await onChanged();
      } catch (err) {
        setAvatarNote(err instanceof Error ? err.message : String(err));
      } finally {
        setResolvingFormAvatar(false);
      }
    } else {
      setForm((prev) => ({ ...prev, avatarUrl: "" }));
      setAvatarNote(tr("已清除头像，恢复字母头像", "Avatar cleared; reverted to initials"));
    }
  }

  async function handleSaveScholar(e: React.FormEvent) {
    e.preventDefault();
    if (!form.name.trim()) {
      setFormError(tr("请输入学者姓名", "Enter scholar name"));
      return;
    }
    setSavingScholar(true);
    setFormError(null);
    try {
      const parsedTags = tagsText
        .split(/[,，/]/)
        .map((s) => s.trim())
        .filter(Boolean);
      const pendingAvatar = form.avatarUrl?.trim() || "";
      const saved = await scholarUpsert({
        ...form,
        name: form.name.trim(),
        pubmedQuery: form.pubmedQuery?.trim() || "",
        avatarUrl: pendingAvatar,
        tags: parsedTags,
      });

      if (
        !form.id &&
        pendingAvatar &&
        isTauriRuntime() &&
        !pendingAvatar.toLowerCase().includes("cache\\avatars") &&
        !pendingAvatar.toLowerCase().includes("cache/avatars")
      ) {
        try {
          await scholarSetAvatar({
            scholarId: saved.id,
            avatarSource: pendingAvatar,
          });
        } catch {
          // Keep saved avatarUrl if caching fails
        }
      }

      onAvatarUpdated?.(saved.id);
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
      window.dispatchEvent(new Event("orion:research-lines-updated"));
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
    window.dispatchEvent(new Event("orion:research-lines-updated"));
  }

  const activeCandidates =
    searchMode === "ai" ? (aiResponse?.candidates ?? []) : searchResults;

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
            {tr("学者与主题管理", "Manage Scholars & Topics")}
          </h2>
          <div className="flex rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-0.5 text-xs">
            <button
              type="button"
              data-ripple=""
              onClick={() => setTab("scholars")}
              className={`relative rounded-md px-3 py-1 font-medium transition-colors ${
                tab === "scholars"
                  ? "text-white"
                  : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              }`}
            >
              {tab === "scholars" && (
                <ActivePill
                  layoutId="scholar-manage-tab-pill"
                  className="pointer-events-none absolute inset-0 rounded-md bg-[var(--accent)]"
                />
              )}
              <span className="relative z-10">
                {tr("学者名单", "Scholars")} (<AnimatedNumber value={scholars.length} />)
              </span>
            </button>
            <button
              type="button"
              data-ripple=""
              onClick={() => setTab("topics")}
              className={`relative rounded-md px-3 py-1 font-medium transition-colors ${
                tab === "topics"
                  ? "text-white"
                  : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              }`}
            >
              {tab === "topics" && (
                <ActivePill
                  layoutId="scholar-manage-tab-pill"
                  className="pointer-events-none absolute inset-0 rounded-md bg-[var(--accent)]"
                />
              )}
              <span className="relative z-10">
                {tr("研究主题", "Topics")} (<AnimatedNumber value={topics.length} />)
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
            {/* Left: AI / Standard Scholar Search + Editor Form */}
            <div className="space-y-4 lg:col-span-7">
              <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3.5">
                {/* Search Mode Switcher Row */}
                <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-0.5 text-xs">
                    {(
                      [
                        { id: "ai" as SearchMode, label: tr("AI 自然语言", "AI Natural Language"), icon: Sparkles },
                        { id: "standard" as SearchMode, label: tr("标准检索", "Standard Search"), icon: Search },
                      ] as const
                    ).map((mode) => {
                      const active = searchMode === mode.id;
                      const Icon = mode.icon;
                      return (
                        <button
                          key={mode.id}
                          type="button"
                          data-ripple=""
                          onClick={() => setSearchMode(mode.id)}
                          className={`relative inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-[11.5px] font-medium transition-colors ${
                            active
                              ? "text-white"
                              : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                          }`}
                        >
                          {active && (
                            <ActivePill
                              layoutId="scholar-search-mode-pill"
                              className="pointer-events-none absolute inset-0 rounded-md bg-[var(--accent)]"
                            />
                          )}
                          <Icon className="relative z-10 h-3 w-3" />
                          <span className="relative z-10">{mode.label}</span>
                        </button>
                      );
                    })}
                  </div>

                  {searchMode === "ai" ? (
                    <AiModelSelector
                      variant="inline"
                      align="right"
                      value={aiModel}
                      onChange={setAiModel}
                      disabled={aiLoading}
                      placeholder={tr("默认模型", "Default model")}
                    />
                  ) : (
                    <div className="flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-0.5 text-[11px]">
                      {(
                        [
                          { id: "all" as SearchSourceFilter, label: tr("全部", "All") },
                          { id: "pubmed" as SearchSourceFilter, label: "PubMed" },
                          { id: "openalex" as SearchSourceFilter, label: "OpenAlex" },
                        ] as const
                      ).map((src) => {
                        const active = sourceFilter === src.id;
                        return (
                          <button
                            key={src.id}
                            type="button"
                            data-ripple=""
                            onClick={() => setSourceFilter(src.id)}
                            className={`relative rounded-md px-2 py-0.5 font-medium transition-colors ${
                              active
                                ? "text-white"
                                : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                            }`}
                          >
                            {active && (
                              <ActivePill
                                layoutId="scholar-source-pill"
                                className="pointer-events-none absolute inset-0 rounded-md bg-[var(--accent)]"
                              />
                            )}
                            <span className="relative z-10">{src.label}</span>
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>

                {/* Mode-specific Search Inputs */}
                {searchMode === "ai" ? (
                  <div className="space-y-2">
                    <div className="flex gap-2">
                      <div className="relative flex-1">
                        <Sparkles className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-[var(--accent)]" />
                        <input
                          type="text"
                          value={aiQuery}
                          onChange={(e) => setAiQuery(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") {
                              e.preventDefault();
                              void handleAiSearch();
                            }
                          }}
                          placeholder={tr(
                            "如：清华大学 人工智能 朱军 / Stanford CRISPR Jennifer",
                            "e.g., UC Berkeley CRISPR Jennifer Doudna / NYU Deep Learning Yann LeCun",
                          )}
                          className="h-8 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] pr-2.5 pl-8 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                        />
                      </div>
                      <button
                        type="button"
                        data-ripple=""
                        disabled={aiLoading || !aiQuery.trim()}
                        onClick={() => void handleAiSearch()}
                        className="inline-flex h-8 shrink-0 items-center justify-center gap-1.5 rounded-lg bg-[var(--accent)] px-3.5 text-xs font-medium text-white hover:opacity-90 disabled:opacity-50"
                      >
                        {aiLoading ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <Search className="h-3.5 w-3.5" />
                        )}
                        {aiLoading ? tr("检索中", "Searching") : tr("检索", "Search")}
                      </button>
                    </div>

                    {/* Quick Example Chips */}
                    <div className="flex flex-wrap items-center gap-1.5">
                      {aiExampleQueries.map((example) => (
                        <button
                          key={example}
                          type="button"
                          disabled={aiLoading}
                          onClick={() => void handleAiSearch(example)}
                          className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-0.5 text-[11px] text-[var(--text-secondary)] transition-colors hover:border-[var(--accent)] hover:text-[var(--text-primary)] disabled:opacity-50"
                        >
                          {example}
                        </button>
                      ))}
                    </div>

                    {/* Compact Parsed Plan Strip */}
                    {aiResponse && (
                      <div className="flex flex-wrap items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-[11px] text-[var(--text-secondary)]">
                        {(aiResponse.plan.personNameZh || aiResponse.plan.openalexName) && (
                          <span className="rounded bg-[var(--bg-elevated)] px-1.5 py-0.5 font-medium text-[var(--text-primary)]">
                            {[aiResponse.plan.personNameZh, aiResponse.plan.openalexName]
                              .filter(Boolean)
                              .join(" / ")}
                          </span>
                        )}
                        {(aiResponse.plan.institutionZh || aiResponse.plan.openalexInstitution) && (
                          <span className="max-w-[200px] truncate rounded bg-[var(--bg-elevated)] px-1.5 py-0.5">
                            {aiResponse.plan.institutionZh || aiResponse.plan.openalexInstitution}
                          </span>
                        )}
                        {(aiResponse.plan.departmentOrFieldZh ||
                          aiResponse.plan.departmentOrFieldEn[0]) && (
                          <span className="rounded bg-[var(--accent-soft)] px-1.5 py-0.5 text-[var(--accent)]">
                            {aiResponse.plan.departmentOrFieldZh ||
                              aiResponse.plan.departmentOrFieldEn[0]}
                          </span>
                        )}
                        <span className="ml-auto font-mono text-[10px] text-[var(--text-muted)]">
                          {aiResponse.model} · {(aiResponse.durationMs / 1000).toFixed(1)}s
                        </span>
                      </div>
                    )}

                    {aiResponse && aiResponse.warnings.length > 0 && (
                      <p className="text-[11px] text-[var(--amber,#f59e0b)]">
                        {aiResponse.warnings.join(isEn ? "; " : "；")}
                      </p>
                    )}

                    {aiError && (
                      <p className="text-xs text-[var(--amber,#f59e0b)]">{aiError}</p>
                    )}
                  </div>
                ) : (
                  <div>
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
                          placeholder={tr(
                            "姓名 / ORCID，如 Jennifer Doudna / Yann LeCun",
                            "Name / ORCID, e.g. Jennifer Doudna / Yann LeCun",
                          )}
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
                          placeholder={tr("机构/院校（可选）", "Institution / University (optional)")}
                          className="h-8 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] pr-2.5 pl-8 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                        />
                      </div>
                      <button
                        type="button"
                        data-ripple=""
                        disabled={searchLoading || !searchQuery.trim()}
                        onClick={() => void handleSearchAuthors()}
                        className="inline-flex h-8 items-center justify-center gap-1.5 rounded-lg bg-[var(--accent)] px-3 text-xs font-medium text-white hover:opacity-90 disabled:opacity-50 sm:col-span-2"
                      >
                        {searchLoading ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <Search className="h-3.5 w-3.5" />
                        )}
                        {tr("搜索", "Search")}
                      </button>
                    </div>
                    {searchError && (
                      <p className="mt-2 text-xs text-[var(--amber,#f59e0b)]">{searchError}</p>
                    )}
                  </div>
                )}

                {/* Shared Candidate Results List */}
                {activeCandidates.length > 0 && (
                  <div className="mt-2.5 max-h-72 space-y-2 overflow-y-auto pr-1">
                    {activeCandidates.map((cand, idx) => {
                      const meta = SOURCE_META[cand.source] ?? {
                        label: cand.source,
                        className:
                          "border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-secondary)]",
                      };
                      const isPubmedOnly =
                        cand.source === "pubmed" || cand.source === "europepmc";
                      const key = candidateKey(cand, idx);
                      const resolvedAvatar = candidateAvatars[key] || cand.avatarUrl || "";
                      const isAvatarLoading = resolvingCandKeys.has(key);
                      const tracked = isAlreadyTracked(cand) || quickAddedKeys.has(key);
                      const addingThis = quickAddingKey === key;

                      return (
                        <div
                          key={key}
                          className="flex flex-col gap-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 transition-colors hover:border-[var(--accent)]/70"
                        >
                          <div className="flex items-start gap-2.5">
                            <ScholarAvatar
                              name={cand.displayName}
                              avatarUrl={resolvedAvatar}
                              loading={isAvatarLoading}
                              size="md"
                            />
                            <div className="min-w-0 flex-1">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span className="truncate text-xs font-semibold text-[var(--text-primary)]">
                                  {cand.chineseName
                                    ? `${cand.chineseName} · ${cand.displayName}`
                                    : cand.displayName}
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
                                {cand.matchReason && (
                                  <span className="truncate rounded bg-[var(--accent-soft)] px-1.5 py-0.5 text-[10px] text-[var(--accent)]">
                                    {cand.matchReason}
                                  </span>
                                )}
                              </div>
                              <div className="mt-0.5 truncate text-[11px] text-[var(--text-secondary)]">
                                {cand.affiliation || tr("未知机构", "Unknown affiliation")}
                              </div>
                              <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 font-mono text-[10px] text-[var(--text-muted)]">
                                {cand.orcid && <span>ORCID: {cand.orcid}</span>}
                                {cand.openalexId && <span>OA: {cand.openalexId}</span>}
                                {cand.pubmedQuery && (
                                  <span className="max-w-[230px] truncate" title={cand.pubmedQuery}>
                                    PubMed: {cand.pubmedQuery}
                                  </span>
                                )}
                              </div>
                            </div>

                            <div className="shrink-0 text-right text-[11px] tabular-nums text-[var(--text-secondary)]">
                              {cand.citationsCount > 0 ? (
                                <div>
                                  {tr("被引 {n}", "{n} cites", {
                                    n: formatNumberCompact(cand.citationsCount),
                                  })}
                                </div>
                              ) : null}
                              <div className="text-[var(--text-muted)]">
                                {!isPubmedOnly && cand.hIndex > 0 ? `h=${cand.hIndex} · ` : ""}
                                {cand.worksCount > 0
                                  ? tr("{n} 篇", "{n} works", { n: cand.worksCount })
                                  : tr("学者", "Scholar")}
                              </div>
                            </div>
                          </div>

                          {cand.recentJournals && cand.recentJournals.length > 0 && (
                            <div className="flex flex-wrap items-center gap-1 pl-12">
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

                          <div className="flex items-center justify-end gap-2 pt-0.5">
                            <button
                              type="button"
                              onClick={() => applyCandidate(cand, key)}
                              className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-secondary)] transition-colors hover:border-[var(--accent)] hover:text-[var(--text-primary)]"
                            >
                              {tr("填入表单", "Fill Form")}
                            </button>
                            <button
                              type="button"
                              disabled={tracked || addingThis}
                              onClick={() => void handleQuickTrackCandidate(cand, key)}
                              className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-[11px] font-medium transition-colors ${
                                tracked
                                  ? "border border-emerald-500/35 bg-emerald-500/10 text-[var(--emerald,#10b981)]"
                                  : "bg-[var(--accent)] text-white hover:opacity-90 disabled:opacity-50"
                              }`}
                            >
                              {addingThis ? (
                                <Loader2 className="h-3 w-3 animate-spin" />
                              ) : tracked ? (
                                <Check className="h-3 w-3" />
                              ) : (
                                <Plus className="h-3 w-3" />
                              )}
                              {tracked ? tr("已追踪", "Tracked") : tr("直接追踪", "Track")}
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* Scholar Upsert Form + Avatar Picker */}
              <form
                onSubmit={(e) => void handleSaveScholar(e)}
                className="space-y-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-4"
              >
                <div className="flex items-center justify-between">
                  <span className="flex items-center gap-1.5 text-xs font-semibold text-[var(--text-primary)]">
                    <UserPlus className="h-3.5 w-3.5 text-[var(--accent)]" />
                    {form.id ? tr("编辑学者", "Edit Scholar") : tr("新增追踪学者", "Add Tracked Scholar")}
                  </span>
                  {form.id && (
                    <button
                      type="button"
                      onClick={resetScholarForm}
                      className="text-xs text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                    >
                      {tr("切换为新增", "Switch to New")}
                    </button>
                  )}
                </div>

                {/* Avatar Preview & Controls Row */}
                <div className="flex flex-wrap items-center gap-3 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5">
                  <ScholarAvatar
                    name={form.name || tr("学者", "Scholar")}
                    avatarUrl={form.avatarUrl}
                    cacheBust={formAvatarBust}
                    loading={resolvingFormAvatar}
                    size="lg"
                  />
                  <div className="min-w-0 flex-1 space-y-1.5">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <button
                        type="button"
                        disabled={resolvingFormAvatar || !form.name.trim()}
                        onClick={() => void handleResolveFormAvatar()}
                        title={tr(
                          "检索 ORCID/学术主页、百科、Bing 及 AI 搜索学校/医院/研究所官网专家页",
                          "Search ORCID/homepages, encyclopedias, Bing & AI-assisted institution websites",
                        )}
                        className="inline-flex h-7 items-center gap-1 rounded-md border border-[var(--accent)]/40 bg-[var(--accent-soft)] px-2.5 text-[11px] font-medium text-[var(--accent)] transition-colors hover:bg-[var(--accent)] hover:text-white disabled:opacity-45"
                      >
                        {resolvingFormAvatar ? (
                          <Loader2 className="h-3 w-3 animate-spin" />
                        ) : (
                          <Camera className="h-3 w-3" />
                        )}
                        {tr("匹配真人头像", "Match Portrait")}
                      </button>
                      <button
                        type="button"
                        disabled={resolvingFormAvatar}
                        onClick={() => void handlePickLocalAvatar()}
                        className="inline-flex h-7 items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2 text-[11px] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
                      >
                        <ImageIcon className="h-3 w-3" />
                        {tr("本地图片", "Local Image")}
                      </button>
                      <button
                        type="button"
                        onClick={() => setAvatarUrlOpen((v) => !v)}
                        className="inline-flex h-7 items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2 text-[11px] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
                      >
                        <Link2 className="h-3 w-3" />
                        {tr("图片链接", "Image URL")}
                      </button>
                      {form.avatarUrl && (
                        <button
                          type="button"
                          disabled={resolvingFormAvatar}
                          onClick={() => void handleClearFormAvatar()}
                          className="inline-flex h-7 items-center gap-1 rounded-md border border-[var(--border-subtle)] px-2 text-[11px] text-[var(--text-muted)] transition-colors hover:border-red-500/40 hover:bg-red-500/10 hover:text-[var(--danger,#ef4444)] disabled:opacity-45"
                        >
                          <X className="h-3 w-3" />
                          {tr("清除头像", "Clear Avatar")}
                        </button>
                      )}
                    </div>
                    {avatarNote && (
                      <p className="text-[11px] text-[var(--text-muted)]">{avatarNote}</p>
                    )}
                  </div>
                </div>

                {/* Custom URL Input */}
                <MotionCollapse open={avatarUrlOpen}>
                  <div className="flex gap-2">
                    <input
                      type="text"
                      value={avatarUrlDraft}
                      onChange={(e) => setAvatarUrlDraft(e.target.value)}
                      placeholder={tr("https://... 图片链接", "https://... image URL")}
                      className="h-8 flex-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                    />
                    <button
                      type="button"
                      disabled={!avatarUrlDraft.trim() || resolvingFormAvatar}
                      onClick={() => {
                        void applyAvatarSourceToForm(avatarUrlDraft);
                        setAvatarUrlDraft("");
                        setAvatarUrlOpen(false);
                      }}
                      className="h-8 rounded-lg bg-[var(--accent)] px-3 text-xs font-medium text-white disabled:opacity-45"
                    >
                      {tr("应用", "Apply")}
                    </button>
                  </div>
                </MotionCollapse>

                {/* Portrait Candidates Picker */}
                {avatarCandidates.length > 0 && (
                  <div className="flex flex-wrap items-center gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-2">
                    <span className="shrink-0 text-[11px] text-[var(--text-muted)]">
                      {tr("候选照片", "Candidates")}
                    </span>
                    <div className="flex flex-wrap items-center gap-2">
                      {avatarCandidates.map((cand, idx) => {
                        const sourceLabel = formatAvatarSourceLabel(cand.source, tr);
                        const shortBadge = formatAvatarShortBadge(cand.source, tr);
                        const isWebsiteSource =
                          cand.source === "institution_website_ai" ||
                          cand.source === "institution_website";
                        const tooltipText = [cand.title, sourceLabel, cand.pageUrl]
                          .filter(Boolean)
                          .join(" · ");
                        return (
                          <button
                            key={`${cand.imageUrl}-${idx}`}
                            type="button"
                            title={tooltipText}
                            disabled={resolvingFormAvatar}
                            onClick={() => void applyAvatarSourceToForm(cand.imageUrl)}
                            className="group flex flex-col items-center gap-0.5 rounded-lg p-0.5 transition-transform hover:scale-105 disabled:opacity-45"
                          >
                            <span
                              className={`relative h-9 w-9 overflow-hidden rounded-full border transition-colors group-hover:border-[var(--accent)] ${
                                isWebsiteSource
                                  ? "border-[var(--accent)]/60 ring-1 ring-[var(--accent)]/25"
                                  : "border-[var(--border-subtle)]"
                              }`}
                            >
                              <img
                                src={cand.thumbnailUrl || cand.imageUrl}
                                alt={cand.title || tr("候选 {n}", "Candidate {n}", { n: idx + 1 })}
                                referrerPolicy="no-referrer"
                                className="h-full w-full object-cover object-top"
                              />
                            </span>
                            {shortBadge && (
                              <span
                                className={`max-w-[52px] truncate rounded px-1 text-[9px] leading-tight font-medium ${
                                  isWebsiteSource
                                    ? "bg-[var(--accent-soft)] text-[var(--accent)]"
                                    : "bg-[var(--bg-elevated)] text-[var(--text-muted)]"
                                }`}
                              >
                                {shortBadge}
                              </span>
                            )}
                          </button>
                        );
                      })}
                      <button
                        type="button"
                        disabled={resolvingFormAvatar}
                        onClick={() => void handleClearFormAvatar()}
                        title={tr("恢复默认字母头像", "Revert to default initials")}
                        className="inline-flex h-8 items-center gap-1 rounded-full border border-dashed border-[var(--border-strong)] px-2.5 text-[11px] text-[var(--text-secondary)] transition-colors hover:border-[var(--accent)] hover:text-[var(--text-primary)] disabled:opacity-45"
                      >
                        <X className="h-3 w-3" />
                        {tr("字母头像", "Initials")}
                      </button>
                    </div>
                  </div>
                )}

                <div className="grid grid-cols-2 gap-2.5">
                  <div>
                    <label className="mb-1 block text-[11px] text-[var(--text-muted)]">
                      {tr("学者姓名 *", "Scholar Name *")}
                    </label>
                    <input
                      value={form.name}
                      onChange={(e) => setForm({ ...form, name: e.target.value })}
                      placeholder="Jennifer Doudna / Fabian Theis"
                      className="h-8 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                    />
                  </div>
                  <div>
                    <label className="mb-1 block text-[11px] text-[var(--text-muted)]">
                      {tr("所属机构 / 院校", "Affiliation / University")}
                    </label>
                    <input
                      value={form.affiliation ?? ""}
                      onChange={(e) => setForm({ ...form, affiliation: e.target.value })}
                      placeholder={tr("MIT / Stanford / 清华大学", "MIT / Stanford / Tsinghua University")}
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
                      placeholder="A5023888391"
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
                    <label className="mb-1 flex items-center gap-1 text-[11px] text-[var(--text-muted)]">
                      <Stethoscope className="h-3 w-3 text-[var(--emerald,#10b981)]" />
                      {tr("PubMed 检索式", "PubMed Query")}
                    </label>
                    <input
                      value={form.pubmedQuery ?? ""}
                      onChange={(e) => setForm({ ...form, pubmedQuery: e.target.value })}
                      placeholder="Doudna J[Author] AND Berkeley[Affiliation]"
                      className="h-8 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 font-mono text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                    />
                  </div>
                  <div>
                    <label className="mb-1 block text-[11px] text-[var(--text-muted)]">
                      {tr("研究方向", "Research Focus")}
                    </label>
                    <input
                      value={form.researchFocus ?? ""}
                      onChange={(e) => setForm({ ...form, researchFocus: e.target.value })}
                      placeholder="Machine learning, Genomics"
                      className="h-8 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                    />
                  </div>
                  <div>
                    <label className="mb-1 block text-[11px] text-[var(--text-muted)]">
                      {tr("个人主页", "Homepage")}
                    </label>
                    <input
                      value={form.homepageUrl ?? ""}
                      onChange={(e) => setForm({ ...form, homepageUrl: e.target.value })}
                      placeholder="https://..."
                      className="h-8 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                    />
                  </div>
                  <div className="col-span-2 grid grid-cols-3 gap-2">
                    <div>
                      <label className="mb-1 block text-[11px] text-[var(--text-muted)]">
                        {tr("总被引", "Citations")}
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
                        {tr("论文总数", "Total Works")}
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
                      {tr("标签（逗号分隔）", "Tags (comma-separated)")}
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
                      {tr("取消编辑", "Cancel")}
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
                    {form.id ? tr("保存修改", "Save Changes") : tr("添加到追踪名单", "Add Scholar")}
                  </button>
                </div>
              </form>
            </div>

            {/* Right: Current Tracked Scholars List */}
            <div className="space-y-2 lg:col-span-5">
              <div className="text-xs font-semibold text-[var(--text-secondary)]">
                {tr("已追踪学者 ({n})", "Tracked Scholars ({n})", { n: scholars.length })}
              </div>
              <div className="max-h-[580px] space-y-2 overflow-y-auto pr-1">
                {scholars.map((s) => (
                  <div
                    key={s.id}
                    className="flex items-center justify-between gap-2.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 py-2.5"
                  >
                    <div className="flex min-w-0 items-center gap-2.5">
                      <ScholarAvatar
                        name={s.name}
                        avatarUrl={s.avatarUrl}
                        cacheBust={form.id === s.id ? formAvatarBust : undefined}
                        size="sm"
                      />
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
                          {s.affiliation || tr("未填机构", "No affiliation")}
                          {s.hIndex > 0
                            ? ` · h=${s.hIndex}`
                            : s.worksCount > 0
                              ? tr(" · {n} 篇", " · {n} works", { n: s.worksCount })
                              : ""}
                        </div>
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      <button
                        type="button"
                        onClick={() => startEditScholar(s)}
                        title={tr("编辑", "Edit")}
                        className="rounded-md p-1.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                      >
                        <Edit3 className="h-3.5 w-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleDeleteScholar(s.id)}
                        title={tr("移除", "Remove")}
                        className="rounded-md p-1.5 text-[var(--text-muted)] hover:bg-red-500/10 hover:text-[var(--danger,#ef4444)]"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>
                ))}
                {scholars.length === 0 && (
                  <div className="rounded-xl border border-dashed border-[var(--border-subtle)] py-10 text-center text-xs text-[var(--text-muted)]">
                    {tr("暂未添加追踪学者", "No tracked scholars yet")}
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
                {topicId ? tr("编辑研究主题", "Edit Research Topic") : tr("新增研究主题", "Add Research Topic")}
              </div>
              <div>
                <label className="mb-1 block text-[11px] text-[var(--text-muted)]">
                  {tr("主题名称 *", "Topic Name *")}
                </label>
                <input
                  value={topicName}
                  onChange={(e) => setTopicName(e.target.value)}
                  placeholder={tr("基础模型推理 / 单细胞多组学", "Foundation Model Reasoning / Single-Cell Multi-Omics")}
                  className="h-8 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                />
              </div>
              <div>
                <label className="mb-1 block text-[11px] text-[var(--text-muted)]">
                  {tr("关键词（逗号分隔）", "Keywords (comma-separated)")}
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
                  {tr("课题说明", "Description")}
                </label>
                <input
                  value={topicDesc}
                  onChange={(e) => setTopicDesc(e.target.value)}
                  placeholder={tr("研究方向简述", "Brief description of research direction")}
                  className="h-8 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                />
              </div>
              <div className="flex items-center gap-2">
                <span className="text-[11px] text-[var(--text-muted)]">{tr("主题色:", "Color:")}</span>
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
                    {tr("取消", "Cancel")}
                  </button>
                )}
                <button
                  type="submit"
                  disabled={savingTopic}
                  className="inline-flex items-center gap-1 rounded-lg bg-[var(--accent)] px-4 py-1.5 text-xs font-medium text-white hover:opacity-90"
                >
                  <Plus className="h-3.5 w-3.5" />
                  {topicId ? tr("保存主题", "Save Topic") : tr("添加主题", "Add Topic")}
                </button>
              </div>
            </form>

            <div className="space-y-2 lg:col-span-6">
              <div className="text-xs font-semibold text-[var(--text-secondary)]">
                {tr("已配置主题 ({n})", "Configured Topics ({n})", { n: topics.length })}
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
                          title={tr("编辑", "Edit")}
                          className="rounded-md p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                        >
                          <Edit3 className="h-3.5 w-3.5" />
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleDeleteTopic(t.id)}
                          title={tr("删除", "Delete")}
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
                    {tr("暂未配置研究主题", "No research topics configured yet")}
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
