import React, { useEffect, useRef, useState } from "react";
import {
  AnimatePresence,
  MotionConfig,
  Reorder,
  motion,
  useReducedMotion,
  type HTMLMotionProps,
} from "motion/react";

export { AnimatePresence, MotionConfig, Reorder, motion, useReducedMotion };

// ============================================================
// Orion Studio v1.5 — Unified Motion & Micro-Interaction System
// GPU-Composited (transform/opacity), Reduced-Motion Aware
// ============================================================

export const EASE_OUT_EXPO: [number, number, number, number] = [0.16, 1, 0.3, 1];
export const ORION_EASE_OUT_EXPO = EASE_OUT_EXPO;

export const SPRING_SNAPPY = {
  type: "spring" as const,
  stiffness: 500,
  damping: 36,
  mass: 0.78,
};
export const ORION_SPRING_SNAPPY = SPRING_SNAPPY;

export const SPRING_GENTLE = {
  type: "spring" as const,
  stiffness: 380,
  damping: 32,
  mass: 0.88,
};
export const ORION_SPRING_SMOOTH = SPRING_GENTLE;

export const SPRING_PILL = {
  type: "spring" as const,
  stiffness: 520,
  damping: 38,
  mass: 0.72,
};
export const ORION_SPRING_PILL = SPRING_PILL;

export const SPRING_DRAWER = {
  type: "spring" as const,
  stiffness: 420,
  damping: 38,
  mass: 0.86,
};
export const ORION_SPRING_DRAWER = SPRING_DRAWER;

export const SPRING_FLOAT = {
  type: "spring" as const,
  stiffness: 540,
  damping: 34,
  mass: 0.7,
};

