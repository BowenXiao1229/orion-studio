import React, { useEffect, useRef, useState } from "react";
import {
  AnimatePresence,
  motion,
  useReducedMotion,
  type HTMLMotionProps,
} from "motion/react";

// ============================================================
// Orion Studio v1.3 — Motion & Micro-Interaction Primitives
// Linear / Raycast / Apple HIG Quality, Reduced-Motion Aware
// ============================================================

export const ORION_EASE_OUT_EXPO = [0.16, 1, 0.3, 1] as const;

export const ORION_SPRING_SNAPPY = {
  type: "spring" as const,
  stiffness: 460,
  damping: 34,
  mass: 0.8,
};

export const ORION_SPRING_SMOOTH = {
  type: "spring" as const,
  stiffness: 360,
  damping: 32,
  mass: 0.9,
};

export const ORION_SPRING_PILL = {
  type: "spring" as const,
  stiffness: 520,
  damping: 38,
  mass: 0.72,
};

export const ORION_SPRING_DRAWER = {
  type: "spring" as const,
  stiffness: 420,
  damping: 38,
  mass: 0.88,
};

function prefersReducedMotionNow(): boolean {
  if (typeof window === "undefined" || !window.matchMedia) return false;
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

// ============================================================
// 1. AnimatedNumber — Smooth Count-Up & Rolling Interpolation
// ============================================================
export interface AnimatedNumberProps {
  value: number;
  decimals?: number;
  prefix?: string;
  suffix?: string;
  localeString?: boolean;
  duration?: number;
  className?: string;
  style?: React.CSSProperties;
  /** Optional custom formatter (e.g. compact 1.2k formatting) */
  format?: (n: number) => string;
}

function easeOutQuart(t: number): number {
  return 1 - Math.pow(1 - t, 4);
}

function easeOutCubic(t: number): number {
  return 1 - Math.pow(1 - t, 3);
}

export function AnimatedNumber({
  value,
  decimals = 0,
  prefix = "",
  suffix = "",
  localeString = false,
  duration,
  className,
  style,
  format,
}: AnimatedNumberProps) {
  const reducedMotion = useReducedMotion();
  const safeTarget = Number.isFinite(value) ? value : 0;

  const [displayValue, setDisplayValue] = useState<number>(() =>
    reducedMotion || prefersReducedMotionNow() ? safeTarget : 0,
  );
  const currentRef = useRef<number>(
    reducedMotion || prefersReducedMotionNow() ? safeTarget : 0,
  );
  const rafRef = useRef<number | null>(null);

  useEffect(() => {
    if (rafRef.current !== null) {
      window.cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }

    if (reducedMotion || prefersReducedMotionNow()) {
      currentRef.current = safeTarget;
      setDisplayValue(safeTarget);
      return;
    }

    const from = currentRef.current;
    const delta = safeTarget - from;
    if (Math.abs(delta) < 1e-6) {
      currentRef.current = safeTarget;
      setDisplayValue(safeTarget);
      return;
    }

    const absDelta = Math.abs(delta);
    const isSmallInteger = decimals === 0 && absDelta <= 12;
    const computedDuration =
      duration ??
      (isSmallInteger
        ? Math.min(540, Math.max(240, absDelta * 55))
        : Math.min(840, Math.max(650, 620 + Math.log10(absDelta + 1) * 70)));

    if (!Number.isFinite(computedDuration) || computedDuration <= 0) {
      currentRef.current = safeTarget;
      setDisplayValue(safeTarget);
      return;
    }

    const startTime = performance.now();

    const step = (now: number) => {
      const elapsed = now - startTime;
      const progress = Math.min(1, elapsed / computedDuration);
      const eased = isSmallInteger ? easeOutCubic(progress) : easeOutQuart(progress);
      const nextRaw = from + delta * eased;
      const nextVal =
        progress >= 1
          ? safeTarget
          : decimals === 0
            ? Math.round(nextRaw)
            : Number(nextRaw.toFixed(decimals));

      if (nextVal !== currentRef.current || progress >= 1) {
        currentRef.current = nextVal;
        setDisplayValue(nextVal);
      }

      if (progress < 1) {
        rafRef.current = window.requestAnimationFrame(step);
      } else {
        rafRef.current = null;
      }
    };

    rafRef.current = window.requestAnimationFrame(step);

    return () => {
      if (rafRef.current !== null) {
        window.cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };
  }, [safeTarget, decimals, duration, reducedMotion]);

  let formatted: string;
  if (format) {
    formatted = format(displayValue);
  } else if (localeString) {
    formatted = displayValue.toLocaleString(undefined, {
      minimumFractionDigits: decimals,
      maximumFractionDigits: decimals,
    });
  } else if (decimals > 0) {
    formatted = displayValue.toFixed(decimals);
  } else {
    formatted = String(Math.round(displayValue));
  }

  return (
    <span
      className={className ? `tabular-nums ${className}` : "tabular-nums"}
      style={{ fontVariantNumeric: "tabular-nums", ...style }}
    >
      {prefix}
      {formatted}
      {suffix}
    </span>
  );
}

// ============================================================
// 2. GlobalClickRipple — Delegated GPU-Composited Tactile Wave
// ============================================================
const RIPPLE_SELECTOR = [
  ".orion-btn-primary",
  ".orion-btn-secondary",
  ".orion-btn-danger",
  ".orion-btn-ghost",
  ".orion-segment-item",
  "[data-ripple]",
  "[data-orion-nav]",
].join(",");

export function GlobalClickRipple() {
  useEffect(() => {
    const layer = document.createElement("div");
    layer.setAttribute("aria-hidden", "true");
    layer.className = "orion-ripple-layer no-print";
    document.body.appendChild(layer);

    const onPointerDown = (e: PointerEvent) => {
      if (e.button !== 0 || prefersReducedMotionNow()) return;
      const rawTarget = e.target as Element | null;
      if (!rawTarget) return;
      const host = rawTarget.closest<HTMLElement>(RIPPLE_SELECTOR);
      if (!host) return;
      if (
        host.hasAttribute("disabled") ||
        host.getAttribute("aria-disabled") === "true" ||
        host.dataset.noRipple === "true"
      ) {
        return;
      }

      const rect = host.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;

      const computed = window.getComputedStyle(host);
      const clip = document.createElement("div");
      clip.className = "orion-ripple-clip";
      clip.style.left = `${rect.left}px`;
      clip.style.top = `${rect.top}px`;
      clip.style.width = `${rect.width}px`;
      clip.style.height = `${rect.height}px`;
      clip.style.borderRadius = computed.borderRadius || "8px";

      const diameter = Math.max(rect.width, rect.height) * 2.15;
      const x = e.clientX - rect.left - diameter / 2;
      const y = e.clientY - rect.top - diameter / 2;

      const wave = document.createElement("span");
      wave.className = "orion-ripple-wave";
      if (host.classList.contains("orion-btn-primary")) {
        wave.dataset.tone = "primary";
      } else if (host.classList.contains("orion-btn-danger")) {
        wave.dataset.tone = "danger";
      } else {
        wave.dataset.tone = "neutral";
      }
      wave.style.width = `${diameter}px`;
      wave.style.height = `${diameter}px`;
      wave.style.left = `${x}px`;
      wave.style.top = `${y}px`;

      clip.appendChild(wave);
      layer.appendChild(clip);

      let removed = false;
      const cleanup = () => {
        if (removed) return;
        removed = true;
        clip.remove();
      };
      wave.addEventListener("animationend", cleanup, { once: true });
      window.setTimeout(cleanup, 560);
    };

    document.addEventListener("pointerdown", onPointerDown, { passive: true });
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      layer.remove();
    };
  }, []);

  return null;
}

// ============================================================
// 3. PageTransition — Crisp 200ms Fade + Micro-Glide + Scale
// ============================================================
export interface PageTransitionProps {
  children: React.ReactNode;
  fullHeight?: boolean;
  className?: string;
}

export function PageTransition({
  children,
  fullHeight = false,
  className,
}: PageTransitionProps) {
  const reducedMotion = useReducedMotion();

  return (
    <motion.div
      initial={reducedMotion ? { opacity: 1 } : { opacity: 0, y: 7, scale: 0.994 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      exit={reducedMotion ? { opacity: 0 } : { opacity: 0, y: -4, scale: 0.996 }}
      transition={{ duration: reducedMotion ? 0.08 : 0.2, ease: ORION_EASE_OUT_EXPO }}
      className={[fullHeight ? "h-full w-full" : "min-h-full w-full", className]
        .filter(Boolean)
        .join(" ")}
    >
      {children}
    </motion.div>
  );
}

// ============================================================
// 4. StaggerGrid & StaggerItem — Capped Stagger for KPI & Lists
// ============================================================
export interface StaggerGridProps extends HTMLMotionProps<"div"> {
  children: React.ReactNode;
  staggerDelay?: number;
}

export function StaggerGrid({
  children,
  staggerDelay = 0.038,
  ...rest
}: StaggerGridProps) {
  const reducedMotion = useReducedMotion();
  return (
    <motion.div
      initial={reducedMotion ? false : "hidden"}
      animate="visible"
      variants={{
        hidden: {},
        visible: {
          transition: {
            staggerChildren: reducedMotion ? 0 : staggerDelay,
          },
        },
      }}
      {...rest}
    >
      {children}
    </motion.div>
  );
}

export interface StaggerItemProps extends HTMLMotionProps<"div"> {
  children: React.ReactNode;
  /** Optional explicit index for lists without a StaggerGrid parent (capped at 8 items) */
  index?: number;
}

export function StaggerItem({ children, index, ...rest }: StaggerItemProps) {
  const reducedMotion = useReducedMotion();

  if (index !== undefined) {
    const cappedDelay = reducedMotion ? 0 : Math.min(index, 8) * 0.032;
    return (
      <motion.div
        initial={reducedMotion ? false : { opacity: 0, y: 8, scale: 0.988 }}
        animate={{ opacity: 1, y: 0, scale: 1 }}
        transition={{
          duration: reducedMotion ? 0.08 : 0.26,
          delay: cappedDelay,
          ease: ORION_EASE_OUT_EXPO,
        }}
        {...rest}
      >
        {children}
      </motion.div>
    );
  }

  return (
    <motion.div
      variants={{
        hidden: reducedMotion ? { opacity: 1 } : { opacity: 0, y: 8, scale: 0.988 },
        visible: {
          opacity: 1,
          y: 0,
          scale: 1,
          transition: {
            duration: reducedMotion ? 0.08 : 0.28,
            ease: ORION_EASE_OUT_EXPO,
          },
        },
      }}
      {...rest}
    >
      {children}
    </motion.div>
  );
}

// ============================================================
// Shared LIFO Escape Stack for Nested Modals & Drawers
// ============================================================
interface EscapeLayerEntry {
  id: symbol;
  onCloseRef: React.MutableRefObject<(() => void) | undefined>;
}

const escapeLayerStack: EscapeLayerEntry[] = [];
let escapeListenerAttached = false;

function handleGlobalEscapeKey(e: KeyboardEvent) {
  if (e.key !== "Escape" || e.defaultPrevented) return;
  const top = escapeLayerStack[escapeLayerStack.length - 1];
  if (!top) return;
  e.preventDefault();
  e.stopPropagation();
  top.onCloseRef.current?.();
}

function useEscapeLayer(active: boolean, onClose?: () => void) {
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!active) return;
    const id = Symbol("orion-escape-layer");
    escapeLayerStack.push({ id, onCloseRef });
    if (!escapeListenerAttached) {
      window.addEventListener("keydown", handleGlobalEscapeKey);
      escapeListenerAttached = true;
    }
    return () => {
      const idx = escapeLayerStack.findIndex((entry) => entry.id === id);
      if (idx !== -1) {
        escapeLayerStack.splice(idx, 1);
      }
      if (escapeLayerStack.length === 0 && escapeListenerAttached) {
        window.removeEventListener("keydown", handleGlobalEscapeKey);
        escapeListenerAttached = false;
      }
    };
  }, [active]);
}

