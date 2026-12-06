import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { AppLocale, LanguagePref } from "../types/orion";
import { isTauriRuntime, settingsGetAll, settingsUpdate, traySetLanguage } from "../lib/tauri";

export type { AppLocale, LanguagePref } from "../types/orion";

export const LOCALE_STORAGE_KEY = "orion.locale.v1";

export interface I18nContextValue {
  locale: AppLocale;
  languagePref: LanguagePref;
  systemLocale: AppLocale;
  isEn: boolean;
  isZh: boolean;
  setLanguagePref: (pref: LanguagePref) => Promise<void>;
  tr: (zh: string, en: string, vars?: Record<string, string | number>) => string;
  fmtDate: (input: string | number | Date) => string;
  fmtDateTime: (input: string | number | Date) => string;
  fmtRelative: (input: string | number | Date) => string;
}

export function normalizeLanguagePref(pref?: string | null): LanguagePref {
  if (!pref) return "auto";
  const lower = pref.trim().toLowerCase().replace(/_/g, "-");
  if (lower === "" || lower === "auto" || lower === "system") return "auto";
  if (lower === "zh" || lower.startsWith("zh-")) return "zh-CN";
  if (lower === "en" || lower.startsWith("en-")) return "en";
  return "auto";
}

export function detectSystemLocale(): AppLocale {
  const candidates: string[] = [];
  if (typeof navigator !== "undefined") {
    if (Array.isArray(navigator.languages)) {
      for (const item of navigator.languages) {
        if (typeof item === "string" && item.trim()) {
          candidates.push(item.trim());
        }
      }
    }
    if (typeof navigator.language === "string" && navigator.language.trim()) {
      candidates.push(navigator.language.trim());
    }
  }
  try {
    const intlLocale = Intl.DateTimeFormat().resolvedOptions().locale;
    if (typeof intlLocale === "string" && intlLocale.trim()) {
      candidates.push(intlLocale.trim());
    }
  } catch {
    // Ignore Intl errors in restricted environments
  }

  const primary = candidates[0] ?? "";
  return primary.toLowerCase().startsWith("zh") ? "zh-CN" : "en";
}

export function resolveLocale(pref?: string | null, systemLocale?: AppLocale): AppLocale {
  const normalized = normalizeLanguagePref(pref);
  if (normalized === "zh-CN") return "zh-CN";
  if (normalized === "en") return "en";
  return systemLocale ?? detectSystemLocale();
}

export function interpolate(
  template: string,
  vars?: Record<string, string | number>,
): string {
  if (!vars) return template;
  return template.replace(/\{([a-zA-Z0-9_.-]+)\}/g, (match, key: string) => {
    const value = vars[key];
    return value !== undefined && value !== null ? String(value) : match;
  });
}

