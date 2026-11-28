import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { motion } from "motion/react";
import {
  AlertCircle,
  BookOpen,
  Camera,
  Check,
  CheckCircle2,
  CheckSquare,
  ChevronDown,
  ChevronUp,
  Clock,
  Copy,
  Download,
  ExternalLink,
  FileDown,
  FileText,
  Globe,
  Inbox,
  Languages,
  Lightbulb,
  Loader2,
  Plus,
  Quote,
  Radar,
  RefreshCw,
  Search,
  Settings2,
  ShieldCheck,
  Sparkles,
  Star,
  X,
} from "lucide-react";
import type {
  AcademicDomain,
  AcademicPaperHit,
  AcademicSearchResponse,
  AcademicSort,
  CitationExportResponse,
  CitationFormat,
  OaPdfDownloadResult,
  OaPdfResolveResult,
  PatrolRun,
  ResearchTopic,
  Scholar,
  ScholarPaper,
} from "../types/orion";
import {
  academicDownloadOaPdf,
  academicExportCitation,
  academicResolveOaPdf,
  academicSearchPapers,
  aiGetStatus,
  ideaCreate,
  isTauriRuntime,
  openExternalUrl,
  patrolListRuns,
  pickDirectory,
  scholarBatchUpdatePaperFlags,
  scholarCapturePaper,
  scholarEnrichJournalMetrics,
  scholarList,
  scholarListPapers,
  scholarResolveAvatar,
  scholarSetAvatar,
  scholarSyncOpenAlex,
  scholarTranslateAbstract,
  scholarUpdatePaperFlags,
  settingsGetAll,
  topicList,
} from "../lib/tauri";
import { AiModelSelector } from "../components/AiModelSelector";
import {
  AnimatedNumber,
  FloatingToolbar,
  MotionCollapse,
  MotionPopover,
  ORION_SPRING_PILL,
  SpringDrawer,
  StaggerGrid,
  StaggerItem,
} from "../components/Motion";
import { useToast } from "../components/ToastContext";
import {
  extractMonthKey,
  formatNumberCompact,
  formatRelativeDateZh,
  getLast12Months,
  getPaperGrade,
  parsePaperTimestamp,
  renderMarkdownHtml,
  useOrionTheme,
  type PageProps,
} from "../components/scholars/useOrionTheme";
import { ScholarSparkline } from "../components/scholars/ScholarSparkline";
import {
  ScholarAnalytics,
  type TimeWindowKey,
} from "../components/scholars/ScholarAnalytics";
import { JournalBadges } from "../components/scholars/JournalBadges";
import { ScholarAvatar } from "../components/scholars/ScholarAvatar";
import { ScholarPaperCard } from "../components/scholars/ScholarPaperCard";
import { ScholarManageModal } from "../components/scholars/ScholarManageModal";
import { PatrolStreamDrawer } from "../components/scholars/PatrolStreamDrawer";

type ScholarSubTab = "overview" | "analytics" | "papers" | "search" | "patrols";

function withTimeout<T>(promise: Promise<T>, ms: number, timeoutMessage: string): Promise<T> {
  let timerId: number | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timerId = window.setTimeout(() => reject(new Error(timeoutMessage)), ms);
  });
  return Promise.race([promise, timeoutPromise]).finally(() => {
    if (timerId !== undefined) window.clearTimeout(timerId);
  });
}

interface PreviewPaperMeta {
  pmid?: string;
  pmcid?: string;
  arxivId?: string;
  isPreprint?: boolean;
  isRetracted?: boolean;
  fromLiveSearch?: boolean;
}

const ACADEMIC_DOMAINS: Array<{ value: AcademicDomain; label: string }> = [
  { value: "cross_disciplinary", label: "全领域" },
  { value: "biomedical", label: "生物医学" },
  { value: "cs_physics", label: "CS 与物理" },
  { value: "preprints", label: "预印本" },
];

const ACADEMIC_SORTS: Array<{ value: AcademicSort; label: string }> = [
  { value: "combined", label: "综合" },
  { value: "relevance", label: "相关性" },
  { value: "date", label: "最新" },
  { value: "citations", label: "被引" },
];

const ACADEMIC_SOURCE_CHIPS: Array<{ id: string; label: string }> = [
  { id: "pubmed", label: "PubMed" },
  { id: "europepmc", label: "Europe PMC" },
  { id: "openalex", label: "OpenAlex" },
  { id: "crossref", label: "CrossRef" },
  { id: "arxiv", label: "arXiv" },
  { id: "biorxiv", label: "bioRxiv" },
  { id: "medrxiv", label: "medRxiv" },
  { id: "semantic_scholar", label: "Semantic Scholar" },
];

const CITATION_FORMATS: Array<{ id: CitationFormat; label: string }> = [
  { id: "bibtex", label: "BibTeX" },
  { id: "ris", label: "RIS" },
  { id: "apa", label: "APA" },
  { id: "nature", label: "Nature" },
  { id: "ieee", label: "IEEE" },
];

const PAPER_SOURCE_LABELS: Record<string, string> = {
  pubmed: "PubMed",
  europepmc: "Europe PMC",
  openalex: "OpenAlex",
  crossref: "CrossRef",
  arxiv: "arXiv",
  biorxiv: "bioRxiv",
  medrxiv: "medRxiv",
  semantic_scholar: "Semantic Scholar",
  native_rag: "Native RAG",
  codex: "AI 巡检",
  manual: "手动捕捉",
};

const OA_SOURCE_LABELS: Record<string, string> = {
  pmc: "NCBI PMC OA",
  unpaywall: "Unpaywall",
  publisher_oa: "出版商 OA",
  repository: "开放仓储",
  arxiv: "arXiv OA",
  crossref: "CrossRef OA",
  europepmc: "Europe PMC OA",
};

