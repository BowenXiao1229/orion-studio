import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { isTauriRuntime, settingsGetAll, settingsUpdate } from "../lib/tauri";

export type ThemePreference = "dark" | "light" | "system";
export type ResolvedTheme = "dark" | "light";
export type ContrastPreference = "default" | "strong";

interface ThemeContextValue {
  theme: ThemePreference;
  resolvedTheme: ResolvedTheme;
  setTheme: (next: ThemePreference) => void;
  toggleTheme: () => void;
  contrast: ContrastPreference;
  setContrast: (next: ContrastPreference) => void;
}

const STORAGE_KEY = "orion-studio-theme";
const CONTRAST_STORAGE_KEY = "orion-studio-contrast";

function getSystemTheme(): ResolvedTheme {
  if (typeof window !== "undefined" && window.matchMedia) {
    return window.matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
  }
  return "dark";
}

function normalizeContrastPreference(raw?: string | null): ContrastPreference {
  const normalized = (raw ?? "").trim().toLowerCase();
  if (normalized === "strong" || normalized === "high") {
    return "strong";
  }
  return "default";
}

function readInitialPreference(): ThemePreference {
  if (typeof window === "undefined") return "dark";
  try {
    const saved = window.localStorage.getItem(STORAGE_KEY);
    if (saved === "dark" || saved === "light" || saved === "system") {
      return saved;
    }
  } catch {
    // Ignore storage read errors
  }
  return "dark";
}

function readInitialContrastPreference(): ContrastPreference {
  if (typeof window === "undefined") return "default";
  try {
    return normalizeContrastPreference(window.localStorage.getItem(CONTRAST_STORAGE_KEY));
  } catch {
    return "default";
  }
}

function resolveTheme(pref: ThemePreference): ResolvedTheme {
  return pref === "system" ? getSystemTheme() : pref;
}

function applyThemeToDom(resolved: ResolvedTheme) {
  if (typeof document !== "undefined") {
    document.documentElement.setAttribute("data-theme", resolved);
  }
}

function applyContrastToDom(contrast: ContrastPreference) {
  if (typeof document !== "undefined") {
    document.documentElement.setAttribute("data-contrast", contrast);
  }
}

const ThemeContext = createContext<ThemeContextValue | null>(null);

export function ThemeProvider({ children }: { children: React.ReactNode }) {
  const [theme, setThemeState] = useState<ThemePreference>(() => {
    const initial = readInitialPreference();
    applyThemeToDom(resolveTheme(initial));
    return initial;
  });
  const [contrast, setContrastState] = useState<ContrastPreference>(() => {
    const initial = readInitialContrastPreference();
    applyContrastToDom(initial);
    return initial;
  });
  const [systemTheme, setSystemTheme] = useState<ResolvedTheme>(() => getSystemTheme());

  const themeUserChangedRef = useRef(false);
  const contrastUserChangedRef = useRef(false);

  const resolvedTheme: ResolvedTheme = theme === "system" ? systemTheme : theme;

  useLayoutEffect(() => {
    applyThemeToDom(resolvedTheme);
  }, [resolvedTheme]);

  useLayoutEffect(() => {
    applyContrastToDom(contrast);
  }, [contrast]);

  useEffect(() => {
    if (typeof window === "undefined" || !window.matchMedia) return;
    const mq = window.matchMedia("(prefers-color-scheme: light)");
    const onChange = (e: MediaQueryListEvent) => {
      setSystemTheme(e.matches ? "light" : "dark");
    };
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);

  // Hydrate persisted theme & contrast preferences from SQLite app_settings on boot and after sync
  useEffect(() => {
    if (!isTauriRuntime()) return;
    let active = true;
    const hydrateFromDb = (force = false) => {
      settingsGetAll()
        .then((settings) => {
          if (!active) return;
          const dbTheme = settings.theme;
          if (
            (force || !themeUserChangedRef.current) &&
            (dbTheme === "dark" || dbTheme === "light" || dbTheme === "system")
          ) {
            setThemeState(dbTheme);
            try {
              window.localStorage.setItem(STORAGE_KEY, dbTheme);
            } catch {
              // ignore
            }
          }

          const rawContrast = (settings as { contrast?: string }).contrast;
          if (
            (force || !contrastUserChangedRef.current) &&
            typeof rawContrast === "string" &&
            rawContrast.trim().length > 0
          ) {
            const dbContrast = normalizeContrastPreference(rawContrast);
            setContrastState(dbContrast);
            try {
              window.localStorage.setItem(CONTRAST_STORAGE_KEY, dbContrast);
            } catch {
              // ignore
            }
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

  const setTheme = useCallback((next: ThemePreference) => {
    themeUserChangedRef.current = true;
    setThemeState(next);
    try {
      window.localStorage.setItem(STORAGE_KEY, next);
    } catch {
      // ignore
    }
    if (isTauriRuntime()) {
      settingsUpdate({ theme: next }).catch(() => {
        // Non-fatal persistence fallback
      });
    }
  }, []);

  const toggleTheme = useCallback(() => {
    const next: ThemePreference = resolvedTheme === "dark" ? "light" : "dark";
    setTheme(next);
  }, [resolvedTheme, setTheme]);

  const setContrast = useCallback((next: ContrastPreference) => {
    const normalized = normalizeContrastPreference(next);
    contrastUserChangedRef.current = true;
    setContrastState(normalized);
    applyContrastToDom(normalized);
    try {
      window.localStorage.setItem(CONTRAST_STORAGE_KEY, normalized);
    } catch {
      // ignore
    }
    if (isTauriRuntime()) {
      settingsUpdate({ contrast: normalized }).catch(() => {
        // Non-fatal persistence fallback
      });
    }
  }, []);

  const value = useMemo(
    () => ({ theme, resolvedTheme, setTheme, toggleTheme, contrast, setContrast }),
    [theme, resolvedTheme, setTheme, toggleTheme, contrast, setContrast],
  );

  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}

export function useTheme(): ThemeContextValue {
  const ctx = useContext(ThemeContext);
  if (!ctx) {
    throw new Error("useTheme must be used inside ThemeProvider");
  }
  return ctx;
}
