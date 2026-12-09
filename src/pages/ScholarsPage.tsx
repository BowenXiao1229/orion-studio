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
  Network,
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
import { useI18n } from "../components/I18nContext";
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
import { ScholarPaperCard, PaperDateText } from "../components/scholars/ScholarPaperCard";
import { ScholarManageModal } from "../components/scholars/ScholarManageModal";
import { PatrolStreamDrawer } from "../components/scholars/PatrolStreamDrawer";
import { ScholarNetworkView } from "../components/scholars/ScholarNetworkView";
import type {
  ScholarNetworkPaperRef,
  ScholarNetworkScope,
} from "../components/scholars/scholarNetwork";

type ScholarSubTab = "overview" | "analytics" | "network" | "papers" | "search" | "patrols";

const EN_MONTH_SHORT = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];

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

const ACADEMIC_DOMAINS: Array<{ value: AcademicDomain; zh: string; en: string }> = [
  { value: "cross_disciplinary", zh: "全领域", en: "All Fields" },
  { value: "biomedical", zh: "生物医学", en: "Biomedical" },
  { value: "cs_physics", zh: "CS 与物理", en: "CS & Physics" },
  { value: "preprints", zh: "预印本", en: "Preprints" },
];

const ACADEMIC_SORTS: Array<{ value: AcademicSort; zh: string; en: string }> = [
  { value: "combined", zh: "综合", en: "Combined" },
  { value: "relevance", zh: "相关性", en: "Relevance" },
  { value: "date", zh: "最新", en: "Newest" },
  { value: "citations", zh: "被引", en: "Citations" },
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

function getPaperSourceLabel(
  source: string | undefined,
  tr: (zh: string, en: string) => string,
): string {
  const key = (source || "").toLowerCase();
  switch (key) {
    case "pubmed":
      return "PubMed";
    case "europepmc":
      return "Europe PMC";
    case "openalex":
      return "OpenAlex";
    case "crossref":
      return "CrossRef";
    case "arxiv":
      return "arXiv";
    case "biorxiv":
      return "bioRxiv";
    case "medrxiv":
      return "medRxiv";
    case "semantic_scholar":
      return "Semantic Scholar";
    case "native_rag":
      return "Native RAG";
    case "codex":
      return tr("AI 巡检", "AI Patrol");
    case "manual":
      return tr("手动捕捉", "Manual Capture");
    default:
      return source || "OpenAlex";
  }
}

function getOaSourceLabel(
  source: string | undefined,
  tr: (zh: string, en: string) => string,
): string {
  switch (source || "") {
    case "pmc":
      return "NCBI PMC OA";
    case "unpaywall":
      return "Unpaywall";
    case "publisher_oa":
      return tr("出版商 OA", "Publisher OA");
    case "repository":
      return tr("开放仓储", "Open Repository");
    case "arxiv":
      return "arXiv OA";
    case "crossref":
      return "CrossRef OA";
    case "europepmc":
      return "Europe PMC OA";
    default:
      return source || "OA";
  }
}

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

function getTodayUtcStartMs(): number {
  const now = new Date();
  return Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
}

async function fetchPapersWithAllUnread(): Promise<ScholarPaper[]> {
  const [recentList, unreadList] = await Promise.all([
    scholarListPapers({ limit: 500 }),
    scholarListPapers({ unreadOnly: true, limit: 500 }),
  ]);
  if (unreadList.length === 0) return recentList;
  const seen = new Set(recentList.map((p) => p.id));
  const extraUnread = unreadList.filter((p) => !seen.has(p.id));
  return extraUnread.length > 0 ? [...recentList, ...extraUnread] : recentList;
}

export function ScholarsPage({ onNavigate, navContext }: PageProps) {
  const theme = useOrionTheme();
  const toast = useToast();
  const { isEn, tr, fmtDate, fmtDateTime } = useI18n();
  const [subTab, setSubTab] = useState<ScholarSubTab>(
    navContext?.scholarsUnreadOnly ? "papers" : "overview",
  );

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

  // Filters (default to "all" so older unread papers never silently vanish from list / select-all)
  const [timeWindow, setTimeWindow] = useState<TimeWindowKey>("all");
  const [selectedScholarId, setSelectedScholarId] = useState<string | null>(null);
  const [selectedTopic, setSelectedTopic] = useState<string | null>(null);
  const [selectedMonthKey, setSelectedMonthKey] = useState<string | null>(null);
  const [relevantOnly, setRelevantOnly] = useState(false);
  const [unreadOnly, setUnreadOnly] = useState(Boolean(navContext?.scholarsUnreadOnly));
  const [starredOnly, setStarredOnly] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");

  // Modals & Drawers
  const [manageOpen, setManageOpen] = useState(false);
  const [manageSearchMode, setManageSearchMode] = useState<"ai" | "standard">("ai");
  const [managePrefillQuery, setManagePrefillQuery] = useState<string | null>(null);
  const [patrolDrawerOpen, setPatrolDrawerOpen] = useState(false);
  const [previewPaper, setPreviewPaper] = useState<ScholarPaper | null>(null);
  const [previewMeta, setPreviewMeta] = useState<PreviewPaperMeta | null>(null);

  // Academic Collaboration Network state (full lightweight paper load to avoid 500-row truncation)
  const [networkScope, setNetworkScope] = useState<ScholarNetworkScope>("global");
  const [networkPapers, setNetworkPapers] = useState<ScholarPaper[] | null>(null);
  const [networkPapersLoading, setNetworkPapersLoading] = useState(false);
  const [networkPapersLoaded, setNetworkPapersLoaded] = useState(false);
  const [networkPapersVersion, setNetworkPapersVersion] = useState(0);
  const networkPapersLoadedRef = useRef(false);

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

  const loadAll = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    setErrorBanner(null);
    try {
      const [sList, pList, tList, rList] = await Promise.all([
        scholarList(),
        fetchPapersWithAllUnread(),
        topicList(),
        patrolListRuns(30),
      ]);
      setScholars(sList);
      setPapers(pList);
      setTopics(tList);
      setPatrolRuns(rList);
      setNetworkPapersVersion((v) => v + 1);
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err));
    } finally {
      if (!silent) setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!navContext?.scholarsUnreadOnly) return;
    setSubTab("papers");
    setTimeWindow("all");
    setSelectedScholarId(null);
    setSelectedTopic(null);
    setSelectedMonthKey(null);
    setRelevantOnly(false);
    setStarredOnly(false);
    setSearchQuery("");
    setUnreadOnly(true);
  }, [navContext]);

  const loadDefaultModel = useCallback(async () => {
    if (!isTauriRuntime()) return;
    const [aiRes, setRes] = await Promise.allSettled([aiGetStatus(), settingsGetAll()]);
    if (aiRes.status === "fulfilled" && aiRes.value.activeModel?.trim()) {
      setTranslateModel(aiRes.value.activeModel.trim());
    } else if (setRes.status === "fulfilled") {
      const mode = setRes.value.aiProviderMode;
      const m =
        mode === "custom_api"
          ? setRes.value.customApiModel
          : mode === "antigravity_cli"
            ? setRes.value.agyModel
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
    const onSyncCompleted = () => {
      void loadAll(true);
      void loadDefaultModel();
    };
    window.addEventListener("orion:ai-updated", onModelRefresh);
    window.addEventListener("orion:settings-updated", onModelRefresh);
    window.addEventListener("orion:research-lines-updated", onTopicsRefresh);
    window.addEventListener("orion:sync-completed", onSyncCompleted);
    return () => {
      window.removeEventListener("orion:ai-updated", onModelRefresh);
      window.removeEventListener("orion:settings-updated", onModelRefresh);
      window.removeEventListener("orion:research-lines-updated", onTopicsRefresh);
      window.removeEventListener("orion:sync-completed", onSyncCompleted);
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
          return fetchPapersWithAllUnread().then((refreshed) => {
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
    const todayStart = getTodayUtcStartMs();
    const day30 = todayStart - 30 * 86_400_000;
    const day90 = todayStart - 90 * 86_400_000;
    const day365 = todayStart - 365 * 86_400_000;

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
      const mKey = extractMonthKey(p.publishedDate, p.createdAt, p.year);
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
    const todayStart = getTodayUtcStartMs();
    const cutoff =
      timeWindow === "30d"
        ? todayStart - 30 * 86_400_000
        : timeWindow === "90d"
          ? todayStart - 90 * 86_400_000
          : timeWindow === "1y"
            ? todayStart - 365 * 86_400_000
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
        const mk = extractMonthKey(p.publishedDate, p.createdAt, p.year);
        if (mk !== selectedMonthKey) return false;
      }
      if (relevantOnly && p.matchedTopics.length === 0 && p.relevanceScore < 65) return false;
      if (unreadOnly && p.isRead) return false;
      if (starredOnly && !p.isStarred) return false;
      if (q) {
        const jm = p.journalMetrics;
        const jmTokens = jm
          ? `${jm.canonicalName} ${jm.casZone ? `${jm.casZone}区 中科院${jm.casZone}区 cas q${jm.casZone}` : ""} ${jm.casTop ? "top" : ""} ${jm.jcrQuartile} ${jm.casCategory}`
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

  useEffect(() => {
    if (subTab !== "network") return;
    if (!isTauriRuntime()) {
      setNetworkPapers(null);
      networkPapersLoadedRef.current = false;
      setNetworkPapersLoaded(false);
      setNetworkPapersLoading(false);
      return;
    }
    let cancelled = false;
    if (!networkPapersLoadedRef.current) {
      setNetworkPapersLoading(true);
    }
    void scholarListPapers({ lightweight: true, limit: 5000 })
      .then((allLightweight) => {
        if (!cancelled) {
          networkPapersLoadedRef.current = true;
          setNetworkPapersLoaded(true);
          setNetworkPapers(allLightweight);
        }
      })
      .catch(() => {
        // Fallback smoothly to already-loaded papers
        if (!cancelled) {
          networkPapersLoadedRef.current = true;
          setNetworkPapersLoaded(true);
        }
      })
      .finally(() => {
        if (!cancelled) setNetworkPapersLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [subTab, networkPapersVersion]);

  const effectiveNetworkPapersLoading =
    networkPapersLoading || (subTab === "network" && isTauriRuntime() && !networkPapersLoaded);

  const mergedNetworkPapers = useMemo(() => {
    if (!networkPapers || networkPapers.length === 0) return papers;
    const richById = new Map<string, ScholarPaper>();
    for (const p of papers) richById.set(p.id, p);
    const merged = networkPapers.map((lp) => richById.get(lp.id) ?? lp);
    const seen = new Set(networkPapers.map((lp) => lp.id));
    for (const p of papers) {
      if (!seen.has(p.id)) merged.push(p);
    }
    return merged;
  }, [networkPapers, papers]);

  function openManageModal(mode: "ai" | "standard", prefillQuery: string | null = null) {
    setManagePrefillQuery(prefillQuery);
    setManageSearchMode(mode);
    setManageOpen(true);
  }

  function openScholarNetwork(scholarId: string | null) {
    setNetworkScope(scholarId ?? "global");
    setSubTab("network");
  }

  function handleTrackCollaborator(authorName: string) {
    openManageModal("standard", authorName);
  }

  function handleInspectNetworkPaper(paperId: string, fallbackRef?: ScholarNetworkPaperRef) {
    const rich = papers.find((p) => p.id === paperId);
    if (rich) {
      openTrackedPreview(rich);
      return;
    }
    const lite = networkPapers?.find((p) => p.id === paperId);
    if (lite) {
      openTrackedPreview(lite);
      return;
    }
    if (fallbackRef) {
      openTrackedPreview({
        id: fallbackRef.id,
        scholarId: null,
        scholarName: fallbackRef.authors[0] ?? null,
        topicId: null,
        externalId: fallbackRef.doi || fallbackRef.id,
        title: fallbackRef.title,
        authors: fallbackRef.authors,
        venue: fallbackRef.venue,
        year: fallbackRef.year,
        publishedDate: fallbackRef.publishedDate,
        doi: fallbackRef.doi,
        url: fallbackRef.url,
        pdfUrl: fallbackRef.pdfUrl,
        abstractText: "",
        abstractZh: "",
        aiSummary: "",
        keyTakeaway: "",
        relevanceScore: fallbackRef.relevanceScore,
        matchedTopics: fallbackRef.matchedTopics,
        source: fallbackRef.source || "openalex",
        isRead: false,
        isStarred: false,
        importedToZotero: false,
        createdAt: "",
      });
    }
  }

  function handleFilterScholarPapersFromNetwork(scholarId: string) {
    setSelectedScholarId(scholarId);
    setSubTab("papers");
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
  const hiddenUnreadCount = Math.max(0, kpi.unreadTotal - unreadFilteredIds.length);
  const selectedScholarName = useMemo(
    () => (selectedScholarId ? scholars.find((s) => s.id === selectedScholarId)?.name ?? null : null),
    [scholars, selectedScholarId],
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

  function handleShowAllUnread() {
    setTimeWindow("all");
    setSelectedScholarId(null);
    setSelectedTopic(null);
    setSelectedMonthKey(null);
    setRelevantOnly(false);
    setStarredOnly(false);
    setSearchQuery("");
    setUnreadOnly(true);
  }

  function handleResetAllFilters() {
    setTimeWindow("all");
    setSelectedScholarId(null);
    setSelectedTopic(null);
    setSelectedMonthKey(null);
    setRelevantOnly(false);
    setUnreadOnly(false);
    setStarredOnly(false);
    setSearchQuery("");
  }

  function handleToggleUnreadOnly(next: boolean) {
    setUnreadOnly(next);
    if (
      next &&
      unreadFilteredIds.length === 0 &&
      kpi.unreadTotal > 0 &&
      timeWindow !== "all" &&
      !selectedScholarId &&
      !selectedTopic &&
      !selectedMonthKey &&
      !relevantOnly &&
      !starredOnly &&
      !searchQuery.trim()
    ) {
      setTimeWindow("all");
      toast.info(
        tr(
          "已切换为「全部时间」以显示所有未读论文",
          "Switched time window to All to show all unread papers",
        ),
      );
    }
  }

  async function handleMarkAllUnreadRead() {
    if (batchUpdating) return;
    setBatchUpdating(true);
    try {
      let totalUpdated = 0;
      const markedIds = new Set<string>();
      // Query SQLite directly for unread rows in batches so every unread paper is cleared
      // regardless of active UI filters, time window, or the 500-paper list fetch cap.
      for (let round = 0; round < 20; round += 1) {
        const unreadBatch = await scholarListPapers({ unreadOnly: true, limit: 500 });
        if (unreadBatch.length === 0) break;
        const batchIds = unreadBatch.map((p) => p.id);
        const updated = await scholarBatchUpdatePaperFlags({
          ids: batchIds,
          isRead: true,
        });
        totalUpdated += updated;
        for (const id of batchIds) markedIds.add(id);
        if (unreadBatch.length < 500 || updated === 0) break;
      }

      if (markedIds.size > 0 || kpi.unreadTotal > 0) {
        setPapers((prev) =>
          prev.map((p) => (markedIds.has(p.id) || !p.isRead ? { ...p, isRead: true } : p)),
        );
        setPreviewPaper((curr) =>
          curr && (markedIds.has(curr.id) || !curr.isRead) ? { ...curr, isRead: true } : curr,
        );
        window.dispatchEvent(new Event("orion:papers-updated"));
      }
      handleClearSelection();
      if (totalUpdated > 0) {
        toast.success(
          tr("已将全部 {n} 篇未读论文标为已读", "Marked all {n} unread papers as read", {
            n: totalUpdated,
          }),
        );
      } else {
        toast.info(tr("当前已无未读论文", "No unread papers remaining"));
      }
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : String(err),
        tr("全部标为已读失败", "Failed to mark all as read"),
      );
    } finally {
      setBatchUpdating(false);
    }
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
      const remainingUnread =
        opts.isRead === true
          ? papers.filter((p) => !idSet.has(p.id) && !p.isRead).length
          : 0;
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
      if (opts.isRead !== undefined) {
        window.dispatchEvent(new Event("orion:papers-updated"));
      }
      handleClearSelection();
      if (opts.isRead === true) {
        if (remainingUnread > 0) {
          toast.info(
            tr(
              "已标为已读 ({n} 篇)；另有 {rem} 篇未读在当前筛选范围外",
              "Marked {n} as read; {rem} more unread outside current filters",
              { n: updated, rem: remainingUnread },
            ),
          );
        } else {
          toast.success(tr("已标为已读 ({n} 篇)", "Marked {n} as read", { n: updated }));
        }
      } else if (opts.isRead === false) {
        toast.success(tr("已标为未读 ({n} 篇)", "Marked {n} as unread", { n: updated }));
      } else if (opts.isStarred === true) {
        toast.success(tr("已批量星标 ({n} 篇)", "Starred {n} papers", { n: updated }));
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err), tr("批量更新失败", "Batch update failed"));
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
        tr("头像匹配超时，已恢复字母头像", "Avatar lookup timed out; reverted to initials"),
      );
      if (res.resolved && res.avatarPath) {
        setScholars((prev) =>
          prev.map((s) =>
            s.id === scholar.id ? { ...s, avatarUrl: res.avatarPath! } : s,
          ),
        );
        handleBumpAvatarBust(scholar.id);
        toast.success(tr("已更新 {name} 头像", "Updated avatar for {name}", { name: scholar.name }));
      } else {
        if (scholar.avatarUrl?.trim()) {
          setScholars((prev) =>
            prev.map((s) => (s.id === scholar.id ? { ...s, avatarUrl: "" } : s)),
          );
          handleBumpAvatarBust(scholar.id);
        }
        toast.info(
          res.message ||
            tr(
              "未找到 {name} 的可信匹配照片，已使用字母头像",
              "No reliable portrait found for {name}; using initials",
              { name: scholar.name },
            ),
        );
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err), tr("头像匹配失败", "Avatar lookup failed"));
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
      toast.success(
        tr(
          "已清除 {name} 的头像，恢复字母头像",
          "Cleared avatar for {name}; reverted to initials",
          { name: scholar.name },
        ),
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err), tr("清除头像失败", "Failed to clear avatar"));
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
              tr("头像匹配超时", "Avatar lookup timed out"),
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
      toast.success(
        tr("已补全 {matched}/{total} 位学者头像", "Backfilled avatars for {matched}/{total} scholars", {
          matched,
          total,
        }),
      );
    } else {
      toast.info(tr("暂未匹配到可信照片，已保留字母头像", "No reliable portraits matched; kept initials"));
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
      setNetworkPapersVersion((v) => v + 1);
      window.dispatchEvent(new Event("orion:papers-updated"));
      setCaptureInput("");
      setCaptureWhy("");
      showToast(
        tr("已收录论文：「{title}」", "Captured paper: \"{title}\"", {
          title: created.title.slice(0, 28),
        }),
      );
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
      window.dispatchEvent(new Event("orion:papers-updated"));
      showToast(
        tr(
          "同步完成（PubMed + OpenAlex）：检查 {scholars} 位学者，新增 {papers} 篇论文",
          "Sync complete (PubMed + OpenAlex): checked {scholars} scholars, {papers} new papers",
          { scholars: run.scholarsChecked, papers: run.newPapersCount },
        ),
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
      window.dispatchEvent(new Event("orion:papers-updated"));
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleSaveAsIdea(paper: ScholarPaper) {
    setSavingIdeaId(paper.id);
    try {
      const contentLines = [
        paper.keyTakeaway ? tr("核心启发：{text}", "Key Takeaway: {text}", { text: paper.keyTakeaway }) : "",
        paper.aiSummary ? tr("AI 摘要：{text}", "AI Summary: {text}", { text: paper.aiSummary }) : "",
        paper.abstractZh ? tr("中文摘要：{text}", "Chinese Abstract: {text}", { text: paper.abstractZh.slice(0, 420) }) : "",
        paper.abstractText ? tr("原文摘要：{text}", "Original Abstract: {text}", { text: paper.abstractText.slice(0, 420) }) : "",
        paper.url ? tr("链接：{url}", "Link: {url}", { url: paper.url }) : paper.doi ? `DOI: https://doi.org/${paper.doi}` : "",
      ].filter(Boolean);

      await ideaCreate({
        title: tr("论文灵感：{title}", "Paper Idea: {title}", { title: paper.title }),
        content: contentLines.join("\n\n"),
        status: "inbox",
        researchLine: paper.matchedTopics[0] || tr("文献追踪", "Literature Tracking"),
        tags: [...paper.matchedTopics.slice(0, 3), tr("论文追踪", "Paper Tracking")].filter(Boolean),
        source: paper.scholarName
          ? tr("学者追踪 · {name}", "Scholar Tracking · {name}", { name: paper.scholarName })
          : tr("学者追踪", "Scholar Tracking"),
        priority: paper.relevanceScore >= 80 ? "high" : "medium",
      });
      setSavedIdeaIds((prev) => new Set(prev).add(paper.id));
      showToast(tr("已转存至想法记录收件箱", "Saved to Ideas inbox"));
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
      toast.warning(tr("请在桌面端运行以使用 AI 翻译摘要", "Run in the desktop app to translate abstracts with AI"));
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
        tr(
          "已完成中文摘要翻译（{model} · {sec}s）",
          "Translated abstract to Chinese ({model} · {sec}s)",
          { model: res.model, sec: (res.durationMs / 1000).toFixed(1) },
        ),
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setTranslateError({ paperId: paper.id, message });
      toast.error(message, tr("摘要翻译失败", "Abstract translation failed"));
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
      toast.success(tr("已复制中文摘要译文", "Copied translated abstract"));
      window.setTimeout(() => {
        setCopiedZhPaperId((curr) => (curr === paper.id ? null : curr));
      }, 2000);
    } catch {
      toast.error(tr("复制到剪贴板失败", "Failed to copy to clipboard"));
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
      createdAt: "",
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
      toast.warning(
        tr("请在桌面端运行内置多源学术检索", "Run in the desktop app for built-in multi-source search"),
      );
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
        whyRead: tr("多源检索收录 ({source})", "Captured via multi-source search ({source})", {
          source: getPaperSourceLabel(hit.source, tr),
        }),
      });
      setPapers((prev) => [created, ...prev.filter((p) => p.id !== created.id)]);
      setNetworkPapersVersion((v) => v + 1);
      window.dispatchEvent(new Event("orion:papers-updated"));
      toast.success(
        tr("已收录到论文清单：「{title}」", "Captured to paper list: \"{title}\"", {
          title: created.title.slice(0, 28),
        }),
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err), tr("收录失败", "Capture failed"));
    } finally {
      setCapturingHitId(null);
    }
  }

  async function handleResolveOaPdf(paper: ScholarPaper) {
    if (!isTauriRuntime()) {
      toast.warning(tr("请在桌面端运行 OA PDF 瀑布流解析", "Run in the desktop app to resolve OA PDFs"));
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
          tr("已解析 OA PDF（{source}）", "Resolved OA PDF ({source})", {
            source: getOaSourceLabel(res.source || undefined, tr),
          }),
        );
      } else {
        toast.info(res.message || tr("未找到公开获取 (OA) PDF 链接", "No open-access (OA) PDF link found"));
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setOaError(msg);
      toast.error(msg, tr("解析 OA PDF 失败", "OA PDF lookup failed"));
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
      toast.success(
        tr("已校验并保存 PDF：{file}（{size}）", "Verified & saved PDF: {file} ({size})", {
          file: res.filename,
          size: formatBytesCompact(res.bytesWritten),
        }),
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setOaError(msg);
      toast.error(msg, tr("下载 OA PDF 失败", "OA PDF download failed"));
    } finally {
      setDownloadingOa(false);
    }
  }

  async function handleExportCitation(paper: ScholarPaper, format: CitationFormat) {
    if (!isTauriRuntime()) {
      toast.warning(tr("请在桌面端运行引用导出", "Run in the desktop app to export citations"));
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
      toast.error(msg, tr("导出引用失败", "Citation export failed"));
    } finally {
      setExportingCitation(false);
    }
  }

  async function handleCopyCitation() {
    if (!citationResult?.content) return;
    try {
      await navigator.clipboard.writeText(citationResult.content);
      setCopiedCitation(true);
      toast.success(
        tr("已复制 {fmt} 引用", "Copied {fmt} citation", {
          fmt: citationResult.format.toUpperCase(),
        }),
      );
      window.setTimeout(() => setCopiedCitation(false), 2000);
    } catch {
      toast.error(tr("复制到剪贴板失败", "Failed to copy to clipboard"));
    }
  }

  const lastSyncedLabel = useMemo(() => {
    const latest = patrolRuns[0]?.startedAt || scholars.find((s) => s.lastSyncedAt)?.lastSyncedAt;
    if (!latest) return tr("尚未同步", "Never synced");
    return fmtDate(latest);
  }, [patrolRuns, scholars, tr, fmtDate]);

  const monthLabels = useMemo(
    () =>
      months.map((m) => {
        if (!isEn) return m.label;
        const mNum = Number(m.key.slice(5, 7));
        return EN_MONTH_SHORT[mNum - 1] ?? m.label;
      }),
    [months, isEn],
  );

  return (
    <div className="flex h-full flex-col overflow-hidden bg-[var(--bg-canvas)] text-[var(--text-primary)]">
      {/* Top Header Strip (Ref 1) */}
      <header className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-6 py-3.5">
        <div className="flex flex-wrap items-center gap-4">
          <h1 className="text-lg font-bold tracking-tight text-[var(--text-primary)]">
            {tr("追踪", "Scholars")}
          </h1>
          <nav className="flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-0.5 text-xs">
            {(
              [
                { id: "overview", label: tr("学者动态", "Overview") },
                { id: "analytics", label: tr("动态分析", "Analytics") },
                { id: "network", label: tr("关系网", "Network") },
                { id: "papers", label: tr("论文清单", "Papers"), count: filteredPapers.length },
                { id: "search", label: tr("多源文献检索", "Search") },
                { id: "patrols", label: tr("巡检记录", "Patrols"), count: patrolRuns.length },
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
            {syncingOpenAlex
              ? tr("同步中 (PubMed + OA)...", "Syncing (PubMed + OA)...")
              : tr("同步数据 (PubMed + OA)", "Sync (PubMed + OA)")}
          </button>

          <button
            type="button"
            data-ripple="true"
            onClick={() => setPatrolDrawerOpen(true)}
            className="orion-btn-primary h-8 px-3.5 text-xs font-semibold shadow-xs"
          >
            <Radar className="h-3.5 w-3.5" />
            {tr("AI 深度巡检", "AI Patrol")}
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
                {tr("查看想法库", "View Ideas")}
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
                placeholder={tr(
                  "粘贴 PMID / DOI / arXiv 链接或论文标题",
                  "Paste PMID, DOI, arXiv URL, or paper title",
                )}
                className="h-8 w-full bg-transparent text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none"
              />
            </div>
            <div className="hidden h-5 w-px bg-[var(--border-subtle)] md:block" />
            <div className="flex flex-1 items-center gap-2 px-2.5 md:max-w-md">
              <input
                type="text"
                value={captureWhy}
                onChange={(e) => setCaptureWhy(e.target.value)}
                placeholder={tr("阅读备注（可选）", "Reading note (optional)")}
                className="h-8 w-full bg-transparent text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none"
              />
            </div>
            <button
              type="submit"
              disabled={capturing || !captureInput.trim()}
              className="inline-flex h-8 shrink-0 items-center justify-center gap-1.5 rounded-lg bg-[var(--accent)] px-4 text-xs font-semibold text-white transition-opacity hover:opacity-90 disabled:opacity-45"
            >
              {capturing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
              {tr("进收件箱", "Capture")}
            </button>
          </form>

          {/* 5 KPI Summary Cards */}
          {subTab !== "patrols" && subTab !== "search" && subTab !== "network" && (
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
                    {tr("追踪的学者", "Tracked Scholars")}
                  </span>
                  <span className="mt-1.5 text-[11px] text-[var(--text-muted)]">
                    <AnimatedNumber value={kpi.activeCount} /> {tr("位活跃", "active")}
                  </span>
                </button>
              </StaggerItem>

              {/* Card 2: 30d */}
              <StaggerItem>
                <button
                  type="button"
                  data-ripple="true"
                  onClick={() => {
                    setTimeWindow((prev) => (prev === "30d" && !relevantOnly ? "all" : "30d"));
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
                    {tr("近 30 天新论文", "Last 30 Days")}
                  </span>
                  <span className="mt-1.5 text-[11px] text-[var(--text-muted)]">
                    {isEn ? (
                      <>
                        <AnimatedNumber value={kpi.unreadTotal} /> unread total
                      </>
                    ) : (
                      <>
                        全库未读 <AnimatedNumber value={kpi.unreadTotal} /> 篇
                      </>
                    )}
                  </span>
                </button>
              </StaggerItem>

              {/* Card 3: 90d */}
              <StaggerItem>
                <button
                  type="button"
                  data-ripple="true"
                  onClick={() => {
                    setTimeWindow((prev) => (prev === "90d" && !relevantOnly ? "all" : "90d"));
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
                    {tr("近 90 天", "Last 90 Days")}
                  </span>
                  <span className="mt-1.5 text-[11px] text-[var(--text-muted)]">
                    <AnimatedNumber value={kpi.activeScholars90Count} />{" "}
                    {tr("位学者有产出", "active scholars")}
                  </span>
                </button>
              </StaggerItem>

              {/* Card 4: 1 year */}
              <StaggerItem>
                <button
                  type="button"
                  data-ripple="true"
                  onClick={() => {
                    setTimeWindow((prev) => (prev === "1y" && !relevantOnly ? "all" : "1y"));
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
                    {tr("近一年", "Last Year")}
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
                    {!isEn && <span className="text-xs text-[var(--text-muted)]">篇</span>}
                  </div>
                  <span className="mt-1 text-xs font-medium text-[var(--text-secondary)]">
                    {tr("触及我的课题", "Topic Hits")}
                  </span>
                  <span className="mt-1.5 truncate text-[11px] text-[var(--text-muted)]">
                    {isEn ? (
                      <>
                        <AnimatedNumber value={kpi.hits90Count} /> in 90d ·{" "}
                      </>
                    ) : (
                      <>
                        近 90 天 <AnimatedNumber value={kpi.hits90Count} /> 篇 ·{" "}
                      </>
                    )}
                    {topics.slice(0, 2).map((t) => t.name).join(" / ") || tr("配置主题", "Configure topics")}
                  </span>
                </button>
              </StaggerItem>
            </StaggerGrid>
          )}

          {/* LOADING STATE */}
          {loading ? (
            <div className="flex h-52 items-center justify-center gap-2 text-xs text-[var(--text-muted)]">
              <Loader2 className="h-4 w-4 animate-spin text-[var(--accent)]" />
              {tr("正在加载追踪数据...", "Loading tracking data...")}
            </div>
          ) : null}

          {/* SUBTAB 1: OVERVIEW (Top Scholars Grid + Analytics + Papers) */}
          {!loading && subTab === "overview" && (
            <>
              {/* Top Scholars Section */}
              <section className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h2 className="text-sm font-semibold text-[var(--text-primary)]">
                    {tr("领域 Top {n} 学者", "Top {n} Scholars", { n: scholars.length })}
                  </h2>
                  <div className="flex flex-wrap items-center gap-2.5 text-xs">
                    {selectedScholarId && (
                      <button
                        type="button"
                        onClick={() => setSelectedScholarId(null)}
                        className="text-[var(--amber,#f97316)] hover:underline"
                      >
                        {tr("清除学者筛选", "Clear scholar filter")}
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
                          ? tr("补全中 ({done}/{total})", "Backfilling ({done}/{total})", {
                              done: backfillingAvatars.done,
                              total: backfillingAvatars.total,
                            })
                          : tr("补全头像 ({n})", "Backfill Avatars ({n})", {
                              n: missingAvatarScholars.length,
                            })}
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => void handleSyncOpenAlex()}
                      className="text-[var(--accent)] hover:underline"
                    >
                      {tr("刷新数据", "Refresh")}
                    </button>
                    <button
                      type="button"
                      onClick={() => openScholarNetwork(selectedScholarId)}
                      className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-xs font-medium text-[var(--text-primary)] transition-colors hover:border-[var(--accent)] hover:text-[var(--accent)]"
                    >
                      <Network className="h-3.5 w-3.5 text-[var(--accent)]" />
                      {selectedScholarId
                        ? tr("查看 TA 的关系网", "Scholar Network")
                        : tr("查看关系网", "Network")}
                    </button>
                    <button
                      type="button"
                      data-ripple="true"
                      onClick={() => openManageModal("ai")}
                      className="inline-flex items-center gap-1 rounded-md border border-[var(--accent)]/40 bg-[var(--accent-soft)] px-2.5 py-1 text-xs font-medium text-[var(--accent)] transition-colors hover:bg-[var(--accent)] hover:text-white"
                    >
                      <Sparkles className="h-3.5 w-3.5" />
                      {tr("AI 搜学者", "AI Search")}
                    </button>
                    <button
                      type="button"
                      onClick={() => openManageModal("standard")}
                      className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-xs font-medium text-[var(--text-primary)] hover:border-[var(--accent)]"
                    >
                      <Settings2 className="h-3.5 w-3.5 text-[var(--accent)]" />
                      {tr("管理学者", "Manage")}
                    </button>
                  </div>
                </div>

                {scholarCards.length === 0 ? (
                  <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-[var(--border-subtle)] bg-[var(--bg-surface)] py-12 text-center">
                    <p className="text-sm font-medium text-[var(--text-primary)]">
                      {tr("尚未添加追踪学者", "No tracked scholars yet")}
                    </p>
                    <div className="mt-4 flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => openManageModal("ai")}
                        className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent)] px-4 py-2 text-xs font-medium text-white"
                      >
                        <Sparkles className="h-3.5 w-3.5" />
                        {tr("AI 搜学者", "AI Search")}
                      </button>
                      <button
                        type="button"
                        onClick={() => openManageModal("standard")}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3.5 py-2 text-xs font-medium text-[var(--text-primary)]"
                      >
                        <Plus className="h-3.5 w-3.5" />
                        {tr("手动添加", "Add Manually")}
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2 lg:grid-cols-4">
                    {scholarCards.map(({ scholar, rank, stats }, idx) => {
                      const active = selectedScholarId === scholar.id;
                      const yearTotal = stats.series.reduce((a, b) => a + b, 0);
                      return (
                        <StaggerItem key={scholar.id} index={idx}>
                          <div
                            onClick={() =>
                              setSelectedScholarId(active ? null : scholar.id)
                            }
                            className={`orion-card-interactive group h-full cursor-pointer rounded-xl border p-4 ${
                              active
                                ? "border-[var(--accent)] bg-[var(--bg-surface)] ring-1 ring-[var(--accent)]/40"
                                : "border-[var(--border-subtle)] bg-[var(--bg-surface)]"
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
                                      title={tr("重新匹配头像", "Re-match avatar")}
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
                                        title={tr("清除头像（恢复字母头像）", "Clear avatar (revert to initials)")}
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
                                {scholar.affiliation || tr("独立研究员", "Independent Researcher")}
                              </div>
                              <div className="truncate text-[11px] text-[var(--text-muted)]">
                                {scholar.researchFocus ||
                                  scholar.tags.slice(0, 2).join(" · ") ||
                                  tr("科研前沿", "Research Frontier")}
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
                              <div className="text-[10px] text-[var(--text-muted)]">
                                {tr("被引", "Citations")}
                              </div>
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
                              <div className="text-[10px] text-[var(--text-muted)]">
                                {tr("论文数", "Works")}
                              </div>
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
                              {isEn ? (
                                <>
                                  1y <strong className="text-[var(--text-primary)]"><AnimatedNumber value={yearTotal} /></strong>
                                </>
                              ) : (
                                <>
                                  近1年 <strong className="text-[var(--text-primary)]"><AnimatedNumber value={yearTotal} /></strong> 篇
                                </>
                              )}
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
                                {tr("相关", "Related")} {stats.relevantCount}
                              </span>
                            )}
                            {stats.count30d > 0 && (
                              <span className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 py-0.5 text-[10px] tabular-nums text-[var(--text-secondary)]">
                                {isEn ? `30d: ${stats.count30d}` : `30天 ${stats.count30d} 篇`}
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
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                openScholarNetwork(scholar.id);
                              }}
                              title={tr("查看该学者的合作关系网", "View this scholar's collaboration network")}
                              className="ml-auto inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2 py-0.5 text-[10px] font-medium text-[var(--text-secondary)] transition-colors hover:border-[var(--accent)] hover:bg-[var(--accent-soft)] hover:text-[var(--accent)]"
                            >
                              <Network className="h-2.5 w-2.5" />
                              {tr("查看关系网", "Network")}
                            </button>
                          </div>
                          </div>
                        </StaggerItem>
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
                onUnreadOnlyChange={handleToggleUnreadOnly}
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
                totalUnreadCount={kpi.unreadTotal}
                hiddenUnreadCount={hiddenUnreadCount}
                batchUpdating={batchUpdating}
                onMarkAllUnreadRead={() => void handleMarkAllUnreadRead()}
                onShowAllUnread={handleShowAllUnread}
                timeWindow={timeWindow}
                onTimeWindowChange={setTimeWindow}
                showTimeWindowControl={false}
                selectedScholarName={selectedScholarName}
                selectedTopic={selectedTopic}
                selectedMonthKey={selectedMonthKey}
                relevantOnly={relevantOnly}
                onResetFilters={handleResetAllFilters}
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

          {/* SUBTAB 2.5: ACADEMIC COLLABORATION NETWORK */}
          {!loading && subTab === "network" && (
            <ScholarNetworkView
              scholars={scholars}
              papers={mergedNetworkPapers}
              loadingPapers={effectiveNetworkPapersLoading}
              theme={theme}
              scope={networkScope}
              onScopeChange={setNetworkScope}
              avatarBustMap={avatarBustMap}
              onTrackCollaborator={handleTrackCollaborator}
              onInspectPaper={handleInspectNetworkPaper}
              onFilterScholarPapers={handleFilterScholarPapersFromNetwork}
              onOpenManageModal={(mode) => openManageModal(mode)}
              onSyncScholars={() => void handleSyncOpenAlex()}
              syncing={syncingOpenAlex}
            />
          )}

          {/* SUBTAB 3: PAPERS ONLY */}
          {!loading && subTab === "papers" && (
            <PaperListSection
              papers={filteredPapers}
              searchQuery={searchQuery}
              onSearchQueryChange={setSearchQuery}
              unreadOnly={unreadOnly}
              onUnreadOnlyChange={handleToggleUnreadOnly}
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
              totalUnreadCount={kpi.unreadTotal}
              hiddenUnreadCount={hiddenUnreadCount}
              batchUpdating={batchUpdating}
              onMarkAllUnreadRead={() => void handleMarkAllUnreadRead()}
              onShowAllUnread={handleShowAllUnread}
              timeWindow={timeWindow}
              onTimeWindowChange={setTimeWindow}
              showTimeWindowControl
              selectedScholarName={selectedScholarName}
              selectedTopic={selectedTopic}
              selectedMonthKey={selectedMonthKey}
              relevantOnly={relevantOnly}
              onResetFilters={handleResetAllFilters}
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
                    {tr("多源文献检索", "Multi-Source Literature Search")}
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
                      placeholder={tr(
                        "输入中英文关键词、方法名、DOI 或论文标题，如 single-cell foundation model / CRISPR base editing...",
                        "Enter keywords, method, DOI, or paper title (e.g. single-cell foundation model, CRISPR base editing)...",
                      )}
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
                    {tr("多源检索", "Search")}
                  </button>
                </form>

                {/* Domain Selector & Sort Selector */}
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="flex flex-wrap items-center gap-1.5 text-xs">
                    <span className="text-[11px] text-[var(--text-muted)]">
                      {tr("检索领域:", "Domain:")}
                    </span>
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
                            <span className="relative z-10">{tr(d.zh, d.en)}</span>
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5 text-xs">
                    <span className="text-[11px] text-[var(--text-muted)]">
                      {tr("排序方式:", "Sort:")}
                    </span>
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
                            <span className="relative z-10">{tr(s.zh, s.en)}</span>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                </div>

                {/* Optional Explicit Source Chips */}
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-[11px] text-[var(--text-muted)]">
                    {tr("来源:", "Sources:")}
                  </span>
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
                      {tr("重置自动路由", "Reset auto-routing")}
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
                        {isEn ? (
                          <>
                            <strong className="text-[var(--text-primary)]">
                              <AnimatedNumber value={liveResult.results.length} />
                            </strong>{" "}
                            deduplicated papers
                          </>
                        ) : (
                          <>
                            共返回{" "}
                            <strong className="text-[var(--text-primary)]">
                              <AnimatedNumber value={liveResult.results.length} />
                            </strong>{" "}
                            篇去重文献
                          </>
                        )}
                      </span>
                      <span>·</span>
                      <span>{tr("已查询:", "Queried:")}</span>
                      {liveResult.sourcesQueried.map((s) => (
                        <span
                          key={s}
                          className="rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-0.5 text-[10.5px] text-[var(--text-secondary)]"
                        >
                          {getPaperSourceLabel(s, tr)}
                        </span>
                      ))}
                    </div>
                    {liveResult.errors.length > 0 && (
                      <span className="text-[11px] text-[var(--amber,#f59e0b)]">
                        {tr("部分源限流/超时: {sources}", "Rate-limited/timed out: {sources}", {
                          sources: liveResult.errors.map((er) => er.source).join(", "),
                        })}
                      </span>
                    )}
                  </div>

                  {liveResult.results.length === 0 ? (
                    <div className="rounded-xl border border-dashed border-[var(--border-subtle)] bg-[var(--bg-surface)] py-12 text-center text-xs text-[var(--text-muted)]">
                      {tr(
                        "未检索到匹配论文，建议更换英文关键词或切换至「全领域」重试。",
                        "No matching papers found. Try different keywords or switch to All Fields.",
                      )}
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
                                    {getPaperSourceLabel(hit.source, tr)}
                                  </span>
                                  {hit.isPreprint && (
                                    <span className="rounded-md border border-purple-500/30 bg-purple-500/10 px-1.5 py-0.5 text-[10.5px] font-medium text-[var(--purple,#a855f7)]">
                                      {tr("[预印本]", "Preprint")}
                                    </span>
                                  )}
                                  {hit.isRetracted && (
                                    <span className="rounded-md border border-red-500/35 bg-red-500/10 px-1.5 py-0.5 text-[10.5px] font-semibold text-[var(--danger,#ef4444)]">
                                      {tr("[已撤稿]", "Retracted")}
                                    </span>
                                  )}
                                  {hit.venue && (
                                    <span className="max-w-[260px] truncate text-[11px] text-[var(--text-secondary)]">
                                      {hit.venue}
                                    </span>
                                  )}
                                  {(hit.publishedDate || hit.year) && (
                                    <span className="inline-flex items-center gap-1 text-[11px] tabular-nums text-[var(--text-muted)]">
                                      <span>·</span>
                                      <PaperDateText
                                        publishedDate={hit.publishedDate}
                                        year={hit.year}
                                      />
                                    </span>
                                  )}
                                  {hit.citationCount !== null && hit.citationCount > 0 && (
                                    <span className="rounded bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[10.5px] tabular-nums text-[var(--text-secondary)]">
                                      {isEn ? (
                                        <>
                                          <AnimatedNumber value={hit.citationCount} localeString /> cites
                                        </>
                                      ) : (
                                        <>
                                          被引 <AnimatedNumber value={hit.citationCount} localeString />
                                        </>
                                      )}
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
                                  {tr("详情 / OA PDF / 引用", "Details / OA PDF / Cite")}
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
                                    {tr("收录", "Capture")}
                                  </button>
                                  {(hit.url || hit.doi) && (
                                    <button
                                      type="button"
                                      onClick={() =>
                                        void openExternalUrl(
                                          hit.url || `https://doi.org/${hit.doi}`,
                                        )
                                      }
                                      title={tr("打开论文主页", "Open paper page")}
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
                  {tr("巡检与同步记录", "Patrol & Sync History")}
                </h2>
                <button
                  type="button"
                  onClick={() => setPatrolDrawerOpen(true)}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent)] px-3.5 py-1.5 text-xs font-medium text-white"
                >
                  <Radar className="h-3.5 w-3.5" />
                  {tr("发起新巡检", "New Patrol")}
                </button>
              </div>

              {patrolRuns.length === 0 ? (
                <div className="rounded-xl border border-dashed border-[var(--border-subtle)] bg-[var(--bg-surface)] py-14 text-center text-xs text-[var(--text-muted)]">
                  {tr("暂无巡检记录", "No patrol runs yet")}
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
                                ? tr("已完成", "Completed")
                                : run.status === "running"
                                  ? tr("进行中", "Running")
                                  : run.status === "cancelled"
                                    ? tr("已取消", "Cancelled")
                                    : tr("失败", "Failed")}
                            </span>
                            <span className="rounded-md bg-[var(--bg-elevated)] px-2 py-0.5 text-[11px] font-medium text-[var(--text-secondary)]">
                              {run.mode === "native_rag"
                                ? tr("Native RAG 多源巡检", "Native RAG Patrol")
                                : run.mode === "codex"
                                  ? tr("AI 深度巡检", "AI Deep Patrol")
                                  : run.mode === "hybrid"
                                    ? tr("混合巡检", "Hybrid Patrol")
                                    : tr("PubMed + OpenAlex 同步", "PubMed + OpenAlex Sync")}
                            </span>
                            <span className="text-xs font-medium text-[var(--text-primary)] tabular-nums">
                              {isEn ? (
                                <>
                                  <AnimatedNumber value={run.scholarsChecked} /> scholars ·{" "}
                                  <AnimatedNumber value={run.newPapersCount} /> new
                                </>
                              ) : (
                                <>
                                  检查 <AnimatedNumber value={run.scholarsChecked} /> 位学者 · 新增{" "}
                                  <AnimatedNumber value={run.newPapersCount} /> 篇
                                </>
                              )}
                            </span>
                          </div>
                          <div className="flex items-center gap-2 text-xs text-[var(--text-muted)]">
                            <Clock className="h-3.5 w-3.5" />
                            <span className="tabular-nums">{fmtDateTime(run.startedAt)}</span>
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
                                {tr("错误信息：{msg}", "Error: {msg}", { msg: run.errorMessage })}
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
                                {tr("本次同步无附加 Markdown 报告。", "No Markdown report attached to this sync run.")}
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
                    {isEn ? (
                      <>
                        Grade {getPaperGrade(drawerPaper.relevanceScore)} ·{" "}
                        <AnimatedNumber value={Math.round(drawerPaper.relevanceScore)} />
                      </>
                    ) : (
                      <>
                        {getPaperGrade(drawerPaper.relevanceScore)} 级 ·{" "}
                        <AnimatedNumber value={Math.round(drawerPaper.relevanceScore)} /> 分
                      </>
                    )}
                  </span>
                  <span className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 py-0.5 text-[11px] font-medium text-[var(--text-secondary)]">
                    {getPaperSourceLabel(drawerPaper.source, tr)}
                  </span>
                  {detectPreprintPaper(drawerPaper, previewMeta) && (
                    <span className="rounded-md border border-purple-500/30 bg-purple-500/10 px-2 py-0.5 text-[11px] font-medium text-[var(--purple,#a855f7)]">
                      {tr("[预印本]", "Preprint")}
                    </span>
                  )}
                  {detectRetractedPaper(drawerPaper, previewMeta) && (
                    <span className="rounded-md border border-red-500/35 bg-red-500/10 px-2 py-0.5 text-[11px] font-semibold text-[var(--danger,#ef4444)]">
                      {tr("[已撤稿]", "Retracted")}
                    </span>
                  )}
                  <PaperDateText
                    publishedDate={drawerPaper.publishedDate}
                    year={drawerPaper.year}
                    createdAt={drawerPaper.createdAt}
                    className="text-xs text-[var(--text-muted)]"
                  />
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
                  {drawerPaper.authors.join(", ") || drawerPaper.scholarName || tr("未知作者", "Unknown authors")}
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
                    {tr("要点", "Key Takeaway")}
                  </div>
                  <p className="text-xs leading-relaxed text-[var(--text-primary)]">
                    {drawerPaper.keyTakeaway}
                  </p>
                </div>
              )}

              {drawerPaper.aiSummary && (
                <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3.5">
                  <div className="mb-1.5 text-xs font-semibold text-[var(--text-primary)]">
                    {tr("速览", "AI Summary")}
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
                    {tr("摘要", "Abstract")}
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <AiModelSelector
                      variant="inline"
                      align="right"
                      value={translateModel}
                      onChange={setTranslateModel}
                      disabled={translatingPaperId === drawerPaper.id}
                      placeholder={tr("默认 AI", "Default AI")}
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
                          ? tr("使用 {model} 翻译摘要为中文", "Translate abstract to Chinese with {model}", {
                              model: translateModel || tr("当前默认 AI", "default AI"),
                            })
                          : tr("暂无原文摘要可翻译", "No abstract available to translate")
                      }
                      className="inline-flex h-7 items-center gap-1.5 rounded-lg border border-[var(--accent)]/40 bg-[var(--accent-soft)] px-2.5 text-[11.5px] font-medium text-[var(--accent)] transition-colors hover:bg-[var(--accent)] hover:text-white disabled:cursor-not-allowed disabled:opacity-45"
                    >
                      {translatingPaperId === drawerPaper.id ? (
                        <>
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          {tr("翻译中...", "Translating...")}
                        </>
                      ) : (
                        <>
                          <Languages className="h-3.5 w-3.5" />
                          {drawerPaper.abstractZh?.trim()
                            ? tr("重新翻译", "Retranslate")
                            : tr("AI 翻译中文", "Translate Abstract")}
                        </>
                      )}
                    </button>
                  </div>
                </div>
                <p className="whitespace-pre-wrap text-xs leading-relaxed text-[var(--text-secondary)]">
                  {drawerPaper.abstractText ||
                    tr("暂无摘要数据，可点击下方链接访问原文页面。", "No abstract available. Open the original page below.")}
                </p>
              </div>

              <MotionCollapse open={translateError?.paperId === drawerPaper.id}>
                <div className="flex items-start justify-between gap-2 rounded-xl border border-red-500/35 bg-red-500/10 px-3.5 py-2.5 text-xs text-[var(--danger,#ef4444)]">
                  <span className="flex items-start gap-2">
                    <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                    <span>
                      {tr("摘要翻译失败：{msg}", "Translation failed: {msg}", {
                        msg: translateError?.message || "",
                      })}
                    </span>
                  </span>
                  <button
                    type="button"
                    onClick={() => setTranslateError(null)}
                    className="rounded p-0.5 hover:bg-red-500/15"
                    aria-label={tr("关闭错误提示", "Dismiss error")}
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
                      <span>{tr("中文摘要（AI 翻译）", "Chinese Abstract (AI)")}</span>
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
                            {tr("已复制", "Copied")}
                          </>
                        ) : (
                          <>
                            <Copy className="h-3 w-3" />
                            {tr("复制译文", "Copy")}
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
                        {tr("重新翻译", "Retranslate")}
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
                      {tr("打开论文主页", "Paper Page")}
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
                      {tr("打开 PDF", "Open PDF")}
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
                    {resolvingOa ? tr("解析 OA 源...", "Finding PDF...") : tr("获取 OA PDF", "Find PDF")}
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
                      {tr("导出引用", "Export Citation")}
                      <ChevronDown
                        className={`h-3 w-3 opacity-70 transition-transform ${citationMenuOpen ? "rotate-180" : ""}`}
                      />
                    </button>

                    <MotionPopover
                      open={citationMenuOpen}
                      origin="bottom"
                      className="orion-glass-popover absolute right-0 bottom-full z-30 mb-1.5 w-36 overflow-hidden rounded-xl p-1"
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
                          <span>{tr("OA PDF 解析结果", "OA PDF Result")}</span>
                          {oaResult.resolved && oaResult.source && (
                            <span className="rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10.5px] font-medium text-[var(--emerald,#10b981)]">
                              {getOaSourceLabel(oaResult.source, tr)}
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
                              {tr("直接打开 OA PDF", "Open OA PDF")}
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
                              {downloadingOa
                                ? tr("下载校验中...", "Downloading & verifying...")
                                : tr("保存已校验 PDF 到目录", "Save Verified PDF")}
                            </button>
                          </div>
                        </>
                      ) : (
                        <p className="text-[var(--text-muted)]">
                          {oaResult.message ||
                            tr(
                              "未在 PMC / Unpaywall / OpenAlex / CrossRef / arXiv 发现免费公开获取 (OA) PDF。",
                              "No open-access PDF found across PMC, Unpaywall, OpenAlex, CrossRef, or arXiv.",
                            )}
                        </p>
                      )}

                      <MotionCollapse open={Boolean(downloadResult)}>
                        {downloadResult && (
                          <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-[11.5px] text-[var(--emerald,#10b981)]">
                            <div className="font-semibold">
                              {tr("已通过 %PDF- 校验并保存：{file}（{size}）", "Verified (%PDF-) & saved: {file} ({size})", {
                                file: downloadResult.filename,
                                size: formatBytesCompact(downloadResult.bytesWritten),
                              })}
                            </div>
                            <div className="mt-0.5 truncate font-mono text-[10.5px] opacity-85">
                              {tr("路径：{path}", "Path: {path}", { path: downloadResult.savedPath })}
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
                            {tr("引用格式 ({fmt})", "Citation ({fmt})", {
                              fmt: citationResult.format.toUpperCase(),
                            })}
                          </span>
                          <span className="rounded bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[10px] text-[var(--text-muted)]">
                            {citationResult.usedOnlineCsl ? "CrossRef CSL" : tr("本地生成", "Local")}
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
                                {tr("已复制", "Copied")}
                              </>
                            ) : (
                              <>
                                <Copy className="h-3 w-3" />
                                {tr("复制", "Copy")}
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
                    {tr("收录到论文清单", "Capture to Papers")}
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
                      {drawerPaper.isStarred ? tr("已星标", "Starred") : tr("星标", "Star")}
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
                      {drawerPaper.isRead ? tr("已读", "Read") : tr("标为已读", "Mark Read")}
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
                {savedIdeaIds.has(drawerPaper.id)
                  ? tr("已转存 Idea", "Saved to Ideas")
                  : tr("+ 转存 Idea", "+ Save as Idea")}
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
          className="orion-glass-surface pointer-events-auto flex flex-wrap items-center gap-2 rounded-2xl px-3.5 py-2"
        >
          <span className="inline-flex items-center gap-1.5 pr-1 text-xs font-medium text-[var(--text-primary)]">
            {isEn ? (
              <>
                <span>Selected</span>
                <span className="inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-[var(--accent)] px-1.5 text-[11px] font-bold text-white tabular-nums">
                  <AnimatedNumber value={selectedPaperIds.size} />
                </span>
              </>
            ) : (
              <>
                <span className="inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-[var(--accent)] px-1.5 text-[11px] font-bold text-white tabular-nums">
                  <AnimatedNumber value={selectedPaperIds.size} />
                </span>
                <span>已选</span>
              </>
            )}
          </span>
          <div className="h-4 w-px bg-[var(--border-subtle)]" />
          <button
            type="button"
            onClick={handleSelectAllFiltered}
            className="rounded-md px-2 py-1 text-xs text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            {allFilteredSelected
              ? tr("取消全选", "Deselect All")
              : tr("全选 ({n})", "Select All ({n})", { n: filteredPapers.length })}
          </button>
          {unreadFilteredIds.length > 0 && (
            <button
              type="button"
              onClick={handleSelectUnreadFiltered}
              className="rounded-md px-2 py-1 text-xs text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              {tr("仅选未读 ({n})", "Unread Only ({n})", { n: unreadFilteredIds.length })}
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
            {tr("标为已读", "Mark Read")}
          </button>
          <button
            type="button"
            disabled={batchUpdating}
            onClick={() => void handleBatchUpdateFlags({ isRead: false })}
            className="inline-flex h-7 items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 text-xs text-[var(--text-secondary)] transition-colors hover:border-[var(--accent)] hover:text-[var(--text-primary)] disabled:opacity-50"
          >
            {tr("标为未读", "Mark Unread")}
          </button>
          <button
            type="button"
            disabled={batchUpdating}
            onClick={() => void handleBatchUpdateFlags({ isStarred: true })}
            className="inline-flex h-7 items-center gap-1 rounded-lg border border-amber-500/35 bg-amber-500/10 px-2.5 text-xs text-amber-400 transition-colors hover:bg-amber-500/20 disabled:opacity-50"
          >
            <Star className="h-3 w-3" />
            {tr("批量星标", "Star Selected")}
          </button>
          <button
            type="button"
            onClick={handleClearSelection}
            title={tr("取消选择 (Esc)", "Cancel (Esc)")}
            className="rounded-lg p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </FloatingToolbar>
      </div>

      <ScholarManageModal
        open={manageOpen}
        onClose={() => {
          setManageOpen(false);
          setManagePrefillQuery(null);
        }}
        scholars={scholars}
        topics={topics}
        onChanged={loadAll}
        initialSearchMode={manageSearchMode}
        initialQuery={managePrefillQuery}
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
  totalUnreadCount: number;
  hiddenUnreadCount: number;
  batchUpdating: boolean;
  onMarkAllUnreadRead: () => void;
  onShowAllUnread: () => void;
  timeWindow: TimeWindowKey;
  onTimeWindowChange: (w: TimeWindowKey) => void;
  showTimeWindowControl: boolean;
  selectedScholarName: string | null;
  selectedTopic: string | null;
  selectedMonthKey: string | null;
  relevantOnly: boolean;
  onResetFilters: () => void;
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
  totalUnreadCount,
  hiddenUnreadCount,
  batchUpdating,
  onMarkAllUnreadRead,
  onShowAllUnread,
  timeWindow,
  onTimeWindowChange,
  showTimeWindowControl,
  selectedScholarName,
  selectedTopic,
  selectedMonthKey,
  relevantOnly,
  onResetFilters,
  scholarAvatarById,
  scholarAvatarByName,
  avatarBustMap,
}: PaperListSectionProps) {
  const { isEn, tr } = useI18n();
  const [visibleLimit, setVisibleLimit] = useState(24);
  const visiblePapers = papers.slice(0, visibleLimit);
  const starredCount = useMemo(() => papers.filter((p) => p.isStarred).length, [papers]);
  const activeSelectUi = selectionMode || selectedIds.size > 0;
  const hasSecondaryFilters = Boolean(
    timeWindow !== "all" ||
      selectedScholarName ||
      selectedTopic ||
      selectedMonthKey ||
      relevantOnly ||
      unreadOnly ||
      starredOnly ||
      searchQuery.trim(),
  );

  return (
    <section className="space-y-3.5 pb-12">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="text-sm font-semibold text-[var(--text-primary)]">
            {tr("论文卡片", "Papers")}
          </h2>
          <span className="rounded-full bg-[var(--bg-elevated)] px-2 py-0.5 text-[11px] tabular-nums text-[var(--text-muted)]">
            <AnimatedNumber value={papers.length} />
            {!isEn && " 篇"}
          </span>
          {showTimeWindowControl && (
            <div className="flex items-center rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-0.5 text-[11.5px]">
              {(
                [
                  { key: "30d", label: tr("30 天", "30d") },
                  { key: "90d", label: tr("90 天", "90d") },
                  { key: "1y", label: tr("1 年", "1y") },
                  { key: "all", label: tr("全部", "All") },
                ] as const
              ).map((item) => {
                const active = timeWindow === item.key;
                return (
                  <button
                    key={item.key}
                    type="button"
                    onClick={() => onTimeWindowChange(item.key)}
                    className={`rounded-md px-2 py-0.5 font-medium transition-colors ${
                      active
                        ? "bg-[var(--bg-elevated)] text-[var(--text-primary)] shadow-xs"
                        : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    {item.label}
                  </button>
                );
              })}
            </div>
          )}
          {showTimeWindowControl &&
            (selectedScholarName || selectedTopic || selectedMonthKey || relevantOnly) && (
              <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                {selectedScholarName && (
                  <span className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 py-0.5 text-[var(--text-secondary)]">
                    {selectedScholarName}
                  </span>
                )}
                {selectedTopic && (
                  <span className="rounded-md border border-[var(--accent)]/35 bg-[var(--accent-soft)] px-2 py-0.5 text-[var(--accent)]">
                    {selectedTopic}
                  </span>
                )}
                {selectedMonthKey && (
                  <span className="rounded-md border border-orange-500/35 bg-orange-500/10 px-2 py-0.5 text-[var(--amber,#f97316)]">
                    {selectedMonthKey}
                  </span>
                )}
                {relevantOnly && (
                  <span className="rounded-md border border-orange-500/35 bg-orange-500/10 px-2 py-0.5 text-[var(--amber,#f97316)]">
                    {tr("触及我的课题", "Topic Hits")}
                  </span>
                )}
                <button
                  type="button"
                  onClick={onResetFilters}
                  className="text-[var(--accent)] hover:underline"
                >
                  {tr("清除筛选", "Reset")}
                </button>
              </div>
            )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="relative">
            <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => onSearchQueryChange(e.target.value)}
              placeholder={tr("检索标题 / 作者 / 期刊...", "Filter title, author, journal...")}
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
            {tr("仅未读", "Unread")}
            <span className="tabular-nums opacity-75">
              (<AnimatedNumber value={totalUnreadCount} />)
            </span>
          </button>
          {totalUnreadCount > 0 && (
            <button
              type="button"
              data-ripple="true"
              disabled={batchUpdating}
              onClick={onMarkAllUnreadRead}
              title={tr(
                "将全部 {n} 篇未读论文（含当前筛选范围外）一键标为已读",
                "Mark all {n} unread papers (including outside current filters) as read",
                { n: totalUnreadCount },
              )}
              className="inline-flex h-8 items-center gap-1 rounded-lg border border-emerald-500/35 bg-emerald-500/10 px-2.5 text-xs font-medium text-[var(--emerald,#10b981)] tabular-nums transition-colors hover:bg-emerald-500/20 disabled:opacity-50"
            >
              {batchUpdating ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <CheckCircle2 className="h-3.5 w-3.5" />
              )}
              {tr("全部已读 ({n})", "Mark All Read ({n})", { n: totalUnreadCount })}
            </button>
          )}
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
            {tr("星标", "Starred")}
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
                {activeSelectUi ? tr("退出多选", "Cancel") : tr("多选", "Select")}
              </button>
              {activeSelectUi && (
                <>
                  <button
                    type="button"
                    onClick={onSelectAll}
                    className="h-8 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 text-xs text-[var(--text-secondary)] transition-colors hover:border-[var(--accent)] hover:text-[var(--text-primary)]"
                  >
                    {allSelected
                      ? tr("取消全选", "Deselect All")
                      : tr("全选 ({n})", "Select All ({n})", { n: papers.length })}
                  </button>
                  {unreadFilteredCount > 0 && (
                    <button
                      type="button"
                      onClick={onSelectUnread}
                      className="h-8 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 text-xs text-[var(--text-secondary)] transition-colors hover:border-[var(--accent)] hover:text-[var(--text-primary)]"
                    >
                      {tr("仅选未读 ({n})", "Unread Only ({n})", { n: unreadFilteredCount })}
                    </button>
                  )}
                </>
              )}
            </>
          )}
        </div>
      </div>

      {hiddenUnreadCount > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-500/35 bg-amber-500/10 px-3.5 py-2 text-xs text-[var(--amber,#f59e0b)]">
          <span className="inline-flex items-center gap-2">
            <AlertCircle className="h-3.5 w-3.5 shrink-0" />
            <span>
              {tr(
                "另有 {hidden} 篇未读论文被当前筛选条件隐藏（全库共 {total} 篇未读）",
                "{hidden} more unread paper(s) hidden by current filters ({total} unread total)",
                { hidden: hiddenUnreadCount, total: totalUnreadCount },
              )}
            </span>
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onShowAllUnread}
              className="rounded-md border border-amber-500/40 bg-[var(--bg-surface)] px-2.5 py-1 text-[11.5px] font-medium text-[var(--text-primary)] transition-colors hover:border-[var(--accent)]"
            >
              {tr("查看全部未读", "Show All Unread")}
            </button>
            <button
              type="button"
              disabled={batchUpdating}
              onClick={onMarkAllUnreadRead}
              className="rounded-md bg-[var(--accent)] px-2.5 py-1 text-[11.5px] font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-50"
            >
              {tr("全部标为已读", "Mark All Read")}
            </button>
          </div>
        </div>
      )}

      {papers.length === 0 ? (
        <div className="space-y-2.5 rounded-xl border border-dashed border-[var(--border-subtle)] bg-[var(--bg-surface)] py-14 text-center text-xs text-[var(--text-muted)]">
          <div>{tr("当前筛选条件下暂无论文", "No papers match the current filters")}</div>
          {hasSecondaryFilters && (
            <button
              type="button"
              onClick={onResetFilters}
              className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-1 text-xs font-medium text-[var(--text-primary)] hover:border-[var(--accent)]"
            >
              {tr("重置全部筛选", "Reset All Filters")}
            </button>
          )}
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
                {tr("加载更多（剩余 {n} 篇）", "Load more ({n} remaining)", {
                  n: papers.length - visibleLimit,
                })}
              </button>
            </div>
          )}
        </>
      )}
    </section>
  );
}

export default ScholarsPage;