// ============================================================
// 5. SpringModal — Spring Backdrop + Dialog Entrance/Exit
// ============================================================
export interface SpringModalProps {
  open: boolean;
  onClose?: () => void;
  closeOnBackdrop?: boolean;
  closeOnEscape?: boolean;
  backdropClassName?: string;
  backdropStyle?: React.CSSProperties;
  panelClassName?: string;
  panelStyle?: React.CSSProperties;
  children: React.ReactNode;
}

export function SpringModal({
  open,
  onClose,
  closeOnBackdrop = true,
  closeOnEscape = true,
  backdropClassName,
  backdropStyle,
  panelClassName,
  panelStyle,
  children,
}: SpringModalProps) {
  const reducedMotion = useReducedMotion();

  useEscapeLayer(open && closeOnEscape && Boolean(onClose), onClose);

  return (
    <AnimatePresence>
      {open && (
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: reducedMotion ? 0.08 : 0.16, ease: "easeOut" }}
          className={[
            "no-print fixed inset-0 z-50 flex items-center justify-center p-4",
            backdropClassName,
          ]
            .filter(Boolean)
            .join(" ")}
          style={{
            backgroundColor: "rgba(5, 7, 11, 0.68)",
            backdropFilter: "blur(4px)",
            ...backdropStyle,
          }}
          onMouseDown={(e) => {
            if (closeOnBackdrop && onClose && e.target === e.currentTarget) {
              onClose();
            }
          }}
        >
          <motion.div
            initial={
              reducedMotion
                ? { opacity: 0 }
                : { opacity: 0, scale: 0.955, y: 12 }
            }
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={
              reducedMotion
                ? { opacity: 0 }
                : { opacity: 0, scale: 0.97, y: 6 }
            }
            transition={reducedMotion ? { duration: 0.1 } : ORION_SPRING_SNAPPY}
            className={panelClassName}
            style={panelStyle}
            onClick={(e) => e.stopPropagation()}
          >
            {children}
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}

// ============================================================
// 6. SpringDrawer — Smooth Slide-Over Drawer with Spring Physics
// ============================================================
export interface SpringDrawerProps {
  open: boolean;
  onClose: () => void;
  side?: "right" | "left";
  closeOnBackdrop?: boolean;
  closeOnEscape?: boolean;
  panelClassName?: string;
  panelStyle?: React.CSSProperties;
  children: React.ReactNode;
}

export function SpringDrawer({
  open,
  onClose,
  side = "right",
  closeOnBackdrop = true,
  closeOnEscape = true,
  panelClassName,
  panelStyle,
  children,
}: SpringDrawerProps) {
  const reducedMotion = useReducedMotion();

  useEscapeLayer(open && closeOnEscape, onClose);

  const hiddenX = side === "right" ? "100%" : "-100%";

  return (
    <AnimatePresence>
      {open && (
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: reducedMotion ? 0.08 : 0.18, ease: "easeOut" }}
          className={[
            "no-print fixed inset-0 z-50 flex",
            side === "right" ? "justify-end" : "justify-start",
          ].join(" ")}
          style={{
            backgroundColor: "rgba(5, 7, 11, 0.56)",
            backdropFilter: "blur(3px)",
          }}
          onMouseDown={(e) => {
            if (closeOnBackdrop && e.target === e.currentTarget) {
              onClose();
            }
          }}
        >
          <motion.div
            initial={reducedMotion ? { opacity: 0 } : { x: hiddenX, opacity: 0.92 }}
            animate={{ x: 0, opacity: 1 }}
            exit={reducedMotion ? { opacity: 0 } : { x: hiddenX, opacity: 0.9 }}
            transition={reducedMotion ? { duration: 0.1 } : ORION_SPRING_DRAWER}
            className={panelClassName}
            style={panelStyle}
            onClick={(e) => e.stopPropagation()}
          >
            {children}
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}

// ============================================================
// 7. MotionCollapse & MotionPopover — Smooth Reveals & Menus
// ============================================================
export interface MotionCollapseProps {
  open: boolean;
  children: React.ReactNode;
  className?: string;
}

export function MotionCollapse({ open, children, className }: MotionCollapseProps) {
  const reducedMotion = useReducedMotion();
  return (
    <AnimatePresence initial={false}>
      {open && (
        <motion.div
          initial={reducedMotion ? { opacity: 0 } : { opacity: 0, height: 0, y: -4 }}
          animate={reducedMotion ? { opacity: 1 } : { opacity: 1, height: "auto", y: 0 }}
          exit={reducedMotion ? { opacity: 0 } : { opacity: 0, height: 0, y: -4 }}
          transition={{ duration: reducedMotion ? 0.08 : 0.22, ease: ORION_EASE_OUT_EXPO }}
          style={{ overflow: "hidden" }}
          className={className}
        >
          {children}
        </motion.div>
      )}
    </AnimatePresence>
  );
}

export interface MotionPopoverProps {
  open: boolean;
  children: React.ReactNode;
  className?: string;
  style?: React.CSSProperties;
  origin?: "top" | "bottom";
}

export function MotionPopover({
  open,
  children,
  className,
  style,
  origin = "top",
}: MotionPopoverProps) {
  const reducedMotion = useReducedMotion();
  const yOffset = origin === "top" ? -6 : 6;
  return (
    <AnimatePresence>
      {open && (
        <motion.div
          initial={
            reducedMotion
              ? { opacity: 0 }
              : { opacity: 0, y: yOffset, scale: 0.96 }
          }
          animate={{ opacity: 1, y: 0, scale: 1 }}
          exit={
            reducedMotion
              ? { opacity: 0 }
              : { opacity: 0, y: yOffset * 0.6, scale: 0.97 }
          }
          transition={
            reducedMotion
              ? { duration: 0.08 }
              : { duration: 0.16, ease: ORION_EASE_OUT_EXPO }
          }
          className={className}
          style={{
            transformOrigin: origin === "top" ? "top center" : "bottom center",
            ...style,
          }}
        >
          {children}
        </motion.div>
      )}
    </AnimatePresence>
  );
}