function toValidDate(input: string | number | Date): Date | null {
  if (input instanceof Date) {
    return Number.isNaN(input.getTime()) ? null : input;
  }
  if (typeof input === "number") {
    if (!Number.isFinite(input)) return null;
    const d = new Date(input);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  if (typeof input === "string") {
    const trimmed = input.trim();
    if (!trimmed) return null;
    const dateOnlyMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
    if (dateOnlyMatch) {
      const year = Number(dateOnlyMatch[1]);
      const month = Number(dateOnlyMatch[2]);
      const day = Number(dateOnlyMatch[3]);
      const localDate = new Date(year, month - 1, day);
      return Number.isNaN(localDate.getTime()) ? null : localDate;
    }
    const d = new Date(trimmed);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  return null;
}

export function formatLocaleDate(input: string | number | Date, locale: AppLocale): string {
  const date = toValidDate(input);
  if (!date) return typeof input === "string" ? input : "";
  try {
    return new Intl.DateTimeFormat(locale === "en" ? "en-US" : "zh-CN", {
      year: "numeric",
      month: "short",
      day: "numeric",
    }).format(date);
  } catch {
    return date.toISOString().slice(0, 10);
  }
}

export function formatLocaleDateTime(input: string | number | Date, locale: AppLocale): string {
  const date = toValidDate(input);
  if (!date) return typeof input === "string" ? input : "";
  try {
    return new Intl.DateTimeFormat(locale === "en" ? "en-US" : "zh-CN", {
      year: "numeric",
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(date);
  } catch {
    return date.toISOString().replace("T", " ").slice(0, 16);
  }
}

export function formatLocaleRelative(input: string | number | Date, locale: AppLocale): string {
  const date = toValidDate(input);
  if (!date) return typeof input === "string" ? input : "";
  const diffMs = Date.now() - date.getTime();
  const isFuture = diffMs < 0;
  const absSec = Math.floor(Math.abs(diffMs) / 1000);
  const zh = locale === "zh-CN";

  if (absSec < 45) {
    return zh ? "刚刚" : "just now";
  }
  const mins = Math.floor(absSec / 60);
  if (mins < 60) {
    return isFuture
      ? zh
        ? `${mins}分钟后`
        : `in ${mins}m`
      : zh
        ? `${mins}分钟前`
        : `${mins}m ago`;
  }
  const hours = Math.floor(absSec / 3600);
  if (hours < 24) {
    return isFuture
      ? zh
        ? `${hours}小时后`
        : `in ${hours}h`
      : zh
        ? `${hours}小时前`
        : `${hours}h ago`;
  }
  const days = Math.floor(absSec / 86400);
  if (days < 30) {
    return isFuture
      ? zh
        ? `${days}天后`
        : `in ${days}d`
      : zh
        ? `${days}天前`
        : `${days}d ago`;
  }
  const months = Math.floor(days / 30);
  if (days < 365) {
    return isFuture
      ? zh
        ? `${months}个月后`
        : `in ${months}mo`
      : zh
        ? `${months}个月前`
        : `${months}mo ago`;
  }
  const years = Math.floor(days / 365);
  return isFuture
    ? zh
      ? `${years}年后`
      : `in ${years}y`
    : zh
      ? `${years}年前`
      : `${years}y ago`;
}

function readInitialLanguagePref(): LanguagePref {
  if (typeof window === "undefined") return "auto";
  try {
    const saved = window.localStorage.getItem(LOCALE_STORAGE_KEY);
    return normalizeLanguagePref(saved);
  } catch {
    return "auto";
  }
}

function applyLocaleToDom(locale: AppLocale) {
  if (typeof document !== "undefined") {
    document.documentElement.lang = locale;
  }
}

const I18nContext = createContext<I18nContextValue | null>(null);

export function I18nProvider({ children }: { children: React.ReactNode }) {
  const [systemLocale, setSystemLocale] = useState<AppLocale>(() => detectSystemLocale());
  const [languagePref, setLanguagePrefState] = useState<LanguagePref>(() => {
    const initialPref = readInitialLanguagePref();
    applyLocaleToDom(resolveLocale(initialPref));
    return initialPref;
  });

  const userChangedRef = useRef(false);
  const locale: AppLocale = useMemo(
    () => resolveLocale(languagePref, systemLocale),
    [languagePref, systemLocale],
  );

  // Keep <html lang> and desktop tray menu synchronized with active locale
  useEffect(() => {
    applyLocaleToDom(locale);
    if (isTauriRuntime()) {
      traySetLanguage(locale).catch(() => {
        // Non-fatal if tray is unavailable
      });
    }
  }, [locale]);

  // React to OS/browser language changes when running in "auto" mode
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onLanguageChange = () => {
      setSystemLocale(detectSystemLocale());
    };
    window.addEventListener("languagechange", onLanguageChange);
    return () => {
      window.removeEventListener("languagechange", onLanguageChange);
    };
  }, []);

  // Hydrate persisted language preference from SQLite app_settings on boot and after sync
  useEffect(() => {
    if (!isTauriRuntime()) return;
    let active = true;
    const hydrateFromDb = (force = false) => {
      settingsGetAll()
        .then((settings) => {
          if (!active || (!force && userChangedRef.current)) return;
          const dbPref = normalizeLanguagePref(settings.language);
          setLanguagePrefState(dbPref);
          try {
            window.localStorage.setItem(LOCALE_STORAGE_KEY, dbPref);
          } catch {
            // Ignore storage write errors
          }
        })
        .catch(() => {
          // Non-fatal on startup/sync
        });
    };

    hydrateFromDb(false);
    const onSyncCompleted = () => hydrateFromDb(true);
    window.addEventListener("orion:sync-completed", onSyncCompleted);
    return () => {
      active = false;
      window.removeEventListener("orion:sync-completed", onSyncCompleted);
    };
  }, []);

  const setLanguagePref = useCallback(
    async (pref: LanguagePref): Promise<void> => {
      const normalized = normalizeLanguagePref(pref);
      userChangedRef.current = true;
      setLanguagePrefState(normalized);
      const nextLocale = resolveLocale(normalized, systemLocale);
      applyLocaleToDom(nextLocale);

      try {
        window.localStorage.setItem(LOCALE_STORAGE_KEY, normalized);
      } catch {
        // Ignore storage write errors
      }

      if (isTauriRuntime()) {
        try {
          await settingsUpdate({ language: normalized });
          window.dispatchEvent(new CustomEvent("orion:settings-changed"));
        } catch {
          // Swallow non-Tauri / transient persistence errors gracefully
        }
        traySetLanguage(nextLocale).catch(() => {});
      }
    },
    [systemLocale],
  );

  const tr = useCallback(
    (zh: string, en: string, vars?: Record<string, string | number>): string => {
      return interpolate(locale === "en" ? en : zh, vars);
    },
    [locale],
  );

  const fmtDate = useCallback(
    (input: string | number | Date): string => formatLocaleDate(input, locale),
    [locale],
  );

  const fmtDateTime = useCallback(
    (input: string | number | Date): string => formatLocaleDateTime(input, locale),
    [locale],
  );

  const fmtRelative = useCallback(
    (input: string | number | Date): string => formatLocaleRelative(input, locale),
    [locale],
  );

  const value = useMemo<I18nContextValue>(
    () => ({
      locale,
      languagePref,
      systemLocale,
      isEn: locale === "en",
      isZh: locale === "zh-CN",
      setLanguagePref,
      tr,
      fmtDate,
      fmtDateTime,
      fmtRelative,
    }),
    [locale, languagePref, systemLocale, setLanguagePref, tr, fmtDate, fmtDateTime, fmtRelative],
  );

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

export function useI18n(): I18nContextValue {
  const ctx = useContext(I18nContext);
  if (!ctx) {
    throw new Error("useI18n must be used inside I18nProvider");
  }
  return ctx;
}
