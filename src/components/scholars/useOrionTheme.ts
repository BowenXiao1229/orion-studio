import { useEffect, useState } from "react";
import { marked } from "marked";
import type { NavTab } from "../../types/orion";

export interface PageNavContext {
  zoteroItemKey?: string;
  ideaId?: string;
  sopId?: string;
  scholarsUnreadOnly?: boolean;
}

export interface PageProps {
  onNavigate: (tab: NavTab, ctx?: PageNavContext) => void;
  navContext?: PageNavContext;
}

export type ResolvedTheme = "dark" | "light";
export type ContrastPreference = "default" | "strong";

function readDomTheme(): ResolvedTheme {
  if (typeof document === "undefined") return "dark";
  const attr = document.documentElement.getAttribute("data-theme");
  if (attr === "light") return "light";
  if (attr === "dark") return "dark";
  if (typeof window !== "undefined" && window.matchMedia?.("(prefers-color-scheme: light)").matches) {
    return "light";
  }
  return "dark";
}

function readDomContrast(): ContrastPreference {
  if (typeof document === "undefined") return "default";
  return document.documentElement.getAttribute("data-contrast") === "strong" ? "strong" : "default";
}

export function useOrionTheme(): ResolvedTheme {
  const [theme, setTheme] = useState<ResolvedTheme>(readDomTheme);

  useEffect(() => {
    setTheme(readDomTheme());
    const observer = new MutationObserver(() => {
      setTheme(readDomTheme());
    });
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme", "data-contrast", "class"],
    });
    return () => observer.disconnect();
  }, []);

  return theme;
}

export function useOrionContrast(): ContrastPreference {
  const [contrast, setContrast] = useState<ContrastPreference>(readDomContrast);

  useEffect(() => {
    setContrast(readDomContrast());
    const observer = new MutationObserver(() => {
      setContrast(readDomContrast());
    });
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-contrast", "data-theme"],
    });
    return () => observer.disconnect();
  }, []);

  return contrast;
}

export function sanitizeHtml(html: string): string {
  if (!html) return "";
  return html
    .replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, "")
    .replace(/<iframe\b[^<]*(?:(?!<\/iframe>)<[^<]*)*<\/iframe>/gi, "")
    .replace(/<style\b[^<]*(?:(?!<\/style>)<[^<]*)*<\/style>/gi, "")
    .replace(/<(object|embed|form|meta|link)\b[^>]*>/gi, "")
    .replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "")
    .replace(/(href|src)\s*=\s*(["'])\s*(?:javascript|vbscript|data:text\/html):[^"']*\2/gi, '$1="#"');
}

export function renderMarkdownHtml(md: string): string {
  if (!md) return "";
  try {
    const raw = marked.parse(md, { async: false, gfm: true, breaks: true });
    return sanitizeHtml(raw);
  } catch {
    return md.replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/\n/g, "<br/>");
  }
}

export function formatNumberCompact(value: number): string {
  if (!Number.isFinite(value)) return "0";
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 100_000) return `${Math.round(value / 1_000)}K`;
  if (value >= 10_000) return `${(value / 1_000).toFixed(1)}K`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}K`;
  return String(value);
}

export function parsePaperTimestamp(publishedDate: string, createdAt: string, year: number | null): number {
  const raw = (publishedDate || "").trim();
  if (raw) {
    const normalized = raw.length === 7 ? `${raw}-01` : raw.length === 4 ? `${raw}-01-01` : raw;
    const t = Date.parse(normalized);
    if (!Number.isNaN(t)) return t;
  }
  if (year && year > 1900) {
    return Date.UTC(year, 0, 1);
  }
  const fallback = Date.parse(createdAt);
  return Number.isNaN(fallback) ? Date.now() : fallback;
}

export function formatRelativeDateZh(dateStr: string, fallbackCreatedAt?: string): string {
  const raw = (dateStr || fallbackCreatedAt || "").trim();
  if (!raw) return "近期";
  const normalized = raw.length === 7 ? `${raw}-01` : raw.length === 4 ? `${raw}-01-01` : raw;
  const ts = Date.parse(normalized);
  if (Number.isNaN(ts)) return raw.slice(0, 10);
  const diffDays = Math.floor((Date.now() - ts) / 86_400_000);
  if (diffDays <= 0) return "今天";
  if (diffDays === 1) return "昨天";
  if (diffDays < 30) return `${diffDays} 天前`;
  if (diffDays < 365) return `${Math.floor(diffDays / 30)} 个月前`;
  return `${Math.floor(diffDays / 365)} 年前`;
}

export function getPaperGrade(relevanceScore: number): "A" | "B" | "C" {
  if (relevanceScore >= 80) return "A";
  if (relevanceScore >= 60) return "B";
  return "C";
}

export interface MonthBucket {
  key: string; // YYYY-MM
  label: string; // e.g. 11月
}

export function getLast12Months(now: Date = new Date()): MonthBucket[] {
  const buckets: MonthBucket[] = [];
  const startYear = now.getFullYear();
  const startMonth = now.getMonth();
  for (let offset = 11; offset >= 0; offset -= 1) {
    const d = new Date(startYear, startMonth - offset, 1);
    const y = d.getFullYear();
    const m = d.getMonth() + 1;
    buckets.push({
      key: `${y}-${String(m).padStart(2, "0")}`,
      label: `${m}月`,
    });
  }
  return buckets;
}

export function extractMonthKey(publishedDate: string, createdAt: string): string | null {
  const raw = (publishedDate || "").trim();
  if (/^\d{4}-\d{2}/.test(raw)) {
    return raw.slice(0, 7);
  }
  const fallback = (createdAt || "").trim();
  if (/^\d{4}-\d{2}/.test(fallback)) {
    return fallback.slice(0, 7);
  }
  return null;
}

export function getInitials(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return "?";
  const parts = trimmed.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) {
    return `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase();
  }
  return trimmed.slice(0, 2).toUpperCase();
}