function prefersReducedMotionNow(): boolean {
  if (typeof window === "undefined" || !window.matchMedia) return false;
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

// ============================================================
// 1. AnimatedNumber — Smooth rAF Count-Up / Rolling Counter
// ============================================================
export interface AnimatedNumberProps {
  value: number;
  decimals?: number;
  prefix?: string;
  suffix?: string;
  localeString?: boolean;
  /** Duration in milliseconds (alias: duration) */
  durationMs?: number;
  duration?: number;
  /** Custom formatter (alias: format) */
  formatter?: (val: number) => string;
  format?: (val: number) => string;
  className?: string;
  style?: React.CSSProperties;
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
  durationMs,
  duration,
  formatter,
  format,
  className,
  style,
}: AnimatedNumberProps) {
  const prefersReduced = useReducedMotion();
  const safeTarget = Number.isFinite(value) ? value : 0;
  const resolvedDurationOverride = durationMs ?? duration;
  const resolvedFormatter = formatter ?? format;

  const [displayValue, setDisplayValue] = useState<number>(() =>
    prefersReduced || prefersReducedMotionNow() ? safeTarget : 0,
  );
  const currentRef = useRef<number>(
    prefersReduced || prefersReducedMotionNow() ? safeTarget : 0,
  );
  const rafRef = useRef<number | null>(null);

  useEffect(() => {
    if (rafRef.current !== null) {
      window.cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }

    if (prefersReduced || prefersReducedMotionNow()) {
      currentRef.current = safeTarget;
      setDisplayValue(safeTarget);
      return;
    }

    const from = currentRef.current;
    const delta = safeTarget - from;
    const absDelta = Math.abs(delta);

    if (absDelta < (decimals > 0 ? Math.pow(10, -decimals) / 2 : 0.001)) {
      currentRef.current = safeTarget;
      setDisplayValue(safeTarget);
      return;
    }

    const isSmallInteger = decimals === 0 && absDelta <= 12;
    const resolvedDuration =
      resolvedDurationOverride ??
      (isSmallInteger
        ? Math.min(540, Math.max(240, absDelta * 62))
        : Math.min(820, Math.max(600, Math.round(620 + Math.log10(absDelta + 1) * 60))));

    if (!Number.isFinite(resolvedDuration) || resolvedDuration <= 0) {
      currentRef.current = safeTarget;
      setDisplayValue(safeTarget);
      return;
    }

    const easing = isSmallInteger ? easeOutCubic : easeOutQuart;
    const startTime = performance.now();

    const tick = (now: number) => {
      const elapsed = now - startTime;
      const progress = Math.min(1, elapsed / resolvedDuration);
      const eased = easing(progress);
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
        rafRef.current = window.requestAnimationFrame(tick);
      } else {
        rafRef.current = null;
      }
    };

    rafRef.current = window.requestAnimationFrame(tick);

    return () => {
      if (rafRef.current !== null) {
        window.cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };
  }, [safeTarget, decimals, resolvedDurationOverride, prefersReduced]);

  let formatted: string;
  if (resolvedFormatter) {
    formatted = resolvedFormatter(displayValue);
  } else if (localeString) {
    formatted = displayValue.toLocaleString("en-US", {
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
// 2. GlobalClickRipple — Viewport-Overlay GPU Tactile Wave
//    Never mutates React-managed DOM elements or positions.
// ============================================================
const RIPPLE_SELECTOR = [
  ".orion-btn-primary",
  ".orion-btn-secondary",
  ".orion-btn-danger",
  ".orion-btn-ghost",
  ".orion-nav-item",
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
      if (!rawTarget || typeof rawTarget.closest !== "function") return;
      const host = rawTarget.closest<HTMLElement>(RIPPLE_SELECTOR);
      if (!host) return;
      if (
        host.hasAttribute("disabled") ||
        host.matches(":disabled") ||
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

      const relX = e.clientX - rect.left;
      const relY = e.clientY - rect.top;
      const maxRadius = Math.max(
        Math.hypot(relX, relY),
        Math.hypot(rect.width - relX, relY),
        Math.hypot(relX, rect.height - relY),
        Math.hypot(rect.width - relX, rect.height - relY),
      );
      const diameter = Math.max(28, Math.ceil(maxRadius * 2.15));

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
      wave.style.left = `${relX - diameter / 2}px`;
      wave.style.top = `${relY - diameter / 2}px`;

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
// 3. PageTransition — Crisp Crossfade + Subtle Vertical Glide
//    Supports both self-managed (`pageKey`) and outer AnimatePresence (`fullHeight`).
// ============================================================
export interface PageTransitionProps {
  pageKey?: string;
  fullHeight?: boolean;
  children: React.ReactNode;
  className?: string;
}

export function PageTransition({
  pageKey,
  fullHeight,
  children,
  className,
}: PageTransitionProps) {
  const reducedMotion = useReducedMotion();
  const resolvedClassName = [
    fullHeight === true ? "h-full w-full" : fullHeight === false ? "min-h-full w-full" : undefined,
    className,
  ]
    .filter(Boolean)
    .join(" ");

  const content = (
    <motion.div
      key={pageKey}
      initial={reducedMotion ? { opacity: 1 } : { opacity: 0, y: 7, scale: 0.995 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      exit={reducedMotion ? { opacity: 0 } : { opacity: 0, y: -4, scale: 0.997 }}
      transition={{ duration: reducedMotion ? 0.08 : 0.19, ease: EASE_OUT_EXPO }}
      className={resolvedClassName || undefined}
    >
      {children}
    </motion.div>
  );

  if (pageKey !== undefined) {
    return (
      <AnimatePresence mode="wait" initial={false}>
        {content}
      </AnimatePresence>
    );
  }

  return content;
}

// ============================================================
// 4. StaggerGrid & StaggerItem — Capped Stagger Entrances
// ============================================================
export interface StaggerGridProps extends HTMLMotionProps<"div"> {
  children: React.ReactNode;
  staggerDelay?: number;
  className?: string;
}

export function StaggerGrid({
  children,
  staggerDelay = 0.036,
  className,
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
            delayChildren: reducedMotion ? 0 : 0.012,
          },
        },
      }}
      className={className}
      {...rest}
    >
      {children}
    </motion.div>
  );
}

export interface StaggerItemProps extends HTMLMotionProps<"div"> {
  children: React.ReactNode;
  index?: number;
  className?: string;
}

export function StaggerItem({ children, index, className, ...rest }: StaggerItemProps) {
  const reducedMotion = useReducedMotion();

  if (typeof index === "number") {
    const cappedDelay = reducedMotion ? 0 : Math.min(index, 9) * 0.03;
    return (
      <motion.div
        initial={reducedMotion ? false : { opacity: 0, y: 8, scale: 0.99 }}
        animate={{ opacity: 1, y: 0, scale: 1 }}
        transition={{
          duration: reducedMotion ? 0.08 : 0.24,
          delay: cappedDelay,
          ease: EASE_OUT_EXPO,
        }}
        className={className}
        {...rest}
      >
        {children}
      </motion.div>
    );
  }

  return (
    <motion.div
      variants={{
        hidden: reducedMotion ? { opacity: 1 } : { opacity: 0, y: 8, scale: 0.99 },
        visible: {
          opacity: 1,
          y: 0,
          scale: 1,
          transition: { duration: reducedMotion ? 0.08 : 0.25, ease: EASE_OUT_EXPO },
        },
      }}
      className={className}
      {...rest}
    >
      {children}
    </motion.div>
  );
}

// ============================================================
// Shared LIFO Escape Stack for Nested Modals & Drawers
// ============================================================
interface EscapeStackEntry {
  id: symbol;
  onCloseRef: React.MutableRefObject<(() => void) | undefined>;
}

const escapeLayerStack: EscapeStackEntry[] = [];
let escapeListenerAttached = false;

function handleGlobalEscapeKeyDown(e: KeyboardEvent) {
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
      window.addEventListener("keydown", handleGlobalEscapeKeyDown);
      escapeListenerAttached = true;
    }

    return () => {
      const idx = escapeLayerStack.findIndex((item) => item.id === id);
      if (idx !== -1) {
        escapeLayerStack.splice(idx, 1);
      }
      if (escapeLayerStack.length === 0 && escapeListenerAttached) {
        window.removeEventListener("keydown", handleGlobalEscapeKeyDown);
        escapeListenerAttached = false;
      }
    };
  }, [active]);
}

// ============================================================
// 5. SpringModal — Spring Backdrop + Dialog Panel Transition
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
  useEscapeLayer(Boolean(open && closeOnEscape && onClose), onClose);

  const resolvedBackdropClass =
    backdropClassName && backdropClassName.includes("fixed")
      ? backdropClassName
      : ["no-print fixed inset-0 z-50 flex items-center justify-center p-4", backdropClassName]
          .filter(Boolean)
          .join(" ");

  return (
    <AnimatePresence>
      {open && (
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: reducedMotion ? 0.08 : 0.16, ease: "easeOut" }}
          className={resolvedBackdropClass}
          style={{
            backgroundColor: "rgba(5, 7, 11, 0.66)",
            backdropFilter: "blur(5px)",
            ...backdropStyle,
          }}
          onMouseDown={(e) => {
            if (closeOnBackdrop && onClose && e.target === e.currentTarget) {
              onClose();
            }
          }}
        >
          <motion.div
            initial={reducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.955, y: 12 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={reducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.968, y: 7 }}
            transition={reducedMotion ? { duration: 0.1 } : SPRING_GENTLE}
            className={panelClassName}
            style={panelStyle}
            onMouseDown={(e) => e.stopPropagation()}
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
// 6. SpringDrawer — Smooth Slide-Over Drawer (Left or Right)
// ============================================================
export interface SpringDrawerProps {
  open: boolean;
  onClose?: () => void;
  side?: "right" | "left";
  closeOnBackdrop?: boolean;
  closeOnEscape?: boolean;
  backdropClassName?: string;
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
  backdropClassName,
  panelClassName,
  panelStyle,
  children,
}: SpringDrawerProps) {
  const reducedMotion = useReducedMotion();
  useEscapeLayer(Boolean(open && closeOnEscape && onClose), onClose);

  const hiddenX = side === "right" ? "100%" : "-100%";
  const resolvedBackdropClass =
    backdropClassName ??
    [
      "no-print fixed inset-0 z-50 flex",
      side === "right" ? "justify-end" : "justify-start",
    ].join(" ");

  return (
    <AnimatePresence>
      {open && (
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: reducedMotion ? 0.08 : 0.18, ease: "easeOut" }}
          className={resolvedBackdropClass}
          style={
            backdropClassName
              ? undefined
              : {
                  backgroundColor: "rgba(5, 7, 11, 0.56)",
                  backdropFilter: "blur(3px)",
                }
          }
          onMouseDown={(e) => {
            if (closeOnBackdrop && onClose && e.target === e.currentTarget) {
              onClose();
            }
          }}
        >
          <motion.div
            initial={reducedMotion ? { opacity: 0 } : { x: hiddenX, opacity: 0.9 }}
            animate={{ x: 0, opacity: 1 }}
            exit={reducedMotion ? { opacity: 0 } : { x: hiddenX, opacity: 0.92 }}
            transition={reducedMotion ? { duration: 0.1 } : SPRING_DRAWER}
            className={panelClassName}
            style={panelStyle}
            onMouseDown={(e) => e.stopPropagation()}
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
// 7. ActivePill — Shared-Element Spring Pill for Tabs / Nav
// ============================================================
export interface ActivePillProps {
  layoutId: string;
  className?: string;
  style?: React.CSSProperties;
}

export function ActivePill({ layoutId, className, style }: ActivePillProps) {
  return (
    <motion.span
      layoutId={layoutId}
      transition={SPRING_PILL}
      className={className}
      style={style}
      aria-hidden="true"
    />
  );
}

// ============================================================
// 8. RevealBox, MotionCollapse, MotionPopover
// ============================================================
export interface RevealBoxProps {
  show: boolean;
  children: React.ReactNode;
  className?: string;
}

export function RevealBox({ show, children, className }: RevealBoxProps) {
  const reducedMotion = useReducedMotion();
  return (
    <AnimatePresence initial={false}>
      {show && (
        <motion.div
          initial={reducedMotion ? { opacity: 0 } : { opacity: 0, y: 8, scale: 0.99 }}
          animate={{ opacity: 1, y: 0, scale: 1 }}
          exit={reducedMotion ? { opacity: 0 } : { opacity: 0, y: -4, scale: 0.99 }}
          transition={{ duration: reducedMotion ? 0.08 : 0.22, ease: EASE_OUT_EXPO }}
          className={className}
        >
          {children}
        </motion.div>
      )}
    </AnimatePresence>
  );
}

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
          transition={{ duration: reducedMotion ? 0.08 : 0.22, ease: EASE_OUT_EXPO }}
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
          initial={reducedMotion ? { opacity: 0 } : { opacity: 0, y: yOffset, scale: 0.96 }}
          animate={{ opacity: 1, y: 0, scale: 1 }}
          exit={reducedMotion ? { opacity: 0 } : { opacity: 0, y: yOffset * 0.6, scale: 0.97 }}
          transition={
            reducedMotion
              ? { duration: 0.08 }
              : { duration: 0.16, ease: EASE_OUT_EXPO }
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

// ============================================================
// 9. v1.5 FloatingToolbar — Spring Floating Bar for PDF Text/Area
//    Selection, Batch Selection Docks & @Mention Autocomplete
// ============================================================
export interface FloatingToolbarProps {
  open: boolean;
  children: React.ReactNode;
  className?: string;
  style?: React.CSSProperties;
  placement?: "top" | "bottom" | "center";
  role?: string;
  onMouseDown?: React.MouseEventHandler<HTMLDivElement>;
}

export function FloatingToolbar({
  open,
  children,
  className,
  style,
  placement = "top",
  role,
  onMouseDown,
}: FloatingToolbarProps) {
  const reducedMotion = useReducedMotion();
  const enterY = placement === "top" ? 8 : placement === "bottom" ? -8 : 6;
  const exitY = placement === "top" ? 4 : placement === "bottom" ? -4 : 3;
  const origin =
    placement === "top"
      ? "bottom center"
      : placement === "bottom"
        ? "top center"
        : "center center";

  return (
    <AnimatePresence>
      {open && (
        <motion.div
          role={role}
          onMouseDown={onMouseDown}
          initial={
            reducedMotion
              ? { opacity: 0 }
              : { opacity: 0, scale: 0.92, y: enterY }
          }
          animate={{ opacity: 1, scale: 1, y: 0 }}
          exit={
            reducedMotion
              ? { opacity: 0 }
              : { opacity: 0, scale: 0.95, y: exitY, transition: { duration: 0.13, ease: "easeIn" } }
          }
          transition={reducedMotion ? { duration: 0.08 } : SPRING_FLOAT}
          className={className}
          style={{
            transformOrigin: origin,
            willChange: "transform, opacity",
            ...style,
          }}
        >
          {children}
        </motion.div>
      )}
    </AnimatePresence>
  );
}

// ============================================================
// 10. v1.5 DocumentStage — Silky Keyed Crossfade & Rise for PDF
//     Paper Switching, Lab Workspace Tabs & Sidebar Mode Swaps
// ============================================================
export interface DocumentStageProps {
  docKey: string | number;
  children: React.ReactNode;
  className?: string;
  style?: React.CSSProperties;
  direction?: "up" | "fade" | "left" | "right";
  mode?: "wait" | "popLayout" | "sync";
}

export function DocumentStage({
  docKey,
  children,
  className,
  style,
  direction = "up",
  mode = "wait",
}: DocumentStageProps) {
  const reducedMotion = useReducedMotion();

  const initialState = reducedMotion
    ? { opacity: 0 }
    : direction === "left"
      ? { opacity: 0, x: 18 }
      : direction === "right"
        ? { opacity: 0, x: -18 }
        : direction === "fade"
          ? { opacity: 0, scale: 0.994 }
          : { opacity: 0, y: 10, scale: 0.99 };

  const exitState = reducedMotion
    ? { opacity: 0 }
    : direction === "left"
      ? { opacity: 0, x: -14 }
      : direction === "right"
        ? { opacity: 0, x: 14 }
        : direction === "fade"
          ? { opacity: 0, scale: 0.996 }
          : { opacity: 0, y: -6, scale: 0.995 };

  return (
    <AnimatePresence mode={mode} initial={false}>
      <motion.div
        key={docKey}
        initial={initialState}
        animate={{ opacity: 1, x: 0, y: 0, scale: 1 }}
        exit={exitState}
        transition={{
          duration: reducedMotion ? 0.08 : 0.24,
          ease: EASE_OUT_EXPO,
        }}
        className={className}
        style={{ willChange: "transform, opacity", ...style }}
      >
        {children}
      </motion.div>
    </AnimatePresence>
  );
}

// ============================================================
// 11. v1.5 CollapsiblePane — Smooth Horizontal Panel Slide
// ============================================================
export interface CollapsiblePaneProps {
  open: boolean;
  side?: "left" | "right";
  width?: number | string;
  children: React.ReactNode;
  className?: string;
  style?: React.CSSProperties;
}

export function CollapsiblePane({
  open,
  side = "left",
  width,
  children,
  className,
  style,
}: CollapsiblePaneProps) {
  const reducedMotion = useReducedMotion();
  const slideX = side === "left" ? -14 : 14;
  const targetWidth = width ?? "auto";

  return (
    <AnimatePresence initial={false}>
      {open && (
        <motion.div
          initial={
            reducedMotion
              ? { opacity: 0 }
              : { opacity: 0, width: 0, x: slideX }
          }
          animate={
            reducedMotion
              ? { opacity: 1 }
              : { opacity: 1, width: targetWidth, x: 0 }
          }
          exit={
            reducedMotion
              ? { opacity: 0 }
              : { opacity: 0, width: 0, x: slideX }
          }
          transition={
            reducedMotion
              ? { duration: 0.08 }
              : { duration: 0.24, ease: EASE_OUT_EXPO }
          }
          className={className}
          style={{ overflow: "hidden", flexShrink: 0, ...style }}
        >
          {children}
        </motion.div>
      )}
    </AnimatePresence>
  );
}

// ============================================================
// 12. v1.5 AnimatedProgressBar — GPU scaleX Spring Bar
// ============================================================
export interface AnimatedProgressBarProps {
  value: number;
  color?: string;
  trackColor?: string;
  height?: number;
  className?: string;
  barClassName?: string;
  barStyle?: React.CSSProperties;
}

export function AnimatedProgressBar({
  value,
  color = "var(--accent)",
  trackColor = "var(--bg-hover)",
  height = 6,
  className,
  barClassName,
  barStyle,
}: AnimatedProgressBarProps) {
  const reducedMotion = useReducedMotion();
  const clamped = Math.min(100, Math.max(0, Number.isFinite(value) ? value : 0));

  return (
    <div
      className={
        className
          ? `w-full overflow-hidden rounded-full ${className}`
          : "w-full overflow-hidden rounded-full"
      }
      style={{ height: `${height}px`, backgroundColor: trackColor }}
    >
      <motion.div
        initial={reducedMotion ? false : { scaleX: 0 }}
        animate={{ scaleX: clamped / 100 }}
        transition={
          reducedMotion
            ? { duration: 0.01 }
            : { duration: 0.52, ease: EASE_OUT_EXPO }
        }
        className={barClassName ? `h-full w-full rounded-full ${barClassName}` : "h-full w-full rounded-full"}
        style={{
          backgroundColor: color,
          transformOrigin: "left center",
          willChange: "transform",
          ...barStyle,
        }}
      />
    </div>
  );
}

// ============================================================
// 13. v1.5 PulseDot — Subtle Live Activity Indicator
// ============================================================
export interface PulseDotProps {
  color?: string;
  size?: number;
  active?: boolean;
  className?: string;
  title?: string;
}

export function PulseDot({
  color = "var(--emerald)",
  size = 8,
  active = true,
  className,
  title,
}: PulseDotProps) {
  const reducedMotion = useReducedMotion();
  return (
    <span
      title={title}
      className={
        className
          ? `relative inline-flex shrink-0 items-center justify-center ${className}`
          : "relative inline-flex shrink-0 items-center justify-center"
      }
      style={{ width: `${size}px`, height: `${size}px` }}
    >
      {active && !reducedMotion && (
        <span
          aria-hidden="true"
          className="orion-pulse-ring absolute inset-0 rounded-full"
          style={{ backgroundColor: color }}
        />
      )}
      <span
        className="relative inline-block rounded-full"
        style={{ width: `${size}px`, height: `${size}px`, backgroundColor: color }}
      />
    </span>
  );
}

// ============================================================
// 14. v1.5 CheckBounce — Tactile Spring Feedback on Toggle
// ============================================================
export interface CheckBounceProps {
  checked: boolean;
  children: React.ReactNode;
  className?: string;
}

export function CheckBounce({ checked, children, className }: CheckBounceProps) {
  const reducedMotion = useReducedMotion();
  return (
    <motion.span
      key={checked ? "checked" : "unchecked"}
      initial={reducedMotion ? false : { scale: 0.82 }}
      animate={{ scale: 1 }}
      transition={reducedMotion ? { duration: 0.05 } : SPRING_SNAPPY}
      className={className ? `inline-flex items-center justify-center ${className}` : "inline-flex items-center justify-center"}
    >
      {children}
    </motion.span>
  );
}
