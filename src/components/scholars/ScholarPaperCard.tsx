import { useCallback, useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  Calendar,
  Check,
  CheckCircle2,
  Clock,
  ExternalLink,
  Eye,
  Languages,
  Lightbulb,
  Star,
} from "lucide-react";
import type { ScholarPaper } from "../../types/orion";
import { resolvePaperDateMeta } from "../../lib/paperDate";
import { openExternalUrl } from "../../lib/tauri";
import { useI18n } from "../I18nContext";
import { AnimatedNumber, CheckBounce, SPRING_SNAPPY, motion } from "../Motion";
import { JournalBadges } from "./JournalBadges";
import { ScholarAvatar } from "./ScholarAvatar";
import { getPaperGrade } from "./useOrionTheme";

interface PaperDateTextProps {
  publishedDate?: string | null;
  year?: number | null;
  createdAt?: string | null;
  className?: string;
  focusable?: boolean;
}

interface TooltipCoords {
  left: number;
  top: number;
  placeAbove: boolean;
}

export function PaperDateText({
  publishedDate,
  year,
  createdAt,
  className = "",
  focusable = true,
}: PaperDateTextProps) {
  const { locale } = useI18n();
  const meta = resolvePaperDateMeta({ publishedDate, year, createdAt }, locale);
  const triggerRef = useRef<HTMLSpanElement | null>(null);
  const tooltipId = useId();
  const [open, setOpen] = useState(false);
  const [coords, setCoords] = useState<TooltipCoords | null>(null);

  const updatePosition = useCallback(() => {
    const el = triggerRef.current;
    if (!el || typeof window === "undefined") return;
    const rect = el.getBoundingClientRect();
    const placeAbove = rect.top >= 84;
    const left = Math.max(8, Math.min(rect.left, window.innerWidth - 280));
    const top = placeAbove ? rect.top - 8 : rect.bottom + 8;
    setCoords({ left, top, placeAbove });
  }, []);

  const showTooltip = useCallback(() => {
    updatePosition();
    setOpen(true);
  }, [updatePosition]);

  const hideTooltip = useCallback(() => {
    setOpen(false);
  }, []);

  useEffect(() => {
    if (!open) return;
    const onScrollOrResize = () => setOpen(false);
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    window.addEventListener("scroll", onScrollOrResize, true);
    window.addEventListener("resize", onScrollOrResize);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("scroll", onScrollOrResize, true);
      window.removeEventListener("resize", onScrollOrResize);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  return (
    <>
      <span
        ref={triggerRef}
        title={open ? undefined : meta.titleText}
        tabIndex={focusable ? 0 : undefined}
        aria-describedby={open ? tooltipId : undefined}
        onMouseEnter={showTooltip}
        onMouseLeave={hideTooltip}
        onFocus={focusable ? showTooltip : undefined}
        onBlur={focusable ? hideTooltip : undefined}
        className={`cursor-help border-b border-dotted border-transparent transition-colors hover:border-[var(--text-muted)] focus-visible:border-[var(--accent)] focus-visible:outline-none ${className}`}
      >
        {meta.label}
      </span>
      {open &&
        coords &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            id={tooltipId}
            role="tooltip"
            className="pointer-events-none fixed z-[9999] max-w-[272px] rounded-lg border px-2.5 py-2 text-[11.5px] leading-snug"
            style={{
              left: coords.left,
              top: coords.top,
              transform: coords.placeAbove ? "translateY(-100%)" : undefined,
              backgroundColor: "var(--bg-elevated)",
              borderColor: "var(--border-strong)",
              color: "var(--text-primary)",
              boxShadow: "var(--shadow-popover)",
            }}
          >
            <div className="flex items-center gap-1.5 font-medium tabular-nums">
              <Calendar className="h-3 w-3 shrink-0 text-[var(--accent)]" />
              <span>{meta.publishedLine}</span>
            </div>
            {meta.collectedLine && (
              <div className="mt-1 flex items-center gap-1.5 tabular-nums text-[var(--text-secondary)]">
                <Clock className="h-3 w-3 shrink-0 text-[var(--text-muted)]" />
                <span>{meta.collectedLine}</span>
              </div>
            )}
          </div>,
          document.body,
        )}
    </>
  );
}

interface ScholarPaperCardProps {
  paper: ScholarPaper;
  onPreview: (paper: ScholarPaper) => void;
  onToggleStar: (paper: ScholarPaper) => void;
  onToggleRead: (paper: ScholarPaper) => void;
  onSaveAsIdea: (paper: ScholarPaper) => void;
  savingIdeaId: string | null;
  savedIdeaIds: Set<string>;
  selected?: boolean;
  selectionMode?: boolean;
  onToggleSelect?: (paper: ScholarPaper, shiftKey: boolean) => void;
  scholarAvatarUrl?: string | null;
  scholarAvatarBust?: number;
}

export function ScholarPaperCard({
  paper,
  onPreview,
  onToggleStar,
  onToggleRead,
  onSaveAsIdea,
  savingIdeaId,
  savedIdeaIds,
  selected = false,
  selectionMode = false,
  onToggleSelect,
  scholarAvatarUrl,
  scholarAvatarBust,
}: ScholarPaperCardProps) {
  const { tr } = useI18n();
  const grade = getPaperGrade(paper.relevanceScore);
  const pubYearMatch = /^(\d{4})/.exec((paper.publishedDate || "").trim());
  const yearLabel = paper.year ?? (pubYearMatch ? pubYearMatch[1] : "");
  const hasAbstract = Boolean(paper.abstractText && paper.abstractText.trim().length > 24);
  const targetUrl = paper.url || (paper.doi ? `https://doi.org/${paper.doi}` : "");
  const isSavedIdea = savedIdeaIds.has(paper.id);
  const isSavingIdea = savingIdeaId === paper.id;

  const lowerSource = (paper.source || "").toLowerCase();
  const lowerVenue = (paper.venue || "").toLowerCase();
  const lowerTitle = (paper.title || "").toLowerCase();
  const isPreprint =
    lowerSource === "arxiv" ||
    lowerSource === "biorxiv" ||
    lowerSource === "medrxiv" ||
    lowerVenue.includes("arxiv") ||
    lowerVenue.includes("biorxiv") ||
    lowerVenue.includes("medrxiv") ||
    lowerVenue.includes("preprint");
  const isRetracted =
    lowerTitle.includes("retracted:") ||
    lowerTitle.includes("[retracted]") ||
    lowerVenue.includes("retracted");

  const sourceLabelMap: Record<string, string> = {
    pubmed: "PubMed",
    europepmc: "Europe PMC",
    openalex: "OpenAlex",
    crossref: "CrossRef",
    arxiv: "arXiv",
    biorxiv: "bioRxiv",
    medrxiv: "medRxiv",
    semantic_scholar: "Semantic Scholar",
    native_rag: "Native RAG",
    codex: tr("AI 巡检", "AI Patrol"),
    manual: tr("手动捕捉", "Manual Capture"),
  };
  const sourceLabel = sourceLabelMap[lowerSource] ?? (paper.source || "OpenAlex");

  const gradeBadgeClass =
    grade === "A"
      ? "bg-sky-500/95 text-white shadow-sm"
      : grade === "B"
        ? "bg-blue-500/90 text-white shadow-sm"
        : "bg-slate-600/90 text-slate-100 shadow-sm";

  function handleCoverClick(e: React.MouseEvent) {
    if (selectionMode && onToggleSelect) {
      e.preventDefault();
      onToggleSelect(paper, e.shiftKey);
      return;
    }
    onPreview(paper);
  }

  return (
    <article
      className={`orion-card-interactive group flex h-full flex-col overflow-hidden rounded-xl border transition-all ${
        selected
          ? "border-[var(--accent)] bg-[var(--bg-surface)] ring-2 ring-[var(--accent)]/35"
          : paper.isRead
            ? "border-[var(--border-subtle)] bg-[var(--bg-surface)]/80"
            : "border-[var(--border-subtle)] bg-[var(--bg-surface)]"
      }`}
    >
      {/* Stylized Manuscript Cover Preview Header */}
      <div
        onClick={handleCoverClick}
        className="relative h-36 cursor-pointer overflow-hidden border-b border-[var(--border-subtle)] select-none"
      >
        {hasAbstract ? (
          <div className="relative h-full w-full bg-[#fafafa] px-5 py-3.5 text-[#111827] transition-transform duration-300 group-hover:scale-[1.015]">
            <span
              className="pointer-events-none absolute bottom-2 left-1.5 text-[9px] font-medium tracking-widest text-slate-400"
              style={{ writingMode: "vertical-rl", transform: "rotate(180deg)" }}
            >
              {yearLabel}
            </span>
            <div className="mx-auto max-w-[92%] text-center">
              <div className="line-clamp-2 font-serif text-[11px] font-bold leading-snug text-slate-900">
                {paper.title}
              </div>
              <div className="mt-1 truncate text-[8.5px] text-slate-600">
                {paper.authors.slice(0, 4).join("  ·  ")}
                {paper.authors.length > 4 ? " et al." : ""}
              </div>
              {(paper.journalMetrics?.canonicalName || paper.venue) && (
                <div className="mt-0.5 truncate text-[8px] italic text-slate-500">
                  {paper.journalMetrics?.canonicalName || paper.venue}
                </div>
              )}
            </div>
            <div className="mt-2.5 grid grid-cols-2 gap-2.5 border-t border-slate-200/90 pt-2 font-serif text-[7px] leading-[1.35] text-slate-600">
              <p className="line-clamp-4">
                <strong className="text-slate-800">Abstract—</strong>
                {paper.abstractText.slice(0, 220)}
              </p>
              <p className="line-clamp-4">
                {paper.abstractText.slice(220, 460) || paper.aiSummary || paper.keyTakeaway || ""}
              </p>
            </div>
            <div className="pointer-events-none absolute inset-x-0 bottom-0 h-5 bg-gradient-to-t from-black/10 to-transparent" />
          </div>
        ) : (
          <div className="flex h-full w-full flex-col justify-end bg-gradient-to-br from-[#242424] via-[#1a1a1a] to-[#121212] p-4 text-white">
            <div className="text-lg font-bold tracking-tight text-white/90">
              {paper.venue ? paper.venue.slice(0, 22) : paper.source.toUpperCase()}
            </div>
            <div className="mt-1 line-clamp-2 text-[11px] text-slate-300/80">
              {paper.keyTakeaway || paper.aiSummary || paper.authors.slice(0, 3).join(", ")}
            </div>
          </div>
        )}

        {/* Grade & Score + Unread dot (Top-Left) */}
        <div className="absolute top-2.5 left-2.5 flex items-center gap-1.5">
          <span
            title={tr("相关性评分: {score} / 100", "Relevance score: {score} / 100", {
              score: Math.round(paper.relevanceScore),
            })}
            className={`inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-xs font-bold ${gradeBadgeClass}`}
          >
            <span>{grade}</span>
            <span className="text-[10px] font-medium opacity-85">
              <AnimatedNumber value={Math.round(paper.relevanceScore)} />
            </span>
          </span>
          {!paper.isRead && (
            <span
              title={tr("未读", "Unread")}
              className="h-2 w-2 rounded-full bg-[#3b82f6] ring-2 ring-white/85 shadow-xs"
            />
          )}
        </div>

        {/* Multi-select Checkbox (Top-Right) */}
        {onToggleSelect && (
          <button
            type="button"
            aria-label={selected ? tr("取消选择该论文", "Deselect paper") : tr("选择该论文", "Select paper")}
            aria-pressed={selected}
            title={
              selected
                ? tr("取消选择 (支持 Shift 连选)", "Deselect (Shift+Click for range)")
                : tr("勾选 (支持 Shift 连选)", "Select (Shift+Click for range)")
            }
            onClick={(e) => {
              e.stopPropagation();
              onToggleSelect(paper, e.shiftKey);
            }}
            className={`absolute top-2.5 right-2.5 flex h-6 w-6 items-center justify-center rounded-md border shadow-sm transition-all ${
              selected
                ? "border-[var(--accent)] bg-[var(--accent)] text-white opacity-100"
                : selectionMode
                  ? "border-slate-400/80 bg-white/95 text-transparent opacity-100 hover:border-[var(--accent)]"
                  : "border-slate-400/75 bg-white/90 text-transparent opacity-0 group-hover:opacity-100 hover:border-[var(--accent)]"
            }`}
          >
            <CheckBounce checked={selected}>
              <Check className="h-3.5 w-3.5 stroke-[2.75]" />
            </CheckBounce>
          </button>
        )}
      </div>

      {/* Card Body */}
      <div className="flex flex-1 flex-col p-3.5">
        <button
          type="button"
          onClick={() => onPreview(paper)}
          className="line-clamp-2 text-left text-sm font-semibold leading-snug text-[var(--text-primary)] transition-colors hover:text-[var(--accent)]"
        >
          {paper.title}
        </button>

        {/* Relative time + Scholar avatar pill */}
        <div className="mt-2 flex flex-wrap items-center gap-1.5 text-xs text-[var(--text-muted)]">
          <PaperDateText
            publishedDate={paper.publishedDate}
            year={paper.year}
            createdAt={paper.createdAt}
          />
          {paper.scholarName && (
            <>
              <span>·</span>
              <span className="inline-flex items-center gap-1.5 text-[var(--text-secondary)]">
                <ScholarAvatar
                  name={paper.scholarName}
                  avatarUrl={scholarAvatarUrl}
                  cacheBust={scholarAvatarBust}
                  size="xs"
                />
                <span className="max-w-[140px] truncate">{paper.scholarName}</span>
              </span>
            </>
          )}
        </div>

        {/* Journal Name + Partition (CAS/JCR) + Impact Factor Badges */}
        {(paper.venue || paper.journalMetrics) && (
          <JournalBadges
            venue={paper.venue}
            metrics={paper.journalMetrics}
            variant="card"
            className="mt-2"
          />
        )}

        {/* Matched Topic Pills */}
        <div className="mt-2.5 flex flex-wrap gap-1.5">
          {paper.matchedTopics.slice(0, 3).map((topic, idx) => (
            <span
              key={topic}
              className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] ${
                idx === 0
                  ? "border-orange-500/35 bg-orange-500/10 text-[var(--amber,#f97316)]"
                  : "border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-secondary)]"
              }`}
            >
              {idx === 0 && <span className="h-1.5 w-1.5 rounded-full bg-[#f97316]" />}
              {topic}
            </span>
          ))}
          {paper.matchedTopics.length === 0 && (
            <span className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 py-0.5 text-[11px] text-[var(--text-muted)]">
              {sourceLabel}
            </span>
          )}
          {isPreprint && (
            <span
              title={tr("预印本", "Preprint")}
              className="rounded-md border border-purple-500/30 bg-purple-500/10 px-1.5 py-0.5 text-[10.5px] font-medium text-[var(--purple,#a855f7)]"
            >
              {tr("[预印本]", "Preprint")}
            </span>
          )}
          {isRetracted && (
            <span
              title={tr("已撤稿", "Retracted")}
              className="rounded-md border border-red-500/35 bg-red-500/10 px-1.5 py-0.5 text-[10.5px] font-semibold text-[var(--danger,#ef4444)]"
            >
              {tr("[已撤稿]", "Retracted")}
            </span>
          )}
          {paper.abstractZh?.trim() && (
            <span
              title={tr("已有中文摘要", "Chinese abstract available")}
              className="inline-flex items-center gap-1 rounded-md border border-[var(--accent)]/30 bg-[var(--accent-soft)] px-1.5 py-0.5 text-[10.5px] font-medium text-[var(--accent)]"
            >
              <Languages className="h-2.5 w-2.5" />
              {tr("已译", "Translated")}
            </span>
          )}
        </div>

        {paper.keyTakeaway && (
          <p className="mt-2 line-clamp-2 text-xs leading-relaxed text-[var(--text-muted)]">
            {paper.keyTakeaway}
          </p>
        )}

        {/* Bottom Action Strip */}
        <div className="mt-auto flex items-center justify-between gap-2 border-t border-[var(--border-subtle)] pt-3">
          <div className="flex items-center gap-1.5">
            {targetUrl && (
              <button
                type="button"
                onClick={() => void openExternalUrl(targetUrl)}
                title={tr("打开原文", "Open original")}
                className="rounded-md p-1.5 text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <ExternalLink className="h-3.5 w-3.5" />
              </button>
            )}
            <button
              type="button"
              data-ripple=""
              onClick={() => onPreview(paper)}
              className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-[var(--accent)] transition-colors hover:bg-[var(--accent-soft)]"
            >
              <Eye className="h-3.5 w-3.5" />
              {tr("预览", "Preview")}
            </button>
            <motion.button
              type="button"
              whileTap={{ scale: 0.82 }}
              transition={SPRING_SNAPPY}
              onClick={() => onToggleStar(paper)}
              title={paper.isStarred ? tr("取消星标", "Unstar") : tr("星标", "Star")}
              className={`rounded-md p-1.5 transition-colors hover:bg-[var(--bg-hover)] ${
                paper.isStarred ? "text-amber-400" : "text-[var(--text-muted)]"
              }`}
            >
              <Star className={`h-3.5 w-3.5 ${paper.isStarred ? "fill-current" : ""}`} />
            </motion.button>
            <motion.button
              type="button"
              whileTap={{ scale: 0.85 }}
              transition={SPRING_SNAPPY}
              onClick={() => onToggleRead(paper)}
              title={paper.isRead ? tr("标为未读", "Mark unread") : tr("标为已读", "Mark read")}
              className={`rounded-md p-1.5 transition-colors hover:bg-[var(--bg-hover)] ${
                paper.isRead ? "text-[var(--emerald,#10b981)]" : "text-[var(--text-muted)]"
              }`}
            >
              <CheckCircle2 className="h-3.5 w-3.5" />
            </motion.button>
          </div>

          <button
            type="button"
            data-ripple=""
            disabled={isSavingIdea}
            onClick={() => onSaveAsIdea(paper)}
            className={`inline-flex items-center gap-1 rounded-md border px-2.5 py-1 text-xs font-medium transition-colors ${
              isSavedIdea
                ? "border-emerald-500/40 bg-emerald-500/10 text-[var(--emerald,#10b981)]"
                : "border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-secondary)] hover:border-[var(--accent)] hover:text-[var(--text-primary)]"
            }`}
          >
            {isSavedIdea ? (
              <>
                <Check className="h-3 w-3" />
                {tr("已存 Idea", "Saved")}
              </>
            ) : (
              <>
                <Lightbulb className="h-3 w-3" />
                {isSavingIdea ? tr("转存中...", "Saving...") : tr("+ 转存 Idea", "+ Idea")}
              </>
            )}
          </button>
        </div>
      </div>
    </article>
  );
}
