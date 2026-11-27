import {
  Check,
  CheckCircle2,
  ExternalLink,
  Eye,
  Languages,
  Lightbulb,
  Star,
} from "lucide-react";
import type { ScholarPaper } from "../../types/orion";
import { openExternalUrl } from "../../lib/tauri";
import { AnimatedNumber } from "../Motion";
import {
  formatRelativeDateZh,
  getInitials,
  getPaperGrade,
} from "./useOrionTheme";

interface ScholarPaperCardProps {
  paper: ScholarPaper;
  onPreview: (paper: ScholarPaper) => void;
  onToggleStar: (paper: ScholarPaper) => void;
  onToggleRead: (paper: ScholarPaper) => void;
  onSaveAsIdea: (paper: ScholarPaper) => void;
  savingIdeaId: string | null;
  savedIdeaIds: Set<string>;
}

export function ScholarPaperCard({
  paper,
  onPreview,
  onToggleStar,
  onToggleRead,
  onSaveAsIdea,
  savingIdeaId,
  savedIdeaIds,
}: ScholarPaperCardProps) {
  const grade = getPaperGrade(paper.relevanceScore);
  const yearLabel = paper.year ?? (paper.publishedDate ? paper.publishedDate.slice(0, 4) : "2026");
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
    codex: "AI 巡检",
    manual: "手动捕捉",
  };
  const sourceLabel = sourceLabelMap[lowerSource] ?? (paper.source || "OpenAlex");

  const gradeBadgeClass =
    grade === "A"
      ? "bg-sky-500/95 text-white shadow-sm"
      : grade === "B"
        ? "bg-blue-500/90 text-white shadow-sm"
        : "bg-slate-600/90 text-slate-100 shadow-sm";

  return (
    <article
      className={`orion-card-hover group flex flex-col overflow-hidden rounded-xl border ${
        paper.isRead
          ? "border-[var(--border-subtle)] bg-[var(--bg-surface)]/80"
          : "border-[var(--border-subtle)] bg-[var(--bg-surface)]"
      }`}
    >
      {/* Stylized Manuscript Cover Preview Header (Ref 3 visual signature) */}
      <div
        onClick={() => onPreview(paper)}
        className="relative h-36 cursor-pointer overflow-hidden border-b border-[var(--border-subtle)] select-none"
      >
        {hasAbstract ? (
          <div className="relative h-full w-full bg-[#fafafa] px-5 py-3.5 text-[#111827] transition-transform duration-300 group-hover:scale-[1.015]">
            {/* Vertical Year Watermark on left margin */}
            <span
              className="pointer-events-none absolute bottom-2 left-1.5 text-[9px] font-medium tracking-widest text-slate-400"
              style={{ writingMode: "vertical-rl", transform: "rotate(180deg)" }}
            >
              {yearLabel}
            </span>
            {/* Faux academic header */}
            <div className="mx-auto max-w-[92%] text-center">
              <div className="line-clamp-2 font-serif text-[11px] font-bold leading-snug text-slate-900">
                {paper.title}
              </div>
              <div className="mt-1 truncate text-[8.5px] text-slate-600">
                {paper.authors.slice(0, 4).join("  ·  ")}
                {paper.authors.length > 4 ? " et al." : ""}
              </div>
              {paper.venue && (
                <div className="mt-0.5 truncate text-[8px] italic text-slate-500">
                  {paper.venue}
                </div>
              )}
            </div>
            {/* 2-column abstract body excerpt */}
            <div className="mt-2.5 grid grid-cols-2 gap-2.5 border-t border-slate-200/90 pt-2 font-serif text-[7px] leading-[1.35] text-slate-600">
              <p className="line-clamp-4">
                <strong className="text-slate-800">Abstract—</strong>
                {paper.abstractText.slice(0, 220)}
              </p>
              <p className="line-clamp-4">
                {paper.abstractText.slice(220, 460) ||
                  paper.aiSummary ||
                  paper.keyTakeaway ||
                  "Structured academic manuscript preview rendered locally by Orion Studio."}
              </p>
            </div>
            {/* Subtle bottom paper fade */}
            <div className="pointer-events-none absolute inset-x-0 bottom-0 h-5 bg-gradient-to-t from-black/10 to-transparent" />
          </div>
        ) : (
          <div className="flex h-full w-full flex-col justify-end bg-gradient-to-br from-[#1f293d] via-[#1a2234] to-[#141824] p-4 text-slate-100">
            <div className="text-lg font-bold tracking-tight text-white/90">
              {paper.venue ? paper.venue.slice(0, 22) : paper.source.toUpperCase()}
            </div>
            <div className="mt-1 line-clamp-2 text-[11px] text-slate-300/80">
              {paper.keyTakeaway || paper.aiSummary || paper.authors.slice(0, 3).join(", ")}
            </div>
          </div>
        )}

        {/* Grade & Score Badge (Top-Left) */}
        <span
          title={`课题相关性评分: ${Math.round(paper.relevanceScore)} / 100`}
          className={`absolute top-2.5 left-2.5 inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-xs font-bold ${gradeBadgeClass}`}
        >
          <span>{grade}</span>
          <span className="text-[10px] font-medium opacity-85">
            <AnimatedNumber value={Math.round(paper.relevanceScore)} />
          </span>
        </span>

        {/* Unread indicator dot */}
        {!paper.isRead && (
          <span
            title="未读"
            className="absolute top-2.5 right-2.5 h-2 w-2 rounded-full bg-[#3b82f6] ring-2 ring-white/80"
          />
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

        {/* Relative time + Scholar pill + Venue */}
        <div className="mt-2 flex flex-wrap items-center gap-1.5 text-xs text-[var(--text-muted)]">
          <span>{formatRelativeDateZh(paper.publishedDate, paper.createdAt)}</span>
          {paper.scholarName && (
            <>
              <span>·</span>
              <span className="inline-flex items-center gap-1 text-[var(--text-secondary)]">
                <span className="inline-flex h-4 w-4 items-center justify-center rounded-full bg-[var(--accent-soft)] text-[9px] font-bold text-[var(--accent)]">
                  {getInitials(paper.scholarName)}
                </span>
                <span className="max-w-[120px] truncate">{paper.scholarName}</span>
              </span>
            </>
          )}
          {paper.venue && (
            <>
              <span>·</span>
              <span className="max-w-[130px] truncate">{paper.venue}</span>
            </>
          )}
        </div>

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
              title="预印本（未经同行评议）"
              className="rounded-md border border-purple-500/30 bg-purple-500/10 px-1.5 py-0.5 text-[10.5px] font-medium text-[var(--purple,#a855f7)]"
            >
              [预印本]
            </span>
          )}
          {isRetracted && (
            <span
              title="该文献存在撤稿标记，引用前请核实"
              className="rounded-md border border-red-500/35 bg-red-500/10 px-1.5 py-0.5 text-[10.5px] font-semibold text-[var(--danger,#ef4444)]"
            >
              [已撤稿]
            </span>
          )}
          {paper.abstractZh?.trim() && (
            <span
              title="已有中文摘要译文"
              className="inline-flex items-center gap-1 rounded-md border border-[var(--accent)]/30 bg-[var(--accent-soft)] px-1.5 py-0.5 text-[10.5px] font-medium text-[var(--accent)]"
            >
              <Languages className="h-2.5 w-2.5" />
              已译
            </span>
          )}
        </div>

        {/* Key takeaway preview if present */}
        {paper.keyTakeaway && (
          <p className="mt-2 line-clamp-2 text-xs leading-relaxed text-[var(--text-muted)]">
            {paper.keyTakeaway}
          </p>
        )}

        {/* Bottom Action Strip (Ref 3 exact actions) */}
        <div className="mt-auto flex items-center justify-between gap-2 border-t border-[var(--border-subtle)] pt-3">
          <div className="flex items-center gap-1.5">
            {targetUrl && (
              <button
                type="button"
                onClick={() => void openExternalUrl(targetUrl)}
                title="在浏览器打开原文"
                className="rounded-md p-1.5 text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <ExternalLink className="h-3.5 w-3.5" />
              </button>
            )}
            <button
              type="button"
              onClick={() => onPreview(paper)}
              className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-[var(--accent)] transition-colors hover:bg-[var(--accent-soft)]"
            >
              <Eye className="h-3.5 w-3.5" />
              预览
            </button>
            <button
              type="button"
              onClick={() => onToggleStar(paper)}
              title={paper.isStarred ? "取消星标" : "星标收藏"}
              className={`rounded-md p-1.5 transition-colors hover:bg-[var(--bg-hover)] ${
                paper.isStarred ? "text-amber-400" : "text-[var(--text-muted)]"
              }`}
            >
              <Star className={`h-3.5 w-3.5 ${paper.isStarred ? "fill-current" : ""}`} />
            </button>
            <button
              type="button"
              onClick={() => onToggleRead(paper)}
              title={paper.isRead ? "标为未读" : "标为已读"}
              className={`rounded-md p-1.5 transition-colors hover:bg-[var(--bg-hover)] ${
                paper.isRead ? "text-[var(--emerald,#10b981)]" : "text-[var(--text-muted)]"
              }`}
            >
              <CheckCircle2 className="h-3.5 w-3.5" />
            </button>
          </div>

          <button
            type="button"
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
                已存 Idea
              </>
            ) : (
              <>
                <Lightbulb className="h-3 w-3" />
                {isSavingIdea ? "转存中..." : "+ 转存 Idea"}
              </>
            )}
          </button>
        </div>
      </div>
    </article>
  );
}
