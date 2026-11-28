import React, { createContext, useCallback, useContext, useMemo, useRef, useState } from "react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { AlertTriangle, CheckCircle2, Info, X, XCircle } from "lucide-react";
import { ORION_SPRING_SNAPPY } from "./Motion";
import { useI18n } from "./I18nContext";

export type ToastType = "info" | "success" | "warning" | "error";

export interface ToastItem {
  id: string;
  type: ToastType;
  title?: string;
  message: string;
  duration: number;
}

export interface ShowToastOptions {
  type?: ToastType;
  title?: string;
  message: string;
  duration?: number;
}

interface ToastContextValue {
  showToast: (options: ShowToastOptions) => void;
  success: (message: string, title?: string) => void;
  error: (message: string, title?: string) => void;
  info: (message: string, title?: string) => void;
  warning: (message: string, title?: string) => void;
  dismiss: (id: string) => void;
}

const ToastContext = createContext<ToastContextValue | null>(null);

export function ToastProvider({ children }: { children: React.ReactNode }) {
  const { tr } = useI18n();
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const timersRef = useRef<Map<string, number>>(new Map());
  const reducedMotion = useReducedMotion();

  const dismiss = useCallback((id: string) => {
    const timer = timersRef.current.get(id);
    if (timer !== undefined) {
      window.clearTimeout(timer);
      timersRef.current.delete(id);
    }
    setToasts((prev) => prev.filter((item) => item.id !== id));
  }, []);

  const showToast = useCallback(
    ({ type = "info", title, message, duration }: ShowToastOptions) => {
      const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const ms = duration ?? (type === "error" ? 5000 : 3200);
      setToasts((prev) => [...prev.slice(-4), { id, type, title, message, duration: ms }]);
      const timer = window.setTimeout(() => {
        dismiss(id);
      }, ms);
      timersRef.current.set(id, timer);
    },
    [dismiss],
  );

  const value = useMemo<ToastContextValue>(
    () => ({
      showToast,
      success: (message, title) => showToast({ type: "success", message, title }),
      error: (message, title) => showToast({ type: "error", message, title }),
      info: (message, title) => showToast({ type: "info", message, title }),
      warning: (message, title) => showToast({ type: "warning", message, title }),
      dismiss,
    }),
    [showToast, dismiss],
  );

  return (
    <ToastContext.Provider value={value}>
      {children}
      <div
        className="no-print pointer-events-none fixed right-5 bottom-5 z-50 flex w-[340px] max-w-[calc(100vw-2rem)] flex-col gap-2"
        aria-live="polite"
      >
        <AnimatePresence initial={false}>
          {toasts.map((item) => {
            const palette =
              item.type === "success"
                ? {
                    icon: CheckCircle2,
                    color: "var(--emerald)",
                    border: "var(--emerald-border)",
                  }
                : item.type === "error"
                  ? {
                      icon: XCircle,
                      color: "var(--danger)",
                      border: "var(--danger-border)",
                    }
                  : item.type === "warning"
                    ? {
                        icon: AlertTriangle,
                        color: "var(--amber)",
                        border: "var(--amber-border)",
                      }
                    : {
                        icon: Info,
                        color: "var(--accent)",
                        border: "var(--accent-border)",
                      };
            const Icon = palette.icon;
            return (
              <motion.div
                key={item.id}
                layout={!reducedMotion}
                initial={reducedMotion ? { opacity: 0 } : { opacity: 0, x: 34, scale: 0.94 }}
                animate={{ opacity: 1, x: 0, scale: 1 }}
                exit={reducedMotion ? { opacity: 0 } : { opacity: 0, x: 26, scale: 0.95 }}
                transition={reducedMotion ? { duration: 0.1 } : ORION_SPRING_SNAPPY}
                className="pointer-events-auto relative overflow-hidden rounded-xl"
                style={{
                  backgroundColor: "var(--bg-elevated)",
                  border: `1px solid ${palette.border}`,
                  boxShadow: "var(--shadow-modal)",
                }}
              >
                <div className="flex items-start gap-2.5 px-3.5 py-2.5">
                  <Icon className="mt-0.5 h-4 w-4 shrink-0" style={{ color: palette.color }} />
                  <div className="min-w-0 flex-1 text-[13px] leading-snug">
                    {item.title && (
                      <div className="font-semibold" style={{ color: "var(--text-primary)" }}>
                        {item.title}
                      </div>
                    )}
                    <div
                      style={{
                        color: item.title ? "var(--text-secondary)" : "var(--text-primary)",
                      }}
                    >
                      {item.message}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => dismiss(item.id)}
                    className="rounded p-0.5 transition-colors hover:opacity-80"
                    style={{ color: "var(--text-muted)" }}
                    aria-label={tr("关闭提示", "Dismiss notification")}
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
                {!reducedMotion && (
                  <motion.div
                    initial={{ scaleX: 1 }}
                    animate={{ scaleX: 0 }}
                    transition={{ duration: item.duration / 1000, ease: "linear" }}
                    className="h-[2px] w-full opacity-75"
                    style={{
                      transformOrigin: "left center",
                      backgroundColor: palette.color,
                    }}
                  />
                )}
              </motion.div>
            );
          })}
        </AnimatePresence>
      </div>
    </ToastContext.Provider>
  );
}

export function useToast(): ToastContextValue {
  const ctx = useContext(ToastContext);
  if (!ctx) {
    throw new Error("useToast must be used inside ToastProvider");
  }
  return ctx;
}