function formatBytesCompact(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

function inferArxivIdFromPaper(paper: ScholarPaper, extra?: PreviewPaperMeta | null): string | undefined {
  if (extra?.arxivId?.trim()) return extra.arxivId.trim();
  const hay = `${paper.externalId} ${paper.url} ${paper.doi}`;
  const m = /(?:arxiv[:/\s]+|arxiv\.org\/(?:abs|pdf)\/)(\d{4}\.\d{4,5}(?:v\d+)?)/i.exec(hay);
  return m ? m[1] : undefined;
}

function inferPmidFromPaper(paper: ScholarPaper, extra?: PreviewPaperMeta | null): string | undefined {
  if (extra?.pmid?.trim()) return extra.pmid.trim();
  const extMatch = /^pmid[:\s]?(\d+)$/i.exec((paper.externalId || "").trim());
  if (extMatch) return extMatch[1];
  const urlMatch = /pubmed\.ncbi\.nlm\.nih\.gov\/(\d+)/i.exec(paper.url || "");
  return urlMatch ? urlMatch[1] : undefined;
}

function detectPreprintPaper(paper: ScholarPaper, extra?: PreviewPaperMeta | null): boolean {
  if (extra?.isPreprint) return true;
  const src = (paper.source || "").toLowerCase();
  const venue = (paper.venue || "").toLowerCase();
  return (
    src === "arxiv" ||
    src === "biorxiv" ||
    src === "medrxiv" ||
    venue.includes("arxiv") ||
    venue.includes("biorxiv") ||
    venue.includes("medrxiv") ||
    venue.includes("preprint")
  );
}

function detectRetractedPaper(paper: ScholarPaper, extra?: PreviewPaperMeta | null): boolean {
  if (extra?.isRetracted) return true;
  const title = (paper.title || "").toLowerCase();
  const venue = (paper.venue || "").toLowerCase();
  return title.includes("retracted:") || title.includes("[retracted]") || venue.includes("retracted");
}

export function ScholarsPage({ onNavigate }: PageProps) {
  const theme = useOrionTheme();
  const toast = useToast();
  const [subTab, setSubTab] = useState<ScholarSubTab>("overview");

  // Core data state
  const [scholars, setScholars] = useState<Scholar[]>([]);
  const [papers, setPapers] = useState<ScholarPaper[]>([]);
  const [topics, setTopics] = useState<ResearchTopic[]>([]);
  const [patrolRuns, setPatrolRuns] = useState<PatrolRun[]>([]);
  const [loading, setLoading] = useState(true);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [toastMsg, setToastMsg] = useState<string | null>(null);

  // Quick capture state
  const [captureInput, setCaptureInput] = useState("");
  const [captureWhy, setCaptureWhy] = useState("");
  const [capturing, setCapturing] = useState(false);

  // Sync OpenAlex state
  const [syncingOpenAlex, setSyncingOpenAlex] = useState(false);

  // Filters
  const [timeWindow, setTimeWindow] = useState<TimeWindowKey>("1y");
  const [selectedScholarId, setSelectedScholarId] = useState<string | null>(null);
  const [selectedTopic, setSelectedTopic] = useState<string | null>(null);
  const [selectedMonthKey, setSelectedMonthKey] = useState<string | null>(null);
  const [relevantOnly, setRelevantOnly] = useState(false);
  const [unreadOnly, setUnreadOnly] = useState(false);
  const [starredOnly, setStarredOnly] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");

  // Modals & Drawers
  const [manageOpen, setManageOpen] = useState(false);
  const [manageSearchMode, setManageSearchMode] = useState<"ai" | "standard">("ai");
  const [patrolDrawerOpen, setPatrolDrawerOpen] = useState(false);
  const [previewPaper, setPreviewPaper] = useState<ScholarPaper | null>(null);
  const [previewMeta, setPreviewMeta] = useState<PreviewPaperMeta | null>(null);

  // Batch Paper Selection (Req 1)
  const [selectionMode, setSelectionMode] = useState(false);
  const [selectedPaperIds, setSelectedPaperIds] = useState<Set<string>>(new Set());
  const [batchUpdating, setBatchUpdating] = useState(false);
  const lastSelectedPaperIdRef = useRef<string | null>(null);

  // Scholar Avatar Refresh / Backfill (Req 5)
  const [avatarBustMap, setAvatarBustMap] = useState<Record<string, number>>({});
  const [refreshingAvatarId, setRefreshingAvatarId] = useState<string | null>(null);
  const [backfillingScholarIds, setBackfillingScholarIds] = useState<Set<string>>(new Set());
  const [backfillingAvatars, setBackfillingAvatars] = useState<{
    done: number;
    total: number;
  } | null>(null);
  const lastPreviewPaperRef = useRef<ScholarPaper | null>(null);
  if (previewPaper) {
    lastPreviewPaperRef.current = previewPaper;
  }
  const drawerPaper = previewPaper ?? lastPreviewPaperRef.current;
  const [expandedPatrolId, setExpandedPatrolId] = useState<string | null>(null);

  // Built-in Zero-Login Multi-Source Academic Search state
  const [liveQuery, setLiveQuery] = useState("");
  const [liveDomain, setLiveDomain] = useState<AcademicDomain>("cross_disciplinary");
  const [liveSort, setLiveSort] = useState<AcademicSort>("combined");
  const [liveSources, setLiveSources] = useState<string[]>([]);
  const [liveSearching, setLiveSearching] = useState(false);
  const [liveResult, setLiveResult] = useState<AcademicSearchResponse | null>(null);
  const [liveError, setLiveError] = useState<string | null>(null);
  const [capturingHitId, setCapturingHitId] = useState<string | null>(null);

  // OA PDF Resolution & Verified Download state (for Paper Detail Drawer)
  const [resolvingOa, setResolvingOa] = useState(false);
  const [oaResult, setOaResult] = useState<OaPdfResolveResult | null>(null);
  const [oaError, setOaError] = useState<string | null>(null);
  const [downloadingOa, setDownloadingOa] = useState(false);
  const [downloadResult, setDownloadResult] = useState<OaPdfDownloadResult | null>(null);

  // Citation Export Dropdown & Preview state (for Paper Detail Drawer)
  const [citationMenuOpen, setCitationMenuOpen] = useState(false);
  const [exportingCitation, setExportingCitation] = useState(false);
  const [citationResult, setCitationResult] = useState<CitationExportResponse | null>(null);
  const [citationError, setCitationError] = useState<string | null>(null);
  const [copiedCitation, setCopiedCitation] = useState(false);
  const citationMenuRef = useRef<HTMLDivElement | null>(null);

  // Idea save tracking
  const [savingIdeaId, setSavingIdeaId] = useState<string | null>(null);
  const [savedIdeaIds, setSavedIdeaIds] = useState<Set<string>>(new Set());

  // Abstract GPT translation state
  const [translateModel, setTranslateModel] = useState<string>("");
  const [translatingPaperId, setTranslatingPaperId] = useState<string | null>(null);
  const [translateError, setTranslateError] = useState<{
    paperId: string;
    message: string;
  } | null>(null);
  const [translatedMeta, setTranslatedMeta] = useState<
    Record<string, { model: string; durationMs: number }>
  >({});
  const [copiedZhPaperId, setCopiedZhPaperId] = useState<string | null>(null);
  const enrichedVenuesAttemptedRef = useRef<Set<string>>(new Set());

  const showToast = useCallback((msg: string) => {
    setToastMsg(msg);
    window.setTimeout(() => {
      setToastMsg((curr) => (curr === msg ? null : curr));
    }, 3200);
  }, []);

  const loadAll = useCallback(async () => {
    setLoading(true);
    setErrorBanner(null);
    try {
      const [sList, pList, tList, rList] = await Promise.all([
        scholarList(),
        scholarListPapers({ limit: 500 }),
        topicList(),
        patrolListRuns(30),
      ]);
      setScholars(sList);
      setPapers(pList);
      setTopics(tList);
      setPatrolRuns(rList);
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  const loadDefaultModel = useCallback(async () => {
    if (!isTauriRuntime()) return;
    const [aiRes, setRes] = await Promise.allSettled([aiGetStatus(), settingsGetAll()]);
    if (aiRes.status === "fulfilled") {
      setTranslateModel(aiRes.value.activeModel?.trim() || "");
    } else if (setRes.status === "fulfilled") {
      const m =
        setRes.value.aiProviderMode === "custom_api"
          ? setRes.value.customApiModel
          : setRes.value.codexModel;
      setTranslateModel(m?.trim() || "");
    }
  }, []);

  // Reset OA PDF & Citation panels whenever the previewed paper changes
  useEffect(() => {
    setOaResult(null);
    setOaError(null);
    setDownloadResult(null);
    setCitationResult(null);
    setCitationError(null);
    setCitationMenuOpen(false);
    setCopiedCitation(false);
  }, [previewPaper?.id]);

  // Close citation dropdown on outside click or Escape (capture so drawer stays open)
  useEffect(() => {
    if (!citationMenuOpen) return;
    const onMouseDown = (e: MouseEvent) => {
      if (citationMenuRef.current && !citationMenuRef.current.contains(e.target as Node)) {
        setCitationMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setCitationMenuOpen(false);
      }
    };
    window.addEventListener("mousedown", onMouseDown);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("mousedown", onMouseDown);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [citationMenuOpen]);

  useEffect(() => {
    void loadAll();
    void loadDefaultModel();
    const onModelRefresh = () => void loadDefaultModel();
    const onTopicsRefresh = () => {
      void topicList()
        .then(setTopics)
        .catch(() => {});
    };
    window.addEventListener("orion:ai-updated", onModelRefresh);
    window.addEventListener("orion:settings-updated", onModelRefresh);
    window.addEventListener("orion:research-lines-updated", onTopicsRefresh);
    return () => {
      window.removeEventListener("orion:ai-updated", onModelRefresh);
      window.removeEventListener("orion:settings-updated", onModelRefresh);
      window.removeEventListener("orion:research-lines-updated", onTopicsRefresh);
    };
  }, [loadAll, loadDefaultModel]);

  // Silent background OpenAlex fallback for any uncached long-tail journals
  useEffect(() => {
    if (!isTauriRuntime() || papers.length === 0) return;
    const uncachedIds: string[] = [];
    for (const p of papers) {
      const venue = (p.venue || "").trim();
      if (!venue || p.journalMetrics) continue;
      const lower = venue.toLowerCase();
      if (
        lower.includes("arxiv") ||
        lower.includes("biorxiv") ||
        lower.includes("medrxiv") ||
        lower.includes("preprint")
      ) {
        continue;
      }
      if (!enrichedVenuesAttemptedRef.current.has(lower)) {
        enrichedVenuesAttemptedRef.current.add(lower);
        uncachedIds.push(p.id);
      }
    }
    if (uncachedIds.length === 0) return;

    let cancelled = false;
    void scholarEnrichJournalMetrics({ paperIds: uncachedIds })
      .then((report) => {
        if (!cancelled && report.matchedRemote > 0) {
          return scholarListPapers({ limit: 500 }).then((refreshed) => {
            if (!cancelled) setPapers(refreshed);
          });
        }
      })
      .catch(() => {});

    return () => {
      cancelled = true;
    };
  }, [papers]);

  const months = useMemo(() => getLast12Months(), []);

  // KPI Metrics (Ref 1)
  const kpi = useMemo(() => {
    const now = Date.now();
    const day30 = now - 30 * 86_400_000;
    const day90 = now - 90 * 86_400_000;
    const day365 = now - 365 * 86_400_000;

    let count30 = 0;
    let count90 = 0;
    let count1y = 0;
    let hitsCount = 0;
    let hits90Count = 0;
    const activeScholars90 = new Set<string>();

    for (const p of papers) {
      const ts = parsePaperTimestamp(p.publishedDate, p.createdAt, p.year);
      if (ts >= day30) count30 += 1;
      if (ts >= day90) {
        count90 += 1;
        if (p.scholarId) activeScholars90.add(p.scholarId);
      }
      if (ts >= day365) count1y += 1;
      const isHit = p.matchedTopics.length > 0 || p.relevanceScore >= 65;
      if (isHit) {
        hitsCount += 1;
        if (ts >= day90) hits90Count += 1;
      }
    }

    const activeCount = scholars.filter((s) => s.active).length;
    const unreadTotal = papers.filter((p) => !p.isRead).length;
    return {
      scholarTotal: scholars.length,
      activeCount,
      unreadTotal,
      count30,
      count90,
      activeScholars90Count: activeScholars90.size,
      count1y,
      hitsCount,
      hits90Count,
    };
  }, [scholars, papers]);

  const scholarAvatarLookup = useMemo(() => {
    const byId = new Map<string, string>();
    const byName = new Map<string, string>();
    for (const s of scholars) {
      if (s.avatarUrl?.trim()) {
        byId.set(s.id, s.avatarUrl);
        byName.set(s.name.trim().toLowerCase(), s.avatarUrl);
      }
    }
    return { byId, byName };
  }, [scholars]);

  const missingAvatarScholars = useMemo(
    () => scholars.filter((s) => !s.avatarUrl?.trim()),
    [scholars],
  );

  // Precompute per-scholar sparklines & recent counts
  const scholarCards = useMemo(() => {
    const now = Date.now();
    const day30 = now - 30 * 86_400_000;
    const monthIndex = new Map<string, number>();
    months.forEach((m, idx) => monthIndex.set(m.key, idx));

    const map = new Map<
      string,
      { series: number[]; count30d: number; relevantCount: number; thisYearCount: number }
    >();

    for (const s of scholars) {
      map.set(s.id, {
        series: new Array<number>(months.length).fill(0),
        count30d: 0,
        relevantCount: 0,
        thisYearCount: 0,
      });
    }

    const currYear = new Date().getFullYear();
    for (const p of papers) {
      if (!p.scholarId) continue;
      const entry = map.get(p.scholarId);
      if (!entry) continue;
      const mKey = extractMonthKey(p.publishedDate, p.createdAt);
      if (mKey) {
        const idx = monthIndex.get(mKey);
        if (idx !== undefined) entry.series[idx] += 1;
      }
      const ts = parsePaperTimestamp(p.publishedDate, p.createdAt, p.year);
      if (ts >= day30) entry.count30d += 1;
      if (p.matchedTopics.length > 0 || p.relevanceScore >= 65) entry.relevantCount += 1;
      if ((p.year && p.year >= currYear) || (p.publishedDate && p.publishedDate.startsWith(String(currYear)))) {
        entry.thisYearCount += 1;
      }
    }

    return [...scholars]
      .sort((a, b) => b.citationsCount - a.citationsCount || b.hIndex - a.hIndex)
      .map((scholar, idx) => ({
        scholar,
        rank: idx + 1,
        stats: map.get(scholar.id) ?? {
          series: new Array<number>(months.length).fill(0),
          count30d: 0,
          relevantCount: 0,
          thisYearCount: 0,
        },
      }));
  }, [scholars, papers, months]);

  // Filtered papers (shared across Analytics & Paper Cards Grid)
  const filteredPapers = useMemo(() => {
    const now = Date.now();
    const cutoff =
      timeWindow === "30d"
        ? now - 30 * 86_400_000
        : timeWindow === "90d"
          ? now - 90 * 86_400_000
          : timeWindow === "1y"
            ? now - 365 * 86_400_000
            : 0;
    const q = searchQuery.trim().toLowerCase();

    return papers.filter((p) => {
      if (cutoff > 0) {
        const ts = parsePaperTimestamp(p.publishedDate, p.createdAt, p.year);
        if (ts < cutoff) return false;
      }
      if (selectedScholarId && p.scholarId !== selectedScholarId) return false;
      if (selectedTopic && !p.matchedTopics.includes(selectedTopic)) return false;
      if (selectedMonthKey) {
        const mk = extractMonthKey(p.publishedDate, p.createdAt);
        if (mk !== selectedMonthKey) return false;
      }
      if (relevantOnly && p.matchedTopics.length === 0 && p.relevanceScore < 65) return false;
      if (unreadOnly && p.isRead) return false;
      if (starredOnly && !p.isStarred) return false;
      if (q) {
        const jm = p.journalMetrics;
        const jmTokens = jm
          ? `${jm.canonicalName} ${jm.casZone ? `${jm.casZone}区 中科院${jm.casZone}区` : ""} ${jm.casTop ? "top" : ""} ${jm.jcrQuartile} ${jm.casCategory}`
          : "";
        const hay = `${p.title} ${p.authors.join(" ")} ${p.venue} ${jmTokens} ${p.scholarName ?? ""} ${p.matchedTopics.join(" ")}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [
    papers,
    timeWindow,
    selectedScholarId,
    selectedTopic,
    selectedMonthKey,
    relevantOnly,
    unreadOnly,
    starredOnly,
    searchQuery,
  ]);

  // Keep selection aligned with currently visible filtered papers
  useEffect(() => {
    setSelectedPaperIds((prev) => {
      if (prev.size === 0) return prev;
      const visibleIds = new Set(filteredPapers.map((p) => p.id));
      let changed = false;
      const next = new Set<string>();
      for (const id of prev) {
        if (visibleIds.has(id)) {
          next.add(id);
        } else {
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [filteredPapers]);

  // Esc exits batch selection when no modal/drawer is open
  useEffect(() => {
    if (!selectionMode && selectedPaperIds.size === 0) return;
    if (manageOpen || patrolDrawerOpen || previewPaper) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setSelectedPaperIds(new Set());
        setSelectionMode(false);
        lastSelectedPaperIdRef.current = null;
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [selectionMode, selectedPaperIds.size, manageOpen, patrolDrawerOpen, previewPaper]);

  function openManageModal(mode: "ai" | "standard") {
    setManageSearchMode(mode);
    setManageOpen(true);
  }

  function handleBumpAvatarBust(scholarId: string) {
    setAvatarBustMap((prev) => ({
      ...prev,
      [scholarId]: (prev[scholarId] ?? 0) + 1,
    }));
  }

  const handleToggleSelectPaper = useCallback(
    (paper: ScholarPaper, shiftKey: boolean) => {
      setSelectedPaperIds((prev) => {
        const next = new Set(prev);
        if (shiftKey && lastSelectedPaperIdRef.current) {
          const anchorIdx = filteredPapers.findIndex(
            (p) => p.id === lastSelectedPaperIdRef.current,
          );
          const targetIdx = filteredPapers.findIndex((p) => p.id === paper.id);
          if (anchorIdx !== -1 && targetIdx !== -1) {
            const [start, end] =
              anchorIdx < targetIdx ? [anchorIdx, targetIdx] : [targetIdx, anchorIdx];
            for (let i = start; i <= end; i += 1) {
              next.add(filteredPapers[i].id);
            }
            lastSelectedPaperIdRef.current = paper.id;
            return next;
          }
        }
        if (next.has(paper.id)) {
          next.delete(paper.id);
        } else {
          next.add(paper.id);
        }
        lastSelectedPaperIdRef.current = paper.id;
        return next;
      });
    },
    [filteredPapers],
  );

  const allFilteredSelected =
    filteredPapers.length > 0 && selectedPaperIds.size === filteredPapers.length;
  const unreadFilteredIds = useMemo(
    () => filteredPapers.filter((p) => !p.isRead).map((p) => p.id),
    [filteredPapers],
  );

  function handleSelectAllFiltered() {
    if (allFilteredSelected) {
      setSelectedPaperIds(new Set());
      lastSelectedPaperIdRef.current = null;
    } else {
      setSelectedPaperIds(new Set(filteredPapers.map((p) => p.id)));
      setSelectionMode(true);
    }
  }

  function handleSelectUnreadFiltered() {
    if (unreadFilteredIds.length === 0) return;
    setSelectedPaperIds(new Set(unreadFilteredIds));
    setSelectionMode(true);
  }

  function handleClearSelection() {
    setSelectedPaperIds(new Set());
    setSelectionMode(false);
    lastSelectedPaperIdRef.current = null;
  }

  async function handleBatchUpdateFlags(opts: { isRead?: boolean; isStarred?: boolean }) {
    const ids = Array.from(selectedPaperIds);
    if (ids.length === 0) return;
    setBatchUpdating(true);
    try {
      const updated = await scholarBatchUpdatePaperFlags({
        ids,
        isRead: opts.isRead,
        isStarred: opts.isStarred,
      });
      const idSet = new Set(ids);
      setPapers((prev) =>
        prev.map((p) => {
          if (!idSet.has(p.id)) return p;
          return {
            ...p,
            isRead: opts.isRead !== undefined ? opts.isRead : p.isRead,
            isStarred: opts.isStarred !== undefined ? opts.isStarred : p.isStarred,
          };
        }),
      );
      setPreviewPaper((curr) => {
        if (!curr || !idSet.has(curr.id)) return curr;
        return {
          ...curr,
          isRead: opts.isRead !== undefined ? opts.isRead : curr.isRead,
          isStarred: opts.isStarred !== undefined ? opts.isStarred : curr.isStarred,
        };
      });
      handleClearSelection();
      if (opts.isRead === true) {
        toast.success(`已标为已读 (${updated} 篇)`);
      } else if (opts.isRead === false) {
        toast.success(`已标为未读 (${updated} 篇)`);
      } else if (opts.isStarred === true) {
        toast.success(`已批量星标 (${updated} 篇)`);
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err), "批量更新失败");
    } finally {
      setBatchUpdating(false);
    }
  }

  async function handleRefreshScholarAvatar(e: React.MouseEvent, scholar: Scholar) {
    e.stopPropagation();
    if (!isTauriRuntime() || refreshingAvatarId) return;
    setRefreshingAvatarId(scholar.id);
    try {
      const res = await withTimeout(
        scholarResolveAvatar({
          scholarId: scholar.id,
          name: scholar.name,
          affiliation: scholar.affiliation || undefined,
          researchFocus: scholar.researchFocus || undefined,
          orcid: scholar.orcid || undefined,
          openalexId: scholar.openalexId || undefined,
          homepageUrl: scholar.homepageUrl || undefined,
          useAiVerify: true,
          forceRefresh: true,
        }),
        38_000,
        "头像匹配超时，已恢复字母头像",
      );
      if (res.resolved && res.avatarPath) {
        setScholars((prev) =>
          prev.map((s) =>
            s.id === scholar.id ? { ...s, avatarUrl: res.avatarPath! } : s,
          ),
        );
        handleBumpAvatarBust(scholar.id);
        toast.success(`已更新 ${scholar.name} 头像`);
      } else {
        if (scholar.avatarUrl?.trim()) {
          setScholars((prev) =>
            prev.map((s) => (s.id === scholar.id ? { ...s, avatarUrl: "" } : s)),
          );
          handleBumpAvatarBust(scholar.id);
        }
        toast.info(res.message || `未找到 ${scholar.name} 的可信匹配照片，已使用字母头像`);
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err), "头像匹配失败");
    } finally {
      setRefreshingAvatarId((curr) => (curr === scholar.id ? null : curr));
    }
  }

  async function handleClearScholarAvatar(e: React.MouseEvent, scholar: Scholar) {
    e.stopPropagation();
    if (!isTauriRuntime() || refreshingAvatarId === scholar.id) return;
    try {
      await scholarSetAvatar({ scholarId: scholar.id, avatarSource: "" });
      setScholars((prev) =>
        prev.map((s) => (s.id === scholar.id ? { ...s, avatarUrl: "" } : s)),
      );
      handleBumpAvatarBust(scholar.id);
      toast.success(`已清除 ${scholar.name} 的头像，恢复字母头像`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err), "清除头像失败");
    }
  }

  async function handleBackfillAvatars() {
    if (!isTauriRuntime() || backfillingAvatars || missingAvatarScholars.length === 0) return;
    const queue = [...missingAvatarScholars];
    const total = queue.length;
    let done = 0;
    let matched = 0;
    setBackfillingAvatars({ done: 0, total });

    try {
      const workerCount = Math.min(2, total);
      const workers = Array.from({ length: workerCount }, async () => {
        while (queue.length > 0) {
          const scholar = queue.shift();
          if (!scholar) return;
          setBackfillingScholarIds((prev) => new Set(prev).add(scholar.id));
          try {
            const res = await withTimeout(
              scholarResolveAvatar({
                scholarId: scholar.id,
                name: scholar.name,
                affiliation: scholar.affiliation || undefined,
                researchFocus: scholar.researchFocus || undefined,
                orcid: scholar.orcid || undefined,
                openalexId: scholar.openalexId || undefined,
                homepageUrl: scholar.homepageUrl || undefined,
                useAiVerify: true,
                forceRefresh: false,
              }),
              38_000,
              "头像匹配超时",
            );
            if (res.resolved && res.avatarPath) {
              matched += 1;
              setScholars((prev) =>
                prev.map((s) =>
                  s.id === scholar.id ? { ...s, avatarUrl: res.avatarPath! } : s,
                ),
              );
              handleBumpAvatarBust(scholar.id);
            }
          } catch {
            // Non-fatal per-scholar error
          } finally {
            setBackfillingScholarIds((prev) => {
              const next = new Set(prev);
              next.delete(scholar.id);
              return next;
            });
            done += 1;
            setBackfillingAvatars({ done, total });
          }
        }
      });

      await Promise.all(workers);
    } finally {
      setBackfillingScholarIds(new Set());
      setBackfillingAvatars(null);
    }
    if (matched > 0) {
      toast.success(`已补全 ${matched}/${total} 位学者头像`);
    } else {
      toast.info("暂未匹配到可信照片，已保留字母头像");
    }
  }

  async function handleQuickCapture(e: React.FormEvent) {
    e.preventDefault();
    const raw = captureInput.trim();
    if (!raw) return;
    setCapturing(true);
    try {
      const created = await scholarCapturePaper({
        urlOrTitle: raw,
        whyRead: captureWhy.trim() || undefined,
      });
      setPapers((prev) => [created, ...prev.filter((p) => p.id !== created.id)]);
      setCaptureInput("");
      setCaptureWhy("");
      showToast(`已收录论文：「${created.title.slice(0, 28)}」`);
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err));
    } finally {
      setCapturing(false);
    }
  }

  async function handleSyncOpenAlex() {
    setSyncingOpenAlex(true);
    setErrorBanner(null);
    try {
      const run = await scholarSyncOpenAlex({ daysBack: 365 });
      await loadAll();
      showToast(
        `同步完成（PubMed + OpenAlex）：检查 ${run.scholarsChecked} 位学者，新增 ${run.newPapersCount} 篇论文`,
      );
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err));
    } finally {
      setSyncingOpenAlex(false);
    }
  }

  async function handleToggleStar(paper: ScholarPaper) {
    try {
      const updated = await scholarUpdatePaperFlags({
        id: paper.id,
        isStarred: !paper.isStarred,
      });
      setPapers((prev) => prev.map((p) => (p.id === updated.id ? updated : p)));
      setPreviewPaper((curr) => (curr?.id === updated.id ? updated : curr));
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleToggleRead(paper: ScholarPaper) {
    try {
      const updated = await scholarUpdatePaperFlags({
        id: paper.id,
        isRead: !paper.isRead,
      });
      setPapers((prev) => prev.map((p) => (p.id === updated.id ? updated : p)));
      setPreviewPaper((curr) => (curr?.id === updated.id ? updated : curr));
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleSaveAsIdea(paper: ScholarPaper) {
    setSavingIdeaId(paper.id);
    try {
      const contentLines = [
        paper.keyTakeaway ? `核心启发：${paper.keyTakeaway}` : "",
        paper.aiSummary ? `AI 摘要：${paper.aiSummary}` : "",
        paper.abstractZh ? `中文摘要：${paper.abstractZh.slice(0, 420)}` : "",
        paper.abstractText ? `原文摘要：${paper.abstractText.slice(0, 420)}` : "",
        paper.url ? `链接：${paper.url}` : paper.doi ? `DOI：https://doi.org/${paper.doi}` : "",
      ].filter(Boolean);

      await ideaCreate({
        title: `论文灵感：${paper.title}`,
        content: contentLines.join("\n\n"),
        status: "inbox",
        researchLine: paper.matchedTopics[0] || "文献追踪",
        tags: [...paper.matchedTopics.slice(0, 3), "论文追踪"].filter(Boolean),
        source: paper.scholarName ? `学者追踪 · ${paper.scholarName}` : "学者追踪",
        priority: paper.relevanceScore >= 80 ? "high" : "medium",
      });
      setSavedIdeaIds((prev) => new Set(prev).add(paper.id));
      showToast("已转存至想法记录收件箱");
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingIdeaId(null);
    }
  }

  async function handleTranslateAbstract(paper: ScholarPaper) {
    const rawAbstract = paper.abstractText?.trim() || "";
    if (!rawAbstract) return;
    if (!isTauriRuntime()) {
      toast.warning("请在桌面端运行以使用 AI 翻译摘要");
      return;
    }

    setTranslatingPaperId(paper.id);
    setTranslateError((curr) => (curr?.paperId === paper.id ? null : curr));

    try {
      const res = await scholarTranslateAbstract({
        paperId: previewMeta?.fromLiveSearch ? undefined : paper.id,
        title: paper.title,
        abstractText: rawAbstract,
        model: translateModel.trim() || undefined,
      });

      setPapers((prev) =>
        prev.map((p) => (p.id === paper.id ? { ...p, abstractZh: res.abstractZh } : p)),
      );
      setPreviewPaper((curr) =>
        curr?.id === paper.id ? { ...curr, abstractZh: res.abstractZh } : curr,
      );
      setTranslatedMeta((prev) => ({
        ...prev,
        [paper.id]: { model: res.model, durationMs: res.durationMs },
      }));
      toast.success(
        `已完成中文摘要翻译（${res.model} · ${(res.durationMs / 1000).toFixed(1)}s）`,
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setTranslateError({ paperId: paper.id, message });
      toast.error(message, "摘要翻译失败");
    } finally {
      setTranslatingPaperId((curr) => (curr === paper.id ? null : curr));
    }
  }

  async function handleCopyTranslatedAbstract(paper: ScholarPaper) {
    const text = paper.abstractZh?.trim();
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      setCopiedZhPaperId(paper.id);
      toast.success("已复制中文摘要译文");
      window.setTimeout(() => {
        setCopiedZhPaperId((curr) => (curr === paper.id ? null : curr));
      }, 2000);
    } catch {
      toast.error("复制到剪贴板失败");
    }
  }

  function openTrackedPreview(paper: ScholarPaper) {
    setPreviewMeta(null);
    setPreviewPaper(paper);
  }

  function openSearchHitPreview(hit: AcademicPaperHit) {
    const synthetic: ScholarPaper = {
      id: `live:${hit.source}:${hit.externalId || hit.doi || hit.title.slice(0, 24)}`,
      scholarId: null,
      scholarName: hit.authors[0] || null,
      topicId: null,
      externalId: hit.externalId || hit.doi || hit.pmid || hit.arxivId || "",
      title: hit.title,
      authors: hit.authors,
      venue: hit.venue,
      year: hit.year,
      publishedDate: hit.publishedDate,
      doi: hit.doi,
      url: hit.url,
      pdfUrl: hit.pdfUrl,
      abstractText: hit.abstractText,
      abstractZh: "",
      aiSummary: "",
      keyTakeaway: "",
      relevanceScore: hit.relevanceScore != null ? Math.round(hit.relevanceScore * 100) : 70,
      matchedTopics: [],
      source: hit.source,
      isRead: false,
      isStarred: false,
      importedToZotero: false,
      createdAt: hit.publishedDate || new Date().toISOString(),
    };
    setPreviewMeta({
      pmid: hit.pmid || undefined,
      pmcid: hit.pmcid || undefined,
      arxivId: hit.arxivId || undefined,
      isPreprint: hit.isPreprint,
      isRetracted: hit.isRetracted,
      fromLiveSearch: true,
    });
    setPreviewPaper(synthetic);
  }

  async function handleLiveAcademicSearch(e?: React.FormEvent) {
    e?.preventDefault();
    const q = liveQuery.trim();
    if (!q) return;
    if (!isTauriRuntime()) {
      toast.warning("请在桌面端运行内置多源学术检索");
      return;
    }
    setLiveSearching(true);
    setLiveError(null);
    try {
      const res = await academicSearchPapers({
        query: q,
        domain: liveDomain,
        sort: liveSort,
        sources: liveSources.length > 0 ? liveSources : undefined,
        limitPerSource: 10,
      });
      setLiveResult(res);
    } catch (err) {
      setLiveError(err instanceof Error ? err.message : String(err));
    } finally {
      setLiveSearching(false);
    }
  }

  function toggleLiveSource(sourceId: string) {
    setLiveSources((prev) =>
      prev.includes(sourceId) ? prev.filter((s) => s !== sourceId) : [...prev, sourceId],
    );
  }

  async function handleCaptureSearchHit(hit: AcademicPaperHit) {
    const key = hit.externalId || hit.doi || hit.title;
    setCapturingHitId(key);
    try {
      const urlOrTitle = hit.doi
        ? `https://doi.org/${hit.doi.replace(/^https?:\/\/doi\.org\//i, "")}`
        : hit.url || hit.title;
      const created = await scholarCapturePaper({
        urlOrTitle,
        whyRead: `多源检索收录 (${PAPER_SOURCE_LABELS[hit.source] ?? hit.source})`,
      });
      setPapers((prev) => [created, ...prev.filter((p) => p.id !== created.id)]);
      toast.success(`已收录到论文清单：「${created.title.slice(0, 28)}」`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err), "收录失败");
    } finally {
      setCapturingHitId(null);
    }
  }

  async function handleResolveOaPdf(paper: ScholarPaper) {
    if (!isTauriRuntime()) {
      toast.warning("请在桌面端运行 OA PDF 瀑布流解析");
      return;
    }
    setResolvingOa(true);
    setOaError(null);
    setDownloadResult(null);
    try {
      const res = await academicResolveOaPdf({
        doi: paper.doi?.trim() || undefined,
        pmid: inferPmidFromPaper(paper, previewMeta),
        pmcid: previewMeta?.pmcid?.trim() || undefined,
        arxivId: inferArxivIdFromPaper(paper, previewMeta),
        title: paper.title?.trim() || undefined,
      });
      setOaResult(res);
      if (res.resolved && res.bestUrl) {
        toast.success(
          `已解析 OA PDF（${OA_SOURCE_LABELS[res.source || ""] ?? res.source ?? "OA"}）`,
        );
      } else {
        toast.info(res.message || "未找到公开获取 (OA) PDF 链接");
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setOaError(msg);
      toast.error(msg, "解析 OA PDF 失败");
    } finally {
      setResolvingOa(false);
    }
  }

  async function handleDownloadOaPdf(paper: ScholarPaper, explicitUrl?: string) {
    if (!isTauriRuntime()) return;
    const chosenDir = await pickDirectory();
    if (!chosenDir) return;
    setDownloadingOa(true);
    setOaError(null);
    try {
      const res = await academicDownloadOaPdf({
        pdfUrl: explicitUrl || oaResult?.bestUrl || paper.pdfUrl || undefined,
        doi: paper.doi?.trim() || undefined,
        pmid: inferPmidFromPaper(paper, previewMeta),
        pmcid: oaResult?.pmcid || previewMeta?.pmcid || undefined,
        arxivId: inferArxivIdFromPaper(paper, previewMeta),
        title: paper.title?.trim() || undefined,
        destDir: chosenDir,
      });
      setDownloadResult(res);
      toast.success(`已校验并保存 PDF：${res.filename}（${formatBytesCompact(res.bytesWritten)}）`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setOaError(msg);
      toast.error(msg, "下载 OA PDF 失败");
    } finally {
      setDownloadingOa(false);
    }
  }

  async function handleExportCitation(paper: ScholarPaper, format: CitationFormat) {
    if (!isTauriRuntime()) {
      toast.warning("请在桌面端运行引用导出");
      return;
    }
    setCitationMenuOpen(false);
    setExportingCitation(true);
    setCitationError(null);
    setCopiedCitation(false);
    try {
      const res = await academicExportCitation({
        format,
        title: paper.title,
        authors: paper.authors,
        venue: paper.venue,
        year: paper.year,
        publishedDate: paper.publishedDate,
        doi: paper.doi,
        pmid: inferPmidFromPaper(paper, previewMeta) || "",
        arxivId: inferArxivIdFromPaper(paper, previewMeta) || "",
        url: paper.url,
        abstractText: paper.abstractText,
        preferOnlineCsl: format === "apa" || format === "nature" || format === "ieee",
      });
      setCitationResult(res);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setCitationError(msg);
      toast.error(msg, "导出引用失败");
    } finally {
      setExportingCitation(false);
    }
  }

  async function handleCopyCitation() {
    if (!citationResult?.content) return;
    try {
      await navigator.clipboard.writeText(citationResult.content);
      setCopiedCitation(true);
      toast.success(`已复制 ${citationResult.format.toUpperCase()} 引用`);
      window.setTimeout(() => setCopiedCitation(false), 2000);
    } catch {
      toast.error("复制到剪贴板失败");
    }
  }

  const lastSyncedLabel = useMemo(() => {
    const latest = patrolRuns[0]?.startedAt || scholars.find((s) => s.lastSyncedAt)?.lastSyncedAt;
    if (!latest) return "尚未同步";
    return latest.slice(0, 10);
  }, [patrolRuns, scholars]);

  const monthLabels = useMemo(() => months.map((m) => m.label), [months]);

  return (
    <div className="flex h-full flex-col overflow-hidden bg-[var(--bg-canvas)] text-[var(--text-primary)]">
      {/* Top Header Strip (Ref 1) */}
      <header className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-6 py-3.5">
        <div className="flex flex-wrap items-center gap-4">
          <h1 className="text-lg font-bold tracking-tight text-[var(--text-primary)]">追踪</h1>
          <nav className="flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-0.5 text-xs">
            {(
              [
                { id: "overview", label: "学者动态" },
                { id: "analytics", label: "动态分析" },
                { id: "papers", label: "论文清单", count: filteredPapers.length },
                { id: "search", label: "多源文献检索" },
                { id: "patrols", label: "巡检记录", count: patrolRuns.length },
              ] as Array<{ id: ScholarSubTab; label: string; count?: number }>
            ).map((item) => {
              const active = subTab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  data-ripple="true"
                  onClick={() => setSubTab(item.id)}
                  className={`relative rounded-md px-3 py-1.5 font-medium transition-colors ${
                    active
                      ? "text-[var(--text-primary)]"
                      : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  {active && (
                    <motion.span
                      layoutId="scholars-subtab"
                      transition={ORION_SPRING_PILL}
                      className="pointer-events-none absolute inset-0 rounded-md bg-[var(--bg-elevated)] shadow-xs"
                    />
                  )}
                  <span className="relative z-10 inline-flex items-center gap-1">
                    {item.label}
                    {item.count !== undefined && (
                      <span className="tabular-nums opacity-80">
                        (<AnimatedNumber value={item.count} />)
                      </span>
                    )}
                  </span>
                </button>
              );
            })}
          </nav>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            data-ripple="true"
            disabled={syncingOpenAlex}
            onClick={() => void handleSyncOpenAlex()}
            className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 text-xs font-medium text-[var(--text-primary)] transition-colors hover:border-[var(--border-strong)] hover:bg-[var(--bg-hover)] disabled:opacity-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${syncingOpenAlex ? "animate-spin text-[var(--accent)]" : ""}`} />
            {syncingOpenAlex ? "同步中 (PubMed + OA)..." : "同步数据 (PubMed + OA)"}
          </button>

          <button
            type="button"
            data-ripple="true"
            onClick={() => setPatrolDrawerOpen(true)}
            className="orion-btn-primary h-8 px-3.5 text-xs font-semibold shadow-xs"
          >
            <Radar className="h-3.5 w-3.5" />
            AI 深度巡检
          </button>
        </div>
      </header>

      {/* Main Scrollable Content */}
      <div className="flex-1 overflow-y-auto px-6 py-5">
        <div className="mx-auto max-w-[1440px] space-y-5">
          {/* Status Notifications */}
          {errorBanner && (
            <div className="flex items-center justify-between gap-2 rounded-xl border border-red-500/35 bg-red-500/10 px-4 py-2.5 text-xs text-[var(--danger,#ef4444)]">
              <span className="flex items-center gap-2">
                <AlertCircle className="h-4 w-4 shrink-0" />
                {errorBanner}
              </span>
              <button
                type="button"
                onClick={() => setErrorBanner(null)}
                className="rounded p-1 hover:bg-red-500/15"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          )}

          {toastMsg && (
            <div className="flex items-center justify-between gap-2 rounded-xl border border-emerald-500/35 bg-emerald-500/10 px-4 py-2 text-xs text-[var(--emerald,#10b981)]">
              <span className="flex items-center gap-1.5">
                <Check className="h-3.5 w-3.5" />
                {toastMsg}
              </span>
              <button
                type="button"
                onClick={() => onNavigate("ideas")}
                className="font-medium underline-offset-2 hover:underline"
              >
                查看想法库
              </button>
            </div>
          )}

          {/* Quick Capture Bar */}
          <form
            onSubmit={(e) => void handleQuickCapture(e)}
            className="flex flex-col gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2 shadow-xs md:flex-row md:items-center"
          >
            <div className="flex flex-1 items-center gap-2.5 px-2.5">
              <Inbox className="h-4 w-4 shrink-0 text-[var(--text-muted)]" />
              <input
                type="text"
                value={captureInput}
                onChange={(e) => setCaptureInput(e.target.value)}
                placeholder="粘贴 PMID / DOI / arXiv 链接或论文标题"
                className="h-8 w-full bg-transparent text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none"
              />
            </div>
            <div className="hidden h-5 w-px bg-[var(--border-subtle)] md:block" />
            <div className="flex flex-1 items-center gap-2 px-2.5 md:max-w-md">
              <input
                type="text"
                value={captureWhy}
                onChange={(e) => setCaptureWhy(e.target.value)}
                placeholder="阅读备注（可选）"
                className="h-8 w-full bg-transparent text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none"
              />
            </div>
            <button
              type="submit"
              disabled={capturing || !captureInput.trim()}
              className="inline-flex h-8 shrink-0 items-center justify-center gap-1.5 rounded-lg bg-[var(--accent)] px-4 text-xs font-semibold text-white transition-opacity hover:opacity-90 disabled:opacity-45"
            >
              {capturing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
              进收件箱
            </button>
          </form>

          {/* 5 KPI Summary Cards */}
          {subTab !== "patrols" && subTab !== "search" && (
            <StaggerGrid className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
              {/* Card 1: Tracked Scholars */}
              <StaggerItem>
                <button
                  type="button"
                  data-ripple="true"
                  onClick={() => openManageModal("standard")}
                  className="orion-card-hover flex h-full w-full flex-col rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 text-left"
                >
                  <span className="text-2xl font-bold tabular-nums tracking-tight text-[var(--text-primary)]">
                    <AnimatedNumber value={kpi.scholarTotal} />
                  </span>
                  <span className="mt-1 text-xs font-medium text-[var(--text-secondary)]">
                    追踪的学者
                  </span>
                  <span className="mt-1.5 text-[11px] text-[var(--text-muted)]">
                    <AnimatedNumber value={kpi.activeCount} /> 位活跃
                  </span>
                </button>
              </StaggerItem>

              {/* Card 2: 30d */}
              <StaggerItem>
                <button
                  type="button"
                  data-ripple="true"
                  onClick={() => {
                    setTimeWindow("30d");
                    setRelevantOnly(false);
                  }}
                  className={`orion-card-hover flex h-full w-full flex-col rounded-xl border p-4 text-left ${
                    timeWindow === "30d" && !relevantOnly
                      ? "border-[var(--accent)] bg-[var(--bg-surface)] ring-1 ring-[var(--accent)]/40"
                      : "border-[var(--border-subtle)] bg-[var(--bg-surface)]"
                  }`}
                >
                  <span className="text-2xl font-bold tabular-nums tracking-tight text-[var(--text-primary)]">
                    <AnimatedNumber value={kpi.count30} />
                  </span>
                  <span className="mt-1 text-xs font-medium text-[var(--text-secondary)]">
                    近 30 天新论文
                  </span>
                  <span className="mt-1.5 text-[11px] text-[var(--text-muted)]">
                    未读 <AnimatedNumber value={kpi.unreadTotal} /> 篇
                  </span>
                </button>
              </StaggerItem>

              {/* Card 3: 90d */}
              <StaggerItem>
                <button
                  type="button"
                  data-ripple="true"
                  onClick={() => {
                    setTimeWindow("90d");
                    setRelevantOnly(false);
                  }}
                  className={`orion-card-hover flex h-full w-full flex-col rounded-xl border p-4 text-left ${
                    timeWindow === "90d" && !relevantOnly
                      ? "border-[var(--accent)] bg-[var(--bg-surface)] ring-1 ring-[var(--accent)]/40"
                      : "border-[var(--border-subtle)] bg-[var(--bg-surface)]"
                  }`}
                >
                  <span className="text-2xl font-bold tabular-nums tracking-tight text-[var(--text-primary)]">
                    <AnimatedNumber value={kpi.count90} />
                  </span>
                  <span className="mt-1 text-xs font-medium text-[var(--text-secondary)]">
                    近 90 天
                  </span>
                  <span className="mt-1.5 text-[11px] text-[var(--text-muted)]">
                    <AnimatedNumber value={kpi.activeScholars90Count} /> 位学者有产出
                  </span>
                </button>
              </StaggerItem>

              {/* Card 4: 1 year */}
              <StaggerItem>
                <button
                  type="button"
                  data-ripple="true"
                  onClick={() => {
                    setTimeWindow("1y");
                    setRelevantOnly(false);
                  }}
                  className={`orion-card-hover flex h-full w-full flex-col rounded-xl border p-4 text-left ${
                    timeWindow === "1y" && !relevantOnly
                      ? "border-[var(--accent)] bg-[var(--bg-surface)] ring-1 ring-[var(--accent)]/40"
                      : "border-[var(--border-subtle)] bg-[var(--bg-surface)]"
                  }`}
                >
                  <span className="text-2xl font-bold tabular-nums tracking-tight text-[var(--text-primary)]">
                    <AnimatedNumber value={kpi.count1y} />
                  </span>
                  <span className="mt-1 text-xs font-medium text-[var(--text-secondary)]">
                    近一年
                  </span>
                  <span className="mt-1.5 text-[11px] text-[var(--text-muted)]">
                    PubMed/OA {lastSyncedLabel}
                  </span>
                </button>
              </StaggerItem>

              {/* Card 5: Hits my topics */}
              <StaggerItem>
                <button
                  type="button"
                  data-ripple="true"
                  onClick={() => {
                    setRelevantOnly((prev) => !prev);
                  }}
                  className={`orion-card-hover flex h-full w-full flex-col rounded-xl border p-4 text-left ${
                    relevantOnly
                      ? "border-orange-500 bg-[var(--bg-surface)] ring-1 ring-orange-500/40"
                      : "border-[var(--border-subtle)] bg-[var(--bg-surface)]"
                  }`}
                >
                  <div className="flex items-baseline gap-1">
                    <span className="text-2xl font-bold tabular-nums tracking-tight text-[var(--text-primary)]">
                      <AnimatedNumber value={kpi.hitsCount} />
                    </span>
                    <span className="text-xs text-[var(--text-muted)]">篇</span>
                  </div>
                  <span className="mt-1 text-xs font-medium text-[var(--text-secondary)]">
                    触及我的课题
                  </span>
                  <span className="mt-1.5 truncate text-[11px] text-[var(--text-muted)]">
                    近 90 天 <AnimatedNumber value={kpi.hits90Count} /> 篇 ·{" "}
                    {topics.slice(0, 2).map((t) => t.name).join(" / ") || "配置主题"}
                  </span>
                </button>
              </StaggerItem>
            </StaggerGrid>
          )}

          {/* LOADING STATE */}
          {loading ? (
            <div className="flex h-52 items-center justify-center gap-2 text-xs text-[var(--text-muted)]">
              <Loader2 className="h-4 w-4 animate-spin text-[var(--accent)]" />
              正在加载追踪数据...
            </div>
          ) : null}

          {/* SUBTAB 1: OVERVIEW (Top Scholars Grid + Analytics + Papers) */}
          {!loading && subTab === "overview" && (
            <>
              {/* Top Scholars Section */}
              <section className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h2 className="text-sm font-semibold text-[var(--text-primary)]">
                    领域 Top {scholars.length} 学者
                  </h2>
                  <div className="flex flex-wrap items-center gap-2.5 text-xs">
                    {selectedScholarId && (
                      <button
                        type="button"
                        onClick={() => setSelectedScholarId(null)}
                        className="text-[var(--amber,#f97316)] hover:underline"
                      >
                        清除学者筛选
                      </button>
                    )}
                    {(missingAvatarScholars.length > 0 || backfillingAvatars) && (
                      <button
                        type="button"
                        disabled={Boolean(backfillingAvatars)}
                        onClick={() => void handleBackfillAvatars()}
                        className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-xs text-[var(--text-secondary)] transition-colors hover:border-[var(--accent)] hover:text-[var(--text-primary)] disabled:opacity-60"
                      >
                        {backfillingAvatars ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--accent)]" />
                        ) : (
                          <Camera className="h-3.5 w-3.5 text-[var(--accent)]" />
                        )}
                        {backfillingAvatars
                          ? `补全中 (${backfillingAvatars.done}/${backfillingAvatars.total})`
                          : `补全头像 (${missingAvatarScholars.length})`}
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => void handleSyncOpenAlex()}
                      className="text-[var(--accent)] hover:underline"
                    >
                      刷新数据
                    </button>
                    <button
                      type="button"
                      data-ripple="true"
                      onClick={() => openManageModal("ai")}
                      className="inline-flex items-center gap-1 rounded-md border border-[var(--accent)]/40 bg-[var(--accent-soft)] px-2.5 py-1 text-xs font-medium text-[var(--accent)] transition-colors hover:bg-[var(--accent)] hover:text-white"
                    >
                      <Sparkles className="h-3.5 w-3.5" />
                      AI 搜学者
                    </button>
                    <button
                      type="button"
                      onClick={() => openManageModal("standard")}
                      className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-xs font-medium text-[var(--text-primary)] hover:border-[var(--accent)]"
                    >
                      <Settings2 className="h-3.5 w-3.5 text-[var(--accent)]" />
                      管理学者
                    </button>
                  </div>
                </div>

                {scholarCards.length === 0 ? (
                  <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-[var(--border-subtle)] bg-[var(--bg-surface)] py-12 text-center">
                    <p className="text-sm font-medium text-[var(--text-primary)]">
                      尚未添加追踪学者
                    </p>
                    <div className="mt-4 flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => openManageModal("ai")}
                        className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent)] px-4 py-2 text-xs font-medium text-white"
                      >
                        <Sparkles className="h-3.5 w-3.5" />
                        AI 搜学者
                      </button>
                      <button
                        type="button"
                        onClick={() => openManageModal("standard")}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3.5 py-2 text-xs font-medium text-[var(--text-primary)]"
                      >
                        <Plus className="h-3.5 w-3.5" />
                        手动添加
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2 lg:grid-cols-4">
                    {scholarCards.map(({ scholar, rank, stats }) => {
                      const active = selectedScholarId === scholar.id;
                      return (
                        <div
                          key={scholar.id}
                          onClick={() =>
                            setSelectedScholarId(active ? null : scholar.id)
                          }
                          className={`group cursor-pointer rounded-xl border p-4 transition-all ${
                            active
                              ? "border-[var(--accent)] bg-[var(--bg-surface)] ring-1 ring-[var(--accent)]/40"
                              : "border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:border-[var(--border-strong)]"
                          }`}
                        >
                          {/* Top row: Real Avatar + Name/Affiliation + #Rank */}
                          <div className="flex items-start gap-3">
                            <div className="relative shrink-0">
                              {(() => {
                                const isAvatarBusy =
                                  refreshingAvatarId === scholar.id ||
                                  backfillingScholarIds.has(scholar.id);
                                const hasAvatar = Boolean(scholar.avatarUrl?.trim());
                                return (
                                  <>
                                    <ScholarAvatar
                                      name={scholar.name}
                                      avatarUrl={scholar.avatarUrl}
                                      rankIndex={rank - 1}
                                      cacheBust={avatarBustMap[scholar.id]}
                                      loading={isAvatarBusy}
                                      size="md"
                                    />
                                    <button
                                      type="button"
                                      disabled={isAvatarBusy || Boolean(refreshingAvatarId)}
                                      onClick={(e) => void handleRefreshScholarAvatar(e, scholar)}
                                      title="重新匹配头像"
                                      className={`absolute -right-1 -bottom-1 flex h-4.5 w-4.5 items-center justify-center rounded-full border border-[var(--border-strong)] bg-[var(--bg-surface)] text-[var(--text-muted)] shadow-xs transition-opacity hover:border-[var(--accent)] hover:text-[var(--accent)] ${
                                        isAvatarBusy
                                          ? "pointer-events-none opacity-0"
                                          : "opacity-0 group-hover:opacity-100"
                                      }`}
                                    >
                                      <Camera className="h-2.5 w-2.5" />
                                    </button>
                                    {hasAvatar && !isAvatarBusy && (
                                      <button
                                        type="button"
                                        onClick={(e) => void handleClearScholarAvatar(e, scholar)}
                                        title="清除头像（恢复字母头像）"
                                        className="absolute -top-1 -right-1 flex h-4 w-4 items-center justify-center rounded-full border border-[var(--border-strong)] bg-[var(--bg-surface)] text-[var(--text-muted)] opacity-0 shadow-xs transition-opacity group-hover:opacity-100 hover:border-red-500/60 hover:text-[var(--danger,#ef4444)]"
                                      >
                                        <X className="h-2.5 w-2.5" />
                                      </button>
                                    )}
                                  </>
                                );
                              })()}
                            </div>
                            <div className="min-w-0 flex-1">
                              <div className="flex items-center justify-between gap-1">
                                <span className="truncate text-sm font-semibold text-[var(--text-primary)] group-hover:text-[var(--accent)]">
                                  {scholar.name}
                                </span>
                                <span className="shrink-0 font-mono text-[11px] text-[var(--text-muted)]">
                                  #{rank}
                                </span>
                              </div>
                              <div className="mt-0.5 truncate text-[11px] text-[var(--text-secondary)]">
                                {scholar.affiliation || "独立研究员"}
                              </div>
                              <div className="truncate text-[11px] text-[var(--text-muted)]">
                                {scholar.researchFocus || scholar.tags.slice(0, 2).join(" · ") || "科研前沿"}
                              </div>
                            </div>
                          </div>

                          {/* 3 KPI Columns */}
                          <div className="mt-3.5 grid grid-cols-3 gap-2">
                            <div>
                              <div className="text-base font-bold tabular-nums text-[var(--text-primary)]">
                                <AnimatedNumber
                                  value={scholar.citationsCount}
                                  format={formatNumberCompact}
                                />
                              </div>
                              <div className="text-[10px] text-[var(--text-muted)]">被引</div>
                            </div>
                            <div>
                              <div className="text-base font-bold tabular-nums text-[var(--text-primary)]">
                                <AnimatedNumber value={scholar.hIndex} />
                              </div>
                              <div className="text-[10px] text-[var(--text-muted)]">h-index</div>
                            </div>
                            <div>
                              <div className="text-base font-bold tabular-nums text-[var(--text-primary)]">
                                <AnimatedNumber value={scholar.worksCount} />
                              </div>
                              <div className="text-[10px] text-[var(--text-muted)]">论文数</div>
                            </div>
                          </div>

                          {/* Mini Sparkline Row */}
                          <div className="mt-2.5 flex items-center gap-2">
                            <div className="flex-1">
                              <ScholarSparkline
                                data={stats.series}
                                labels={monthLabels}
                                theme={theme}
                              />
                            </div>
                            <span className="shrink-0 text-[11px] tabular-nums text-[var(--text-muted)]">
                              近1年 <strong className="text-[var(--text-primary)]"><AnimatedNumber value={stats.series.reduce((a, b) => a + b, 0)} /></strong> 篇
                            </span>
                          </div>

                          {/* Bottom Pill Row */}
                          <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
                            {scholar.pubmedQuery && (
                              <span className="rounded-md border border-emerald-500/35 bg-emerald-500/12 px-1.5 py-0.5 text-[10px] font-medium text-[var(--emerald,#10b981)]">
                                PubMed
                              </span>
                            )}
                            {stats.relevantCount > 0 && (
                              <span className="inline-flex items-center gap-1 rounded-md border border-orange-500/30 bg-orange-500/10 px-2 py-0.5 text-[10px] font-medium text-[var(--amber,#f97316)]">
                                <span className="h-1.5 w-1.5 rounded-full bg-[#f97316]" />
                                相关 {stats.relevantCount}
                              </span>
                            )}
                            {stats.count30d > 0 && (
                              <span className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 py-0.5 text-[10px] tabular-nums text-[var(--text-secondary)]">
                                30天 {stats.count30d} 篇
                              </span>
                            )}
                            {scholar.tags.slice(0, 2).map((tag) => (
                              <span
                                key={tag}
                                className="max-w-[96px] truncate rounded-md border border-emerald-500/25 bg-emerald-500/10 px-2 py-0.5 text-[10px] text-[var(--emerald,#10b981)]"
                              >
                                {tag}
                              </span>
                            ))}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </section>

              {/* Analytics Section (Ref 2) */}
              <ScholarAnalytics
                scholars={scholars}
                papers={papers}
                topics={topics}
                theme={theme}
                timeWindow={timeWindow}
                onTimeWindowChange={setTimeWindow}
                selectedScholarId={selectedScholarId}
                onSelectScholarId={setSelectedScholarId}
                selectedTopic={selectedTopic}
                onSelectTopic={setSelectedTopic}
                selectedMonthKey={selectedMonthKey}
                onSelectMonthKey={setSelectedMonthKey}
                relevantOnly={relevantOnly}
                onRelevantOnlyChange={setRelevantOnly}
                onInspectPaper={openTrackedPreview}
                filteredCount={filteredPapers.length}
              />

              {/* Paper Cards Grid */}
              <PaperListSection
                papers={filteredPapers}
                searchQuery={searchQuery}
                onSearchQueryChange={setSearchQuery}
                unreadOnly={unreadOnly}
                onUnreadOnlyChange={setUnreadOnly}
                starredOnly={starredOnly}
                onStarredOnlyChange={setStarredOnly}
                onPreview={openTrackedPreview}
                onToggleStar={(p) => void handleToggleStar(p)}
                onToggleRead={(p) => void handleToggleRead(p)}
                onSaveAsIdea={(p) => void handleSaveAsIdea(p)}
                savingIdeaId={savingIdeaId}
                savedIdeaIds={savedIdeaIds}
                selectedIds={selectedPaperIds}
                selectionMode={selectionMode}
                onToggleSelectionMode={() => {
                  if (selectionMode) {
                    handleClearSelection();
                  } else {
                    setSelectionMode(true);
                  }
                }}
                onToggleSelect={handleToggleSelectPaper}
                onSelectAll={handleSelectAllFiltered}
                onSelectUnread={handleSelectUnreadFiltered}
                allSelected={allFilteredSelected}
                unreadFilteredCount={unreadFilteredIds.length}
                scholarAvatarById={scholarAvatarLookup.byId}
                scholarAvatarByName={scholarAvatarLookup.byName}
                avatarBustMap={avatarBustMap}
              />
            </>
          )}

          {/* SUBTAB 2: ANALYTICS ONLY */}
          {!loading && subTab === "analytics" && (
            <ScholarAnalytics
              scholars={scholars}
              papers={papers}
              topics={topics}
              theme={theme}
              timeWindow={timeWindow}
              onTimeWindowChange={setTimeWindow}
              selectedScholarId={selectedScholarId}
              onSelectScholarId={setSelectedScholarId}
              selectedTopic={selectedTopic}
              onSelectTopic={setSelectedTopic}
              selectedMonthKey={selectedMonthKey}
              onSelectMonthKey={setSelectedMonthKey}
              relevantOnly={relevantOnly}
              onRelevantOnlyChange={setRelevantOnly}
              onInspectPaper={openTrackedPreview}
              filteredCount={filteredPapers.length}
            />
          )}

          {/* SUBTAB 3: PAPERS ONLY */}
          {!loading && subTab === "papers" && (
            <PaperListSection
              papers={filteredPapers}
              searchQuery={searchQuery}
              onSearchQueryChange={setSearchQuery}
              unreadOnly={unreadOnly}
              onUnreadOnlyChange={setUnreadOnly}
              starredOnly={starredOnly}
              onStarredOnlyChange={setStarredOnly}
              onPreview={openTrackedPreview}
              onToggleStar={(p) => void handleToggleStar(p)}
              onToggleRead={(p) => void handleToggleRead(p)}
              onSaveAsIdea={(p) => void handleSaveAsIdea(p)}
              savingIdeaId={savingIdeaId}
              savedIdeaIds={savedIdeaIds}
              selectedIds={selectedPaperIds}
              selectionMode={selectionMode}
              onToggleSelectionMode={() => {
                if (selectionMode) {
                  handleClearSelection();
                } else {
                  setSelectionMode(true);
                }
              }}
              onToggleSelect={handleToggleSelectPaper}
              onSelectAll={handleSelectAllFiltered}
              onSelectUnread={handleSelectUnreadFiltered}
              allSelected={allFilteredSelected}
              unreadFilteredCount={unreadFilteredIds.length}
              scholarAvatarById={scholarAvatarLookup.byId}
              scholarAvatarByName={scholarAvatarLookup.byName}
              avatarBustMap={avatarBustMap}
            />
          )}

          {/* SUBTAB 4: BUILT-IN MULTI-SOURCE ACADEMIC SEARCH */}
          {!loading && subTab === "search" && (
            <section className="space-y-4">
              <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 space-y-3.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h2 className="flex items-center gap-2 text-sm font-semibold text-[var(--text-primary)]">
                    <Globe className="h-4 w-4 text-[var(--accent)]" />
                    多源文献检索
                  </h2>
                </div>

                {/* Search Form */}
                <form
                  onSubmit={(e) => void handleLiveAcademicSearch(e)}
                  className="flex flex-col gap-2 sm:flex-row"
                >
                  <div className="relative flex-1">
                    <Search className="pointer-events-none absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2 text-[var(--text-muted)]" />
                    <input
                      type="text"
                      value={liveQuery}
                      onChange={(e) => setLiveQuery(e.target.value)}
                      placeholder="输入中英文关键词、方法名、DOI 或论文标题，如 single-cell foundation model / CRISPR base editing..."
                      className="h-9 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] pr-3 pl-9 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none focus:border-[var(--accent)]"
                    />
                  </div>
                  <button
                    type="submit"
                    disabled={liveSearching || !liveQuery.trim()}
                    className="inline-flex h-9 shrink-0 items-center justify-center gap-1.5 rounded-lg bg-[var(--accent)] px-5 text-xs font-semibold text-white hover:opacity-90 disabled:opacity-45"
                  >
                    {liveSearching ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Search className="h-3.5 w-3.5" />
                    )}
                    多源检索
                  </button>
                </form>

                {/* Domain Selector & Sort Selector */}
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="flex flex-wrap items-center gap-1.5 text-xs">
                    <span className="text-[11px] text-[var(--text-muted)]">检索领域:</span>
                    <div className="inline-flex rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-0.5">
                      {ACADEMIC_DOMAINS.map((d) => {
                        const active = liveDomain === d.value;
                        return (
                          <button
                            key={d.value}
                            type="button"
                            data-ripple="true"
                            onClick={() => setLiveDomain(d.value)}
                            className={`relative rounded-md px-2.5 py-1 text-[11.5px] font-medium transition-colors ${
                              active
                                ? "text-white"
                                : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                            }`}
                          >
                            {active && (
                              <motion.span
                                layoutId="live-search-domain"
                                transition={ORION_SPRING_PILL}
                                className="pointer-events-none absolute inset-0 rounded-md bg-[var(--accent)]"
                              />
                            )}
                            <span className="relative z-10">{d.label}</span>
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5 text-xs">
                    <span className="text-[11px] text-[var(--text-muted)]">排序方式:</span>
                    <div className="inline-flex rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-0.5">
                      {ACADEMIC_SORTS.map((s) => {
                        const active = liveSort === s.value;
                        return (
                          <button
                            key={s.value}
                            type="button"
                            data-ripple="true"
                            onClick={() => setLiveSort(s.value)}
                            className={`relative rounded-md px-2.5 py-1 text-[11.5px] font-medium transition-colors ${
                              active
                                ? "text-[var(--text-primary)]"
                                : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                            }`}
                          >
                            {active && (
                              <motion.span
                                layoutId="live-search-sort"
                                transition={ORION_SPRING_PILL}
                                className="pointer-events-none absolute inset-0 rounded-md bg-[var(--bg-elevated)] shadow-xs"
                              />
                            )}
                            <span className="relative z-10">{s.label}</span>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                </div>

                {/* Optional Explicit Source Chips */}
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-[11px] text-[var(--text-muted)]">来源:</span>
                  {ACADEMIC_SOURCE_CHIPS.map((src) => {
                    const active = liveSources.includes(src.id);
                    return (
                      <button
                        key={src.id}
                        type="button"
                        onClick={() => toggleLiveSource(src.id)}
                        className={`rounded-md border px-2 py-0.5 text-[11px] font-medium transition-colors ${
                          active
                            ? "border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--accent)]"
                            : "border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[var(--text-secondary)] hover:border-[var(--border-strong)]"
                        }`}
                      >
                        {src.label}
                      </button>
                    );
                  })}
                  {liveSources.length > 0 && (
                    <button
                      type="button"
                      onClick={() => setLiveSources([])}
                      className="ml-1 text-[11px] text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:underline"
                    >
                      重置自动路由
                    </button>
                  )}
                </div>
              </div>

              {liveError && (
                <div className="flex items-center gap-2 rounded-xl border border-red-500/35 bg-red-500/10 px-4 py-2.5 text-xs text-[var(--danger,#ef4444)]">
                  <AlertCircle className="h-4 w-4 shrink-0" />
                  <span>{liveError}</span>
                </div>
              )}

              {liveResult && (
                <div className="space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[var(--text-muted)]">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span>
                        共返回 <strong className="text-[var(--text-primary)]"><AnimatedNumber value={liveResult.results.length} /></strong> 篇去重文献
                      </span>
                      <span>·</span>
                      <span>已查询:</span>
                      {liveResult.sourcesQueried.map((s) => (
                        <span
                          key={s}
                          className="rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-0.5 text-[10.5px] text-[var(--text-secondary)]"
                        >
                          {PAPER_SOURCE_LABELS[s] ?? s}
                        </span>
                      ))}
                    </div>
                    {liveResult.errors.length > 0 && (
                      <span className="text-[11px] text-[var(--amber,#f59e0b)]">
                        部分源限流/超时: {liveResult.errors.map((er) => er.source).join(", ")}
                      </span>
                    )}
                  </div>

                  {liveResult.results.length === 0 ? (
                    <div className="rounded-xl border border-dashed border-[var(--border-subtle)] bg-[var(--bg-surface)] py-12 text-center text-xs text-[var(--text-muted)]">
                      未检索到匹配论文，建议更换英文关键词或切换至「全领域」重试。
                    </div>
                  ) : (
                    <div className="space-y-2.5">
                      {liveResult.results.map((hit, idx) => {
                        const hitKey = hit.externalId || hit.doi || `${hit.source}-${idx}`;
                        const capturingThis = capturingHitId === (hit.externalId || hit.doi || hit.title);
                        return (
                          <div
                            key={hitKey}
                            className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 transition-colors hover:border-[var(--border-strong)]"
                          >
                            <div className="flex flex-wrap items-start justify-between gap-3">
                              <div className="min-w-0 flex-1">
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <span className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--text-secondary)]">
                                    {PAPER_SOURCE_LABELS[hit.source] ?? hit.source}
                                  </span>
                                  {hit.isPreprint && (
                                    <span className="rounded-md border border-purple-500/30 bg-purple-500/10 px-1.5 py-0.5 text-[10.5px] font-medium text-[var(--purple,#a855f7)]">
                                      [预印本]
                                    </span>
                                  )}
                                  {hit.isRetracted && (
                                    <span className="rounded-md border border-red-500/35 bg-red-500/10 px-1.5 py-0.5 text-[10.5px] font-semibold text-[var(--danger,#ef4444)]">
                                      [已撤稿]
                                    </span>
                                  )}
                                  {hit.venue && (
                                    <span className="max-w-[260px] truncate text-[11px] text-[var(--text-secondary)]">
                                      {hit.venue}
                                    </span>
                                  )}
                                  {(hit.publishedDate || hit.year) && (
                                    <span className="text-[11px] tabular-nums text-[var(--text-muted)]">
                                      · {hit.publishedDate || hit.year}
                                    </span>
                                  )}
                                  {hit.citationCount !== null && hit.citationCount > 0 && (
                                    <span className="rounded bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[10.5px] tabular-nums text-[var(--text-secondary)]">
                                      被引 <AnimatedNumber value={hit.citationCount} localeString />
                                    </span>
                                  )}
                                </div>

                                <button
                                  type="button"
                                  onClick={() => openSearchHitPreview(hit)}
                                  className="mt-1.5 text-left text-sm font-semibold leading-snug text-[var(--text-primary)] hover:text-[var(--accent)]"
                                >
                                  {hit.title}
                                </button>

                                {hit.authors.length > 0 && (
                                  <p className="mt-1 truncate text-xs text-[var(--text-muted)]">
                                    {hit.authors.slice(0, 6).join(", ")}
                                    {hit.authors.length > 6 ? " et al." : ""}
                                  </p>
                                )}

                                {hit.abstractText && (
                                  <p className="mt-1.5 line-clamp-2 text-xs leading-relaxed text-[var(--text-secondary)]">
                                    {hit.abstractText}
                                  </p>
                                )}
                              </div>

                              <div className="flex shrink-0 flex-wrap items-center gap-1.5 sm:flex-col sm:items-end">
                                <button
                                  type="button"
                                  onClick={() => openSearchHitPreview(hit)}
                                  className="inline-flex items-center gap-1 rounded-lg border border-[var(--accent)]/40 bg-[var(--accent-soft)] px-2.5 py-1.5 text-[11.5px] font-medium text-[var(--accent)] hover:bg-[var(--accent)] hover:text-white"
                                >
                                  <FileText className="h-3.5 w-3.5" />
                                  详情 / OA PDF / 引用
                                </button>
                                <div className="flex items-center gap-1.5">
                                  <button
                                    type="button"
                                    disabled={capturingThis}
                                    onClick={() => void handleCaptureSearchHit(hit)}
                                    className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-secondary)] hover:border-[var(--accent)] hover:text-[var(--text-primary)] disabled:opacity-50"
                                  >
                                    {capturingThis ? (
                                      <Loader2 className="h-3 w-3 animate-spin" />
                                    ) : (
                                      <Plus className="h-3 w-3" />
                                    )}
                                    收录
                                  </button>
                                  {(hit.url || hit.doi) && (
                                    <button
                                      type="button"
                                      onClick={() =>
                                        void openExternalUrl(
                                          hit.url || `https://doi.org/${hit.doi}`,
                                        )
                                      }
                                      title="打开论文主页"
                                      className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-1 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                                    >
                                      <ExternalLink className="h-3.5 w-3.5" />
                                    </button>
                                  )}
                                </div>
                              </div>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}
            </section>
          )}

          {/* SUBTAB 4: PATROL HISTORY */}
          {!loading && subTab === "patrols" && (
            <section className="space-y-3">
              <div className="flex items-center justify-between">
                <h2 className="text-sm font-semibold text-[var(--text-primary)]">
                  巡检与同步记录
                </h2>
                <button
                  type="button"
                  onClick={() => setPatrolDrawerOpen(true)}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent)] px-3.5 py-1.5 text-xs font-medium text-white"
                >
                  <Radar className="h-3.5 w-3.5" />
                  发起新巡检
                </button>
              </div>

              {patrolRuns.length === 0 ? (
                <div className="rounded-xl border border-dashed border-[var(--border-subtle)] bg-[var(--bg-surface)] py-14 text-center text-xs text-[var(--text-muted)]">
                  暂无巡检记录
                </div>
              ) : (
                <div className="space-y-2.5">
                  {patrolRuns.map((run) => {
                    const expanded = expandedPatrolId === run.id;
                    const statusBadge =
                      run.status === "completed"
                        ? "border-emerald-500/35 bg-emerald-500/10 text-[var(--emerald,#10b981)]"
                        : run.status === "running"
                          ? "border-blue-500/35 bg-blue-500/10 text-[var(--accent)]"
                          : "border-red-500/35 bg-red-500/10 text-[var(--danger,#ef4444)]";

                    return (
                      <div
                        key={run.id}
                        className="overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]"
                      >
                        <button
                          type="button"
                          onClick={() => setExpandedPatrolId(expanded ? null : run.id)}
                          className="flex w-full items-center justify-between gap-3 px-4 py-3 text-left transition-colors hover:bg-[var(--bg-hover)]"
                        >
                          <div className="flex flex-wrap items-center gap-2.5">
                            <span
                              className={`rounded-md border px-2 py-0.5 text-[11px] font-medium ${statusBadge}`}
                            >
                              {run.status === "completed"
                                ? "已完成"
                                : run.status === "running"
                                  ? "进行中"
                                  : run.status === "cancelled"
                                    ? "已取消"
                                    : "失败"}
                            </span>
                            <span className="rounded-md bg-[var(--bg-elevated)] px-2 py-0.5 text-[11px] font-medium text-[var(--text-secondary)]">
                              {run.mode === "native_rag"
                                ? "Native RAG 多源巡检"
                                : run.mode === "codex"
                                  ? "AI 深度巡检"
                                  : run.mode === "hybrid"
                                    ? "混合巡检"
                                    : "PubMed + OpenAlex 同步"}
                            </span>
                            <span className="text-xs font-medium text-[var(--text-primary)] tabular-nums">
                              检查 <AnimatedNumber value={run.scholarsChecked} /> 位学者 · 新增{" "}
                              <AnimatedNumber value={run.newPapersCount} /> 篇
                            </span>
                          </div>
                          <div className="flex items-center gap-2 text-xs text-[var(--text-muted)]">
                            <Clock className="h-3.5 w-3.5" />
                            <span className="tabular-nums">
                              {run.startedAt.replace("T", " ").slice(0, 16)}
                            </span>
                            {expanded ? (
                              <ChevronUp className="h-4 w-4" />
                            ) : (
                              <ChevronDown className="h-4 w-4" />
                            )}
                          </div>
                        </button>

                        <MotionCollapse open={expanded}>
                          <div className="border-t border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-5 py-4">
                            {run.errorMessage && (
                              <p className="mb-3 text-xs text-[var(--danger,#ef4444)]">
                                错误信息：{run.errorMessage}
                              </p>
                            )}
                            {run.summaryMarkdown ? (
                              <div
                                className="orion-markdown text-xs"
                                dangerouslySetInnerHTML={{
                                  __html: renderMarkdownHtml(run.summaryMarkdown),
                                }}
                              />
                            ) : (
                              <p className="text-xs text-[var(--text-muted)]">
                                本次同步无附加 Markdown 报告。
                              </p>
                            )}
                          </div>
                        </MotionCollapse>
                      </div>
                    );
                  })}
                </div>
              )}
            </section>
          )}
        </div>
      </div>

      {/* Paper Detail Preview Slide-Over Drawer */}
      <SpringDrawer
        open={Boolean(previewPaper)}
        onClose={() => setPreviewPaper(null)}
        panelClassName="flex h-full w-full max-w-xl flex-col border-l border-[var(--border-strong)] bg-[var(--bg-surface)] shadow-2xl"
      >
        {drawerPaper && (
          <>
            <div className="flex items-start justify-between gap-3 border-b border-[var(--border-subtle)] px-5 py-4">
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="rounded-md bg-[var(--accent)] px-2 py-0.5 text-xs font-bold text-white">
                    {getPaperGrade(drawerPaper.relevanceScore)} 级 ·{" "}
                    <AnimatedNumber value={Math.round(drawerPaper.relevanceScore)} /> 分
                  </span>
                  <span className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 py-0.5 text-[11px] font-medium text-[var(--text-secondary)]">
                    {PAPER_SOURCE_LABELS[(drawerPaper.source || "").toLowerCase()] ??
                      drawerPaper.source ??
                      "OpenAlex"}
                  </span>
                  {detectPreprintPaper(drawerPaper, previewMeta) && (
                    <span className="rounded-md border border-purple-500/30 bg-purple-500/10 px-2 py-0.5 text-[11px] font-medium text-[var(--purple,#a855f7)]">
                      [预印本]
                    </span>
                  )}
                  {detectRetractedPaper(drawerPaper, previewMeta) && (
                    <span className="rounded-md border border-red-500/35 bg-red-500/10 px-2 py-0.5 text-[11px] font-semibold text-[var(--danger,#ef4444)]">
                      [已撤稿]
                    </span>
                  )}
                  <span className="text-xs text-[var(--text-muted)]">
                    {formatRelativeDateZh(drawerPaper.publishedDate, drawerPaper.createdAt)}
                  </span>
                </div>
                {(drawerPaper.venue || drawerPaper.journalMetrics) && (
                  <JournalBadges
                    venue={drawerPaper.venue}
                    metrics={drawerPaper.journalMetrics}
                    variant="drawer"
                    className="mt-2"
                  />
                )}
                <h2 className="mt-2 text-base font-bold leading-snug text-[var(--text-primary)]">
                  {drawerPaper.title}
                </h2>
                <p className="mt-1 text-xs text-[var(--text-muted)]">
                  {drawerPaper.authors.join(", ") || drawerPaper.scholarName || "未知作者"}
                </p>
              </div>
              <button
                type="button"
                data-ripple="true"
                onClick={() => setPreviewPaper(null)}
                className="rounded-lg p-1.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="flex-1 space-y-4 overflow-y-auto px-5 py-4">
              {drawerPaper.matchedTopics.length > 0 && (
                <div className="flex flex-wrap gap-1.5">
                  {drawerPaper.matchedTopics.map((t) => (
                    <span
                      key={t}
                      className="inline-flex items-center gap-1 rounded-md border border-orange-500/35 bg-orange-500/10 px-2.5 py-0.5 text-xs text-[var(--amber,#f97316)]"
                    >
                      <span className="h-1.5 w-1.5 rounded-full bg-[#f97316]" />
                      {t}
                    </span>
                  ))}
                </div>
              )}

              {drawerPaper.keyTakeaway && (
                <div className="rounded-xl border border-orange-500/30 bg-orange-500/8 p-3.5">
                  <div className="mb-1 flex items-center gap-1.5 text-xs font-semibold text-[var(--amber,#f97316)]">
                    <Sparkles className="h-3.5 w-3.5" />
                    要点
                  </div>
                  <p className="text-xs leading-relaxed text-[var(--text-primary)]">
                    {drawerPaper.keyTakeaway}
                  </p>
                </div>
              )}

              {drawerPaper.aiSummary && (
                <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3.5">
                  <div className="mb-1.5 text-xs font-semibold text-[var(--text-primary)]">
                    速览
                  </div>
                  <div
                    className="orion-markdown text-xs"
                    dangerouslySetInnerHTML={{
                      __html: renderMarkdownHtml(drawerPaper.aiSummary),
                    }}
                  />
                </div>
              )}

              <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3.5">
                <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--text-primary)]">
                    <FileText className="h-3.5 w-3.5 text-[var(--accent)]" />
                    摘要
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <AiModelSelector
                      variant="inline"
                      align="right"
                      value={translateModel}
                      onChange={setTranslateModel}
                      disabled={translatingPaperId === drawerPaper.id}
                      placeholder="默认 GPT"
                    />
                    <button
                      type="button"
                      data-ripple="true"
                      disabled={
                        !drawerPaper.abstractText?.trim() ||
                        translatingPaperId === drawerPaper.id
                      }
                      onClick={() => void handleTranslateAbstract(drawerPaper)}
                      title={
                        drawerPaper.abstractText?.trim()
                          ? `使用 ${translateModel || "当前默认 GPT"} 翻译摘要为中文`
                          : "暂无原文摘要可翻译"
                      }
                      className="inline-flex h-7 items-center gap-1.5 rounded-lg border border-[var(--accent)]/40 bg-[var(--accent-soft)] px-2.5 text-[11.5px] font-medium text-[var(--accent)] transition-colors hover:bg-[var(--accent)] hover:text-white disabled:cursor-not-allowed disabled:opacity-45"
                    >
                      {translatingPaperId === drawerPaper.id ? (
                        <>
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          翻译中...
                        </>
                      ) : (
                        <>
                          <Languages className="h-3.5 w-3.5" />
                          {drawerPaper.abstractZh?.trim() ? "重新翻译" : "GPT 翻译中文"}
                        </>
                      )}
                    </button>
                  </div>
                </div>
                <p className="whitespace-pre-wrap text-xs leading-relaxed text-[var(--text-secondary)]">
                  {drawerPaper.abstractText || "暂无摘要数据，可点击下方链接访问原文页面。"}
                </p>
              </div>

              <MotionCollapse open={translateError?.paperId === drawerPaper.id}>
                <div className="flex items-start justify-between gap-2 rounded-xl border border-red-500/35 bg-red-500/10 px-3.5 py-2.5 text-xs text-[var(--danger,#ef4444)]">
                  <span className="flex items-start gap-2">
                    <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                    <span>摘要翻译失败：{translateError?.message}</span>
                  </span>
                  <button
                    type="button"
                    onClick={() => setTranslateError(null)}
                    className="rounded p-0.5 hover:bg-red-500/15"
                    aria-label="关闭错误提示"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
              </MotionCollapse>

              <MotionCollapse open={Boolean(drawerPaper.abstractZh?.trim())}>
                <div className="rounded-xl border border-[var(--accent)]/30 bg-[var(--accent-soft)]/45 p-3.5">
                  <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-1.5 text-xs font-semibold text-[var(--accent)]">
                      <Languages className="h-3.5 w-3.5" />
                      <span>中文摘要（GPT 翻译）</span>
                      {translatedMeta[drawerPaper.id] && (
                        <span className="rounded bg-[var(--bg-surface)] px-1.5 py-0.5 font-mono text-[10px] font-normal text-[var(--text-muted)]">
                          {translatedMeta[drawerPaper.id].model} ·{" "}
                          {(translatedMeta[drawerPaper.id].durationMs / 1000).toFixed(1)}s
                        </span>
                      )}
                    </div>
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        data-ripple="true"
                        onClick={() => void handleCopyTranslatedAbstract(drawerPaper)}
                        className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-[11px] font-medium text-[var(--text-secondary)] transition-colors hover:border-[var(--accent)] hover:text-[var(--text-primary)]"
                      >
                        {copiedZhPaperId === drawerPaper.id ? (
                          <>
                            <Check className="h-3 w-3 text-[var(--emerald,#10b981)]" />
                            已复制
                          </>
                        ) : (
                          <>
                            <Copy className="h-3 w-3" />
                            复制译文
                          </>
                        )}
                      </button>
                      <button
                        type="button"
                        data-ripple="true"
                        disabled={translatingPaperId === drawerPaper.id}
                        onClick={() => void handleTranslateAbstract(drawerPaper)}
                        className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-[11px] font-medium text-[var(--text-secondary)] transition-colors hover:border-[var(--accent)] hover:text-[var(--text-primary)] disabled:opacity-45"
                      >
                        <RefreshCw
                          className={`h-3 w-3 ${translatingPaperId === drawerPaper.id ? "animate-spin" : ""}`}
                        />
                        重新翻译
                      </button>
                    </div>
                  </div>
                  <p className="whitespace-pre-wrap text-xs leading-relaxed text-[var(--text-primary)]">
                    {drawerPaper.abstractZh}
                  </p>
                </div>
              </MotionCollapse>

              {/* External Links + Built-in OA PDF Resolver + Citation Export */}
              <div className="space-y-3">
                <div className="flex flex-wrap items-center gap-2">
                  {drawerPaper.url && (
                    <button
                      type="button"
                      data-ripple="true"
                      onClick={() => void openExternalUrl(drawerPaper.url)}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-1.5 text-xs text-[var(--text-primary)] hover:border-[var(--accent)]"
                    >
                      <ExternalLink className="h-3.5 w-3.5" />
                      打开论文主页
                    </button>
                  )}
                  {drawerPaper.doi && (
                    <button
                      type="button"
                      data-ripple="true"
                      onClick={() =>
                        void openExternalUrl(
                          drawerPaper.doi.startsWith("http")
                            ? drawerPaper.doi
                            : `https://doi.org/${drawerPaper.doi}`,
                        )
                      }
                      className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-1.5 text-xs text-[var(--text-primary)] hover:border-[var(--accent)]"
                    >
                      <BookOpen className="h-3.5 w-3.5" />
                      DOI: {drawerPaper.doi}
                    </button>
                  )}
                  {drawerPaper.pdfUrl && (
                    <button
                      type="button"
                      data-ripple="true"
                      onClick={() => void openExternalUrl(drawerPaper.pdfUrl)}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-1.5 text-xs text-[var(--text-primary)] hover:border-[var(--accent)]"
                    >
                      <FileText className="h-3.5 w-3.5" />
                      打开 PDF
                    </button>
                  )}

                  {/* Built-in Login-Free OA PDF Button */}
                  <button
                    type="button"
                    data-ripple="true"
                    disabled={resolvingOa}
                    onClick={() => void handleResolveOaPdf(drawerPaper)}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-500/40 bg-emerald-500/10 px-3 py-1.5 text-xs font-medium text-[var(--emerald,#10b981)] transition-colors hover:bg-emerald-500/20 disabled:opacity-50"
                  >
                    {resolvingOa ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <FileDown className="h-3.5 w-3.5" />
                    )}
                    {resolvingOa ? "解析 OA 源..." : "获取 OA PDF"}
                  </button>

                  {/* Built-in Citation Export Dropdown */}
                  <div ref={citationMenuRef} className="relative">
                    <button
                      type="button"
                      data-ripple="true"
                      disabled={exportingCitation}
                      onClick={() => setCitationMenuOpen((v) => !v)}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] hover:border-[var(--accent)] disabled:opacity-50"
                    >
                      {exportingCitation ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--accent)]" />
                      ) : (
                        <Quote className="h-3.5 w-3.5 text-[var(--accent)]" />
                      )}
                      导出引用
                      <ChevronDown
                        className={`h-3 w-3 opacity-70 transition-transform ${citationMenuOpen ? "rotate-180" : ""}`}
                      />
                    </button>

                    <MotionPopover
                      open={citationMenuOpen}
                      origin="bottom"
                      className="absolute right-0 bottom-full z-30 mb-1.5 w-36 overflow-hidden rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)] p-1 shadow-xl"
                    >
                      {CITATION_FORMATS.map((fmt) => (
                        <button
                          key={fmt.id}
                          type="button"
                          data-ripple="true"
                          onClick={() => void handleExportCitation(drawerPaper, fmt.id)}
                          className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-xs text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)]"
                        >
                          <span>{fmt.label}</span>
                          {citationResult?.format === fmt.id && (
                            <Check className="h-3 w-3 text-[var(--accent)]" />
                          )}
                        </button>
                      ))}
                    </MotionPopover>
                  </div>
                </div>

                {/* OA PDF Resolution & Verified Download Card */}
                <MotionCollapse open={Boolean(oaError)}>
                  <div className="flex items-start gap-2 rounded-xl border border-red-500/35 bg-red-500/10 px-3.5 py-2.5 text-xs text-[var(--danger,#ef4444)]">
                    <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                    <span>{oaError}</span>
                  </div>
                </MotionCollapse>

                <MotionCollapse open={Boolean(oaResult)}>
                  {oaResult && (
                    <div className="space-y-2.5 rounded-xl border border-emerald-500/30 bg-[var(--bg-canvas)] p-3.5 text-xs">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-1.5 font-semibold text-[var(--text-primary)]">
                          <ShieldCheck className="h-3.5 w-3.5 text-[var(--emerald,#10b981)]" />
                          <span>OA PDF 解析结果</span>
                          {oaResult.resolved && oaResult.source && (
                            <span className="rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10.5px] font-medium text-[var(--emerald,#10b981)]">
                              {OA_SOURCE_LABELS[oaResult.source] ?? oaResult.source}
                            </span>
                          )}
                          {oaResult.pmcid && (
                            <span className="rounded bg-[var(--bg-elevated)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
                              {oaResult.pmcid}
                            </span>
                          )}
                        </div>
                        <button
                          type="button"
                          onClick={() => setOaResult(null)}
                          className="rounded p-0.5 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                        >
                          <X className="h-3.5 w-3.5" />
                        </button>
                      </div>

                      {oaResult.resolved && oaResult.bestUrl ? (
                        <>
                          <p className="truncate font-mono text-[11px] text-[var(--text-muted)]">
                            {oaResult.bestUrl}
                          </p>
                          <div className="flex flex-wrap items-center gap-2">
                            <button
                              type="button"
                              data-ripple="true"
                              onClick={() => void openExternalUrl(oaResult.bestUrl!)}
                              className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] hover:border-[var(--accent)]"
                            >
                              <ExternalLink className="h-3.5 w-3.5" />
                              直接打开 OA PDF
                            </button>
                            <button
                              type="button"
                              data-ripple="true"
                              disabled={downloadingOa}
                              onClick={() => void handleDownloadOaPdf(drawerPaper, oaResult.bestUrl!)}
                              className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--emerald,#10b981)] px-3 py-1.5 text-xs font-semibold text-white hover:opacity-90 disabled:opacity-50"
                            >
                              {downloadingOa ? (
                                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                              ) : (
                                <Download className="h-3.5 w-3.5" />
                              )}
                              {downloadingOa ? "下载校验中..." : "保存已校验 PDF 到目录"}
                            </button>
                          </div>
                        </>
                      ) : (
                        <p className="text-[var(--text-muted)]">
                          {oaResult.message || "未在 PMC / Unpaywall / OpenAlex / CrossRef / arXiv 发现免费公开获取 (OA) PDF。"}
                        </p>
                      )}

                      <MotionCollapse open={Boolean(downloadResult)}>
                        {downloadResult && (
                          <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-[11.5px] text-[var(--emerald,#10b981)]">
                            <div className="font-semibold">
                              已通过 %PDF- 校验并保存：{downloadResult.filename}（
                              {formatBytesCompact(downloadResult.bytesWritten)}）
                            </div>
                            <div className="mt-0.5 truncate font-mono text-[10.5px] opacity-85">
                              路径：{downloadResult.savedPath}
                            </div>
                            <div className="mt-0.5 font-mono text-[10px] opacity-80">
                              SHA-256: {downloadResult.sha256.slice(0, 24)}...
                            </div>
                          </div>
                        )}
                      </MotionCollapse>
                    </div>
                  )}
                </MotionCollapse>

                {/* Citation Export Preview Card */}
                <MotionCollapse open={Boolean(citationError)}>
                  <div className="flex items-start gap-2 rounded-xl border border-red-500/35 bg-red-500/10 px-3.5 py-2.5 text-xs text-[var(--danger,#ef4444)]">
                    <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                    <span>{citationError}</span>
                  </div>
                </MotionCollapse>

                <MotionCollapse open={Boolean(citationResult)}>
                  {citationResult && (
                    <div className="space-y-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3.5 text-xs">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Quote className="h-3.5 w-3.5 text-[var(--accent)]" />
                          <span className="font-semibold text-[var(--text-primary)]">
                            引用格式 ({citationResult.format.toUpperCase()})
                          </span>
                          <span className="rounded bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[10px] text-[var(--text-muted)]">
                            {citationResult.usedOnlineCsl ? "CrossRef CSL" : "本地生成"}
                          </span>
                        </div>
                        <div className="flex items-center gap-1.5">
                          {CITATION_FORMATS.map((fmt) => (
                            <button
                              key={fmt.id}
                              type="button"
                              disabled={exportingCitation}
                              onClick={() => void handleExportCitation(drawerPaper, fmt.id)}
                              className={`rounded px-1.5 py-0.5 text-[10.5px] font-medium transition-colors ${
                                citationResult.format === fmt.id
                                  ? "bg-[var(--accent-soft)] text-[var(--accent)]"
                                  : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                              }`}
                            >
                              {fmt.label}
                            </button>
                          ))}
                          <button
                            type="button"
                            data-ripple="true"
                            onClick={() => void handleCopyCitation()}
                            className="ml-1 inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-0.5 text-[11px] font-medium text-[var(--text-primary)] hover:border-[var(--accent)]"
                          >
                            {copiedCitation ? (
                              <>
                                <Check className="h-3 w-3 text-[var(--emerald,#10b981)]" />
                                已复制
                              </>
                            ) : (
                              <>
                                <Copy className="h-3 w-3" />
                                复制
                              </>
                            )}
                          </button>
                        </div>
                      </div>
                      <pre className="max-h-44 overflow-auto rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5 font-mono text-[11px] leading-relaxed whitespace-pre-wrap text-[var(--text-primary)]">
                        {citationResult.content}
                      </pre>
                    </div>
                  )}
                </MotionCollapse>
              </div>
            </div>

            <div className="flex items-center justify-between gap-2 border-t border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-5 py-3">
              <div className="flex items-center gap-2">
                {previewMeta?.fromLiveSearch ? (
                  <button
                    type="button"
                    data-ripple="true"
                    disabled={capturingHitId === (drawerPaper.externalId || drawerPaper.doi || drawerPaper.title)}
                    onClick={() =>
                      void handleCaptureSearchHit({
                        externalId: drawerPaper.externalId,
                        title: drawerPaper.title,
                        authors: drawerPaper.authors,
                        venue: drawerPaper.venue,
                        year: drawerPaper.year,
                        publishedDate: drawerPaper.publishedDate,
                        doi: drawerPaper.doi,
                        pmid: previewMeta.pmid || "",
                        pmcid: previewMeta.pmcid || "",
                        arxivId: previewMeta.arxivId || "",
                        url: drawerPaper.url,
                        pdfUrl: drawerPaper.pdfUrl,
                        abstractText: drawerPaper.abstractText,
                        citationCount: null,
                        source: drawerPaper.source,
                        isPreprint: Boolean(previewMeta.isPreprint),
                        isRetracted: Boolean(previewMeta.isRetracted),
                        relevanceScore: null,
                      })
                    }
                    className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] hover:border-[var(--accent)] disabled:opacity-50"
                  >
                    <Plus className="h-3.5 w-3.5" />
                    收录到论文清单
                  </button>
                ) : (
                  <>
                    <button
                      type="button"
                      data-ripple="true"
                      onClick={() => void handleToggleStar(drawerPaper)}
                      className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium ${
                        drawerPaper.isStarred
                          ? "border-amber-500/40 bg-amber-500/10 text-amber-400"
                          : "border-[var(--border-subtle)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                      }`}
                    >
                      <Star className={`h-3.5 w-3.5 ${drawerPaper.isStarred ? "fill-current" : ""}`} />
                      {drawerPaper.isStarred ? "已星标" : "星标"}
                    </button>
                    <button
                      type="button"
                      data-ripple="true"
                      onClick={() => void handleToggleRead(drawerPaper)}
                      className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium ${
                        drawerPaper.isRead
                          ? "border-emerald-500/40 bg-emerald-500/10 text-[var(--emerald,#10b981)]"
                          : "border-[var(--border-subtle)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                      }`}
                    >
                      <CheckCircle2 className="h-3.5 w-3.5" />
                      {drawerPaper.isRead ? "已读" : "标为已读"}
                    </button>
                  </>
                )}
              </div>
              <button
                type="button"
                data-ripple="true"
                disabled={savingIdeaId === drawerPaper.id}
                onClick={() => void handleSaveAsIdea(drawerPaper)}
                className="orion-btn-primary px-4 py-1.5 text-xs font-semibold"
              >
                <Lightbulb className="h-3.5 w-3.5" />
                {savedIdeaIds.has(drawerPaper.id) ? "已转存 Idea" : "+ 转存 Idea"}
              </button>
            </div>
          </>
        )}
      </SpringDrawer>

      {/* Modals */}
      {/* Floating Batch Selection Action Dock */}
      <div className="pointer-events-none fixed inset-x-0 bottom-5 z-40 flex justify-center px-4">
        <FloatingToolbar
          open={selectedPaperIds.size > 0 && (subTab === "overview" || subTab === "papers")}
          placement="bottom"
          className="pointer-events-auto flex flex-wrap items-center gap-2 rounded-2xl border border-[var(--border-strong)] bg-[var(--bg-surface)]/95 px-3.5 py-2 shadow-2xl backdrop-blur-md"
        >
          <span className="inline-flex items-center gap-1.5 pr-1 text-xs font-medium text-[var(--text-primary)]">
            <span className="inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-[var(--accent)] px-1.5 text-[11px] font-bold text-white tabular-nums">
              <AnimatedNumber value={selectedPaperIds.size} />
            </span>
            <span>已选</span>
          </span>
          <div className="h-4 w-px bg-[var(--border-subtle)]" />
          <button
            type="button"
            onClick={handleSelectAllFiltered}
            className="rounded-md px-2 py-1 text-xs text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            {allFilteredSelected ? "取消全选" : `全选 (${filteredPapers.length})`}
          </button>
          {unreadFilteredIds.length > 0 && (
            <button
              type="button"
              onClick={handleSelectUnreadFiltered}
              className="rounded-md px-2 py-1 text-xs text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              仅选未读 ({unreadFilteredIds.length})
            </button>
          )}
          <div className="h-4 w-px bg-[var(--border-subtle)]" />
          <button
            type="button"
            data-ripple="true"
            disabled={batchUpdating}
            onClick={() => void handleBatchUpdateFlags({ isRead: true })}
            className="inline-flex h-7 items-center gap-1.5 rounded-lg bg-[var(--accent)] px-3 text-xs font-semibold text-white transition-opacity hover:opacity-90 disabled:opacity-50"
          >
            {batchUpdating ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <CheckCircle2 className="h-3.5 w-3.5" />
            )}
            标为已读
          </button>
          <button
            type="button"
            disabled={batchUpdating}
            onClick={() => void handleBatchUpdateFlags({ isRead: false })}
            className="inline-flex h-7 items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 text-xs text-[var(--text-secondary)] transition-colors hover:border-[var(--accent)] hover:text-[var(--text-primary)] disabled:opacity-50"
          >
            标为未读
          </button>
          <button
            type="button"
            disabled={batchUpdating}
            onClick={() => void handleBatchUpdateFlags({ isStarred: true })}
            className="inline-flex h-7 items-center gap-1 rounded-lg border border-amber-500/35 bg-amber-500/10 px-2.5 text-xs text-amber-400 transition-colors hover:bg-amber-500/20 disabled:opacity-50"
          >
            <Star className="h-3 w-3" />
            批量星标
          </button>
          <button
            type="button"
            onClick={handleClearSelection}
            title="取消选择 (Esc)"
            className="rounded-lg p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </FloatingToolbar>
      </div>

      <ScholarManageModal
        open={manageOpen}
        onClose={() => setManageOpen(false)}
        scholars={scholars}
        topics={topics}
        onChanged={loadAll}
        initialSearchMode={manageSearchMode}
        onAvatarUpdated={handleBumpAvatarBust}
      />

      <PatrolStreamDrawer
        open={patrolDrawerOpen}
        onClose={() => setPatrolDrawerOpen(false)}
        topics={topics}
        onPatrolFinished={loadAll}
      />
    </div>
  );
}

interface PaperListSectionProps {
  papers: ScholarPaper[];
  searchQuery: string;
  onSearchQueryChange: (q: string) => void;
  unreadOnly: boolean;
  onUnreadOnlyChange: (v: boolean) => void;
  starredOnly: boolean;
  onStarredOnlyChange: (v: boolean) => void;
  onPreview: (paper: ScholarPaper) => void;
  onToggleStar: (paper: ScholarPaper) => void;
  onToggleRead: (paper: ScholarPaper) => void;
  onSaveAsIdea: (paper: ScholarPaper) => void;
  savingIdeaId: string | null;
  savedIdeaIds: Set<string>;
  selectedIds: Set<string>;
  selectionMode: boolean;
  onToggleSelectionMode: () => void;
  onToggleSelect: (paper: ScholarPaper, shiftKey: boolean) => void;
  onSelectAll: () => void;
  onSelectUnread: () => void;
  allSelected: boolean;
  unreadFilteredCount: number;
  scholarAvatarById: Map<string, string>;
  scholarAvatarByName: Map<string, string>;
  avatarBustMap: Record<string, number>;
}

function PaperListSection({
  papers,
  searchQuery,
  onSearchQueryChange,
  unreadOnly,
  onUnreadOnlyChange,
  starredOnly,
  onStarredOnlyChange,
  onPreview,
  onToggleStar,
  onToggleRead,
  onSaveAsIdea,
  savingIdeaId,
  savedIdeaIds,
  selectedIds,
  selectionMode,
  onToggleSelectionMode,
  onToggleSelect,
  onSelectAll,
  onSelectUnread,
  allSelected,
  unreadFilteredCount,
  scholarAvatarById,
  scholarAvatarByName,
  avatarBustMap,
}: PaperListSectionProps) {
  const [visibleLimit, setVisibleLimit] = useState(24);
  const visiblePapers = papers.slice(0, visibleLimit);
  const unreadCount = useMemo(() => papers.filter((p) => !p.isRead).length, [papers]);
  const starredCount = useMemo(() => papers.filter((p) => p.isStarred).length, [papers]);
  const activeSelectUi = selectionMode || selectedIds.size > 0;

  return (
    <section className="space-y-3.5 pb-12">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <h2 className="text-sm font-semibold text-[var(--text-primary)]">论文卡片</h2>
          <span className="rounded-full bg-[var(--bg-elevated)] px-2 py-0.5 text-[11px] tabular-nums text-[var(--text-muted)]">
            <AnimatedNumber value={papers.length} /> 篇
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="relative">
            <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => onSearchQueryChange(e.target.value)}
              placeholder="检索标题 / 作者 / 期刊..."
              className="h-8 w-52 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] pr-3 pl-8 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none focus:border-[var(--accent)]"
            />
          </div>
          <button
            type="button"
            data-ripple="true"
            onClick={() => onUnreadOnlyChange(!unreadOnly)}
            className={`inline-flex h-8 items-center gap-1 rounded-lg border px-2.5 text-xs transition-colors ${
              unreadOnly
                ? "border-[var(--accent)] bg-[var(--accent-soft)] font-medium text-[var(--accent)]"
                : "border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)]"
            }`}
          >
            仅未读
            <span className="tabular-nums opacity-75">
              (<AnimatedNumber value={unreadCount} />)
            </span>
          </button>
          <button
            type="button"
            data-ripple="true"
            onClick={() => onStarredOnlyChange(!starredOnly)}
            className={`inline-flex h-8 items-center gap-1 rounded-lg border px-2.5 text-xs transition-colors ${
              starredOnly
                ? "border-amber-500/40 bg-amber-500/10 font-medium text-amber-400"
                : "border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)]"
            }`}
          >
            <Star className={`h-3 w-3 ${starredOnly ? "fill-current" : ""}`} />
            星标
            <span className="tabular-nums opacity-75">
              (<AnimatedNumber value={starredCount} />)
            </span>
          </button>
          {papers.length > 0 && (
            <>
              <button
                type="button"
                data-ripple="true"
                onClick={onToggleSelectionMode}
                className={`inline-flex h-8 items-center gap-1 rounded-lg border px-2.5 text-xs transition-colors ${
                  activeSelectUi
                    ? "border-[var(--accent)] bg-[var(--accent-soft)] font-medium text-[var(--accent)]"
                    : "border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:border-[var(--border-strong)]"
                }`}
              >
                <CheckSquare className="h-3.5 w-3.5" />
                {activeSelectUi ? "退出多选" : "多选"}
              </button>
              {activeSelectUi && (
                <>
                  <button
                    type="button"
                    onClick={onSelectAll}
                    className="h-8 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 text-xs text-[var(--text-secondary)] transition-colors hover:border-[var(--accent)] hover:text-[var(--text-primary)]"
                  >
                    {allSelected ? "取消全选" : `全选 (${papers.length})`}
                  </button>
                  {unreadFilteredCount > 0 && (
                    <button
                      type="button"
                      onClick={onSelectUnread}
                      className="h-8 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 text-xs text-[var(--text-secondary)] transition-colors hover:border-[var(--accent)] hover:text-[var(--text-primary)]"
                    >
                      仅选未读 ({unreadFilteredCount})
                    </button>
                  )}
                </>
              )}
            </>
          )}
        </div>
      </div>

      {papers.length === 0 ? (
        <div className="rounded-xl border border-dashed border-[var(--border-subtle)] bg-[var(--bg-surface)] py-14 text-center text-xs text-[var(--text-muted)]">
          当前筛选条件下暂无论文
        </div>
      ) : (
        <>
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
            {visiblePapers.map((paper, idx) => {
              const scholarAvatarUrl =
                (paper.scholarId ? scholarAvatarById.get(paper.scholarId) : undefined) ||
                (paper.scholarName
                  ? scholarAvatarByName.get(paper.scholarName.trim().toLowerCase())
                  : undefined) ||
                null;
              const scholarAvatarBust = paper.scholarId
                ? avatarBustMap[paper.scholarId]
                : undefined;

              return (
                <StaggerItem key={paper.id} index={idx}>
                  <ScholarPaperCard
                    paper={paper}
                    onPreview={onPreview}
                    onToggleStar={onToggleStar}
                    onToggleRead={onToggleRead}
                    onSaveAsIdea={onSaveAsIdea}
                    savingIdeaId={savingIdeaId}
                    savedIdeaIds={savedIdeaIds}
                    selected={selectedIds.has(paper.id)}
                    selectionMode={activeSelectUi}
                    onToggleSelect={onToggleSelect}
                    scholarAvatarUrl={scholarAvatarUrl}
                    scholarAvatarBust={scholarAvatarBust}
                  />
                </StaggerItem>
              );
            })}
          </div>

          {papers.length > visibleLimit && (
            <div className="flex justify-center pt-2">
              <button
                type="button"
                onClick={() => setVisibleLimit((n) => n + 24)}
                className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-5 py-2 text-xs font-medium text-[var(--text-secondary)] hover:border-[var(--accent)] hover:text-[var(--text-primary)]"
              >
                加载更多（剩余 {papers.length - visibleLimit} 篇）
              </button>
            </div>
          )}
        </>
      )}
    </section>
  );
}

export default ScholarsPage;
