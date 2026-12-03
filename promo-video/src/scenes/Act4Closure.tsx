import React from 'react';
import { AbsoluteFill, interpolate, spring, useCurrentFrame } from 'remotion';
import {
  BookOpen,
  CalendarRange,
  Check,
  Cloud,
  FlaskConical,
  Home,
  Lightbulb,
  Minus,
  Radar,
  Settings,
  Sparkles,
  Square,
  X,
} from 'lucide-react';
import { COLORS, FONTS, SHADOWS, VIDEO_FPS } from '../design/tokens';
import {
  clamp01,
  easeInOutCubic,
  easeOutExpo,
  SPRING_POP,
  SPRING_SNAPPY,
} from '../design/motion';
import { OrionLogo } from '../components/OrionLogo';
import { Cursor } from '../components/Cursor';
import { PROMO_COPY, type Locale } from '../i18n';

// ---------------------------------------------------------------------------
// Helpers (100% deterministic pure frame math)
// ---------------------------------------------------------------------------
function lerpHexColor(a: [number, number, number], b: [number, number, number], t: number): string {
  const k = clamp01(t);
  const r = Math.round(a[0] + (b[0] - a[0]) * k);
  const g = Math.round(a[1] + (b[1] - a[1]) * k);
  const bl = Math.round(a[2] + (b[2] - a[2]) * k);
  return `rgb(${r}, ${g}, ${bl})`;
}

function invertEaseInOutCubic(u: number): number {
  const k = clamp01(u);
  if (k < 0.5) {
    return Math.cbrt(k / 4);
  }
  return 1 - Math.cbrt((1 - k) / 2);
}

const COBALT_RGB: [number, number, number] = [47, 129, 247];
const EMERALD_RGB: [number, number, number] = [22, 163, 74];

// ---------------------------------------------------------------------------
// Static Authentic Data for Part A (Workbench) & Part B (180-Day Timeline)
// ---------------------------------------------------------------------------
const KPI_ITEMS = [
  {
    label: '追踪学者',
    target: 18,
    start: 12,
    icon: Radar,
    accent: COLORS.cobalt,
    softBg: '#E8F2FF',
  },
  {
    label: 'Zotero 文献',
    target: 412,
    start: 286,
    icon: BookOpen,
    accent: COLORS.emerald,
    softBg: COLORS.emeraldSoft,
  },
  {
    label: '活跃灵感',
    target: 36,
    start: 24,
    icon: Lightbulb,
    accent: COLORS.amber,
    softBg: COLORS.amberSoft,
  },
  {
    label: '实验 SOP',
    target: 24,
    start: 16,
    icon: FlaskConical,
    accent: COLORS.purple,
    softBg: COLORS.purpleSoft,
  },
] as const;

const PREFLIGHT_CHECKS = [
  { label: 'Zotero 7 本地双向同步', tickFrame: 138 }, // 25.10s global
  { label: '100% SQLite 本地私有', tickFrame: 156 }, // 25.40s global
  { label: 'Tauri v2 原生开源', tickFrame: 174 }, // 25.70s global
] as const;

const HEATMAP_LEVELS = [0.16, 0.28, 0.45, 0.22, 0.65, 0.85, 0.42, 0.72, 0.96, 0.58, 0.88, 1.0];

const RAIL_ICONS = [
  { id: 'dashboard', Icon: Home, active: true },
  { id: 'scholars', Icon: Radar, active: false },
  { id: 'zotero', Icon: BookOpen, active: false },
  { id: 'ideas', Icon: Lightbulb, active: false },
  { id: 'lab', Icon: FlaskConical, active: false },
  { id: 'timeline', Icon: CalendarRange, active: false },
] as const;

interface TimelineNode {
  id: string;
  lane: 0 | 1 | 2;
  x: number;
  label: string;
  labelAbove: boolean;
  isFinal?: boolean;
}

const TIMELINE_LANES = [
  { key: 'exp', label: '实验验证', y: 92, color: COLORS.emerald, shape: 'square' as const },
  { key: 'sub', label: '论文投稿', y: 180, color: COLORS.amber, shape: 'diamond' as const },
  { key: 'key', label: '关键节点', y: 268, color: COLORS.cobalt, shape: 'circle' as const },
] as const;

const TIMELINE_NODES: TimelineNode[] = [
  { id: 'n1', lane: 0, x: 162, label: '样本采集', labelAbove: true },
  { id: 'n2', lane: 2, x: 230, label: '组会定题', labelAbove: false },
  { id: 'n3', lane: 0, x: 298, label: 'qPCR 复核', labelAbove: true },
  { id: 'n4', lane: 1, x: 366, label: '初稿投稿', labelAbove: true },
  { id: 'n5', lane: 2, x: 434, label: '审稿意见', labelAbove: false },
  { id: 'n6', lane: 0, x: 496, label: '补充实验', labelAbove: true },
  { id: 'n7', lane: 1, x: 554, label: '大修返修', labelAbove: false },
  { id: 'n8', lane: 2, x: 616, label: '终版校样', labelAbove: false },
  { id: 'final', lane: 1, x: 684, label: '已录用', labelAbove: true, isFinal: true },
];

const TIMELINE_MONTH_TICKS = [
  { label: '30d', x: 204 },
  { label: '60d', x: 300 },
  { label: '90d', x: 396 },
  { label: '120d', x: 492 },
  { label: '150d', x: 588 },
  { label: '180d', x: 684 },
];

// ---------------------------------------------------------------------------
// Sub-component: Deterministic Emerald PulseDot
// ---------------------------------------------------------------------------
const PulseDot: React.FC<{ frame: number; color?: string; size?: number }> = ({
  frame,
  color = COLORS.emerald,
  size = 7,
}) => {
  const pulse = (Math.sin(frame * 0.14) + 1) * 0.5;
  return (
    <span
      style={{
        position: 'relative',
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        width: size + 6,
        height: size + 6,
        flexShrink: 0,
      }}
    >
      <span
        style={{
          position: 'absolute',
          width: size + 4 + pulse * 4,
          height: size + 4 + pulse * 4,
          borderRadius: 9999,
          backgroundColor: color,
          opacity: 0.28 * (1 - pulse * 0.65),
        }}
      />
      <span
        style={{
          width: size,
          height: size,
          borderRadius: 9999,
          backgroundColor: color,
        }}
      />
    </span>
  );
};

export interface Act4ClosureProps {
  locale?: Locale;
  frameOverride?: number;
  disableScrim?: boolean;
}

// ---------------------------------------------------------------------------
// Main Scene: Act4Closure (0–444f local = 22.80s–30.20s global)
// ---------------------------------------------------------------------------
export const Act4Closure: React.FC<Act4ClosureProps> = ({
  locale = 'zh',
  frameOverride,
  disableScrim = false,
}) => {
  const currentFrame = useCurrentFrame();
  const frame = frameOverride ?? currentFrame;
  const copy = PROMO_COPY[locale];
  const a4 = copy.act4;

  // =========================================================================
  // PART A — S8: Pull-Back to Full Desktop Workbench + 3-Tick Preflight (0–228f)
  // =========================================================================
  const showPartA = frame < 232;

  // Smooth pull-back zoom-out: scale 1.55 -> 1.0 over 0–38f
  const pullProgress = easeOutExpo(clamp01(frame / 38));
  const pullScale = interpolate(pullProgress, [0, 1], [1.55, 1.0]);
  const pullOffsetY = interpolate(pullProgress, [0, 1], [28, 0]);

  // Exit cross-transition into Part B: 204–228f
  const partAExitT = easeInOutCubic(clamp01((frame - 204) / 24));
  const windowScale = pullScale * (1 - 0.08 * partAExitT);
  const windowY = pullOffsetY - 18 * partAExitT;
  const partAOpacity = 1 - partAExitT;

  // KPI subtle count-up progress
  const kpiT = easeOutExpo(clamp01((frame - 6) / 46));

  // Top floating action pill: springs in at 62f, clicked at 78f (24.10s)
  const pillEnterSpring = spring({
    frame: Math.max(0, frame - 62),
    fps: VIDEO_FPS,
    config: SPRING_SNAPPY,
  });
  const pillVisible = frame >= 60;
  const pillActivated = frame >= 78;
  const pillActivateSpring = pillActivated
    ? spring({
        frame: frame - 78,
        fps: VIDEO_FPS,
        config: SPRING_POP,
      })
    : 0;
  const pillRippleT = pillActivated ? clamp01((frame - 78) / 22) : 0;

  // Subtle cobalt border activation pulse on desktop window after 78f click
  const windowGlowStrength = pillActivated
    ? interpolate(frame, [78, 86, 130], [0, 1, 0.35], {
        extrapolateLeft: 'clamp',
        extrapolateRight: 'clamp',
      })
    : 0;

  // Cursor path for Part A (glides to top pill -> clicks at 78f -> exits cleanly)
  let cursorX = 1180;
  let cursorY = 240;
  let cursorOpacity = 0;
  if (frame >= 46 && frame < 76) {
    const t = easeInOutCubic(clamp01((frame - 46) / 28));
    cursorX = interpolate(t, [0, 1], [1180, 1054]);
    cursorY = interpolate(t, [0, 1], [240, 94]);
    cursorOpacity = clamp01((frame - 46) / 10);
  } else if (frame >= 76 && frame < 94) {
    cursorX = 1054;
    cursorY = 94;
    cursorOpacity = 1;
  } else if (frame >= 94 && frame < 122) {
    const t = easeInOutCubic(clamp01((frame - 94) / 24));
    cursorX = interpolate(t, [0, 1], [1054, 1310]);
    cursorY = interpolate(t, [0, 1], [94, 240]);
    cursorOpacity = 1 - clamp01((frame - 102) / 16);
  }
  const cursorClickProgress =
    frame >= 78 && frame <= 98 ? clamp01((frame - 78) / 20) : undefined;

  // Bottom-right 3-Tick Preflight Card (springs in at 118f)
  const preflightVisible = frame >= 116;
  const preflightSpring = spring({
    frame: Math.max(0, frame - 118),
    fps: VIDEO_FPS,
    config: SPRING_SNAPPY,
  });
  const windowScrimT = easeOutExpo(clamp01((frame - 118) / 16));
  const allThreeChecked = frame >= 174;
  const preflightCardBorder = allThreeChecked
    ? '1.5px solid rgba(22, 163, 74, 0.34)'
    : `1px solid ${COLORS.borderSubtle}`;

  // =========================================================================
  // PART B — S9: Clean 180-Day Research Outcome Sheet (204–444f)
  // =========================================================================
  const showPartB = frame >= 204;
  const sheetEnterT = easeOutExpo(clamp01((frame - 208) / 28));
  const sheetOpacity = clamp01((frame - 208) / 18);
  const sheetScale = interpolate(sheetEnterT, [0, 1], [0.94, 1.0]);
  const sheetTranslateY = interpolate(sheetEnterT, [0, 1], [34, 0]);

  // Playhead glides calmly rightward from 240f -> 324f (28.20s global)
  const playheadT = easeInOutCubic(clamp01((frame - 240) / 84));
  const playheadStartX = 128;
  const playheadEndX = 684;
  const playheadX = interpolate(playheadT, [0, 1], [playheadStartX, playheadEndX]);
  const playheadDay = Math.round(interpolate(playheadT, [0, 1], [18, 180]));

  // Accepted lock at 324f (28.20s global)
  const isAccepted = frame >= 324;
  const acceptPop = isAccepted
    ? spring({
        frame: frame - 324,
        fps: VIDEO_FPS,
        config: SPRING_POP,
      })
    : 0;
  const acceptRipple1 = isAccepted ? clamp01((frame - 324) / 36) : 0;
  const acceptRipple2 = isAccepted ? clamp01((frame - 334) / 42) : 0;

  // CountdownRing sweep: 72% -> 100% synced cleanly over 240f -> 324f
  const ringRatio = interpolate(playheadT, [0, 1], [0.72, 1.0]);
  const ringRadius = 92;
  const ringCircumference = 2 * Math.PI * ringRadius;
  const ringDashOffset = ringCircumference * (1 - ringRatio);
  const ringColorT = clamp01((frame - 306) / 18);
  const ringStrokeColor = lerpHexColor(COBALT_RGB, EMERALD_RGB, ringColorT);
  const playheadColor = lerpHexColor(COBALT_RGB, EMERALD_RGB, clamp01((frame - 314) / 12));

  return (
    <AbsoluteFill
      style={{
        backgroundColor: COLORS.canvasWarm,
        fontFamily: copy.fontSans,
        overflow: 'hidden',
      }}
    >
      {/* =================================================================== */}
      {/* PART A: Full Orion Studio Workbench + Floating Pill + Preflight Card */}
      {/* =================================================================== */}
      {showPartA && (
        <AbsoluteFill style={{ opacity: partAOpacity }}>
          {/* Top Floating Action Pill (62f+, activated at 78f = 24.10s) */}
          {pillVisible && (
            <div
              style={{
                position: 'absolute',
                left: 0,
                right: 0,
                top: 66,
                display: 'flex',
                justifyContent: 'center',
                zIndex: 30,
                opacity: clamp01(pillEnterSpring * 1.4),
                transform: `translateY(${(1 - pillEnterSpring) * 16 - 12 * partAExitT}px) scale(${
                  (0.92 + 0.08 * pillEnterSpring) * (1 - 0.04 * partAExitT)
                })`,
              }}
            >
              <div
                style={{
                  position: 'relative',
                  height: 56,
                  borderRadius: 9999,
                  backgroundColor: COLORS.surface,
                  padding: '0 26px',
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 12,
                  border: pillActivated
                    ? `1.5px solid ${COLORS.cobalt}`
                    : `1px solid ${COLORS.borderSubtle}`,
                  boxShadow: pillActivated
                    ? `0 0 0 4px rgba(47, 129, 247, 0.14), ${SHADOWS.pill}`
                    : SHADOWS.pill,
                }}
              >
                {/* Outward subtle activation halo on click at 78f */}
                {pillActivated && pillRippleT > 0.01 && pillRippleT < 0.99 && (
                  <div
                    style={{
                      position: 'absolute',
                      inset: -2,
                      borderRadius: 9999,
                      border: `2px solid ${COLORS.cobalt}`,
                      opacity: (1 - pillRippleT) * 0.55,
                      transform: `scale(${1 + easeOutExpo(pillRippleT) * 0.07}, ${
                        1 + easeOutExpo(pillRippleT) * 0.28
                      })`,
                      pointerEvents: 'none',
                    }}
                  />
                )}

                <Sparkles size={20} color={COLORS.cobalt} strokeWidth={2.2} />
                <span
                  style={{
                    fontSize: 19,
                    fontWeight: 600,
                    color: COLORS.inkPrimary,
                    letterSpacing: '-0.01em',
                  }}
                >
                  {a4.floatingPill}
                </span>

                {pillActivated && (
                  <span
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      width: 24,
                      height: 24,
                      borderRadius: 9999,
                      backgroundColor: COLORS.emerald,
                      transform: `scale(${pillActivateSpring})`,
                      marginLeft: 2,
                    }}
                  >
                    <Check size={14} color="#FFFFFF" strokeWidth={3} />
                  </span>
                )}
              </div>
            </div>
          )}

          {/* Complete Crisp Light-Theme Orion Studio Frameless Desktop Window (1360×780) */}
          <div
            style={{
              position: 'absolute',
              left: 280,
              top: 174,
              width: 1360,
              height: 780,
              borderRadius: 18,
              backgroundColor: COLORS.surface,
              border:
                windowGlowStrength > 0.05
                  ? `1.5px solid rgba(47, 129, 247, ${0.14 + 0.34 * windowGlowStrength})`
                  : `1px solid ${COLORS.borderSubtle}`,
              boxShadow:
                windowGlowStrength > 0.05
                  ? `0 0 0 ${2 + windowGlowStrength * 2}px rgba(47, 129, 247, ${
                      0.14 * windowGlowStrength
                    }), ${SHADOWS.card}`
                  : SHADOWS.card,
              overflow: 'hidden',
              display: 'flex',
              flexDirection: 'column',
              transform: `translateY(${windowY}px) scale(${windowScale})`,
              transformOrigin: 'center center',
            }}
          >
            {/* 1. Authentic 34px Frameless Titlebar */}
            <div
              style={{
                height: 34,
                flexShrink: 0,
                backgroundColor: COLORS.surface,
                borderBottom: '1px solid #E5E9F0',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                paddingLeft: 14,
              }}
            >
              {/* Left: OrionLogo + Orion Studio + Open Source badge */}
              <div style={{ display: 'flex', alignItems: 'center', gap: 9 }}>
                <OrionLogo size={20} variant="tile" />
                <span
                  style={{
                    fontSize: 13.5,
                    fontWeight: 600,
                    color: COLORS.inkPrimary,
                    letterSpacing: '-0.015em',
                  }}
                >
                  Orion Studio
                </span>
                <span
                  style={{
                    fontSize: 11,
                    fontWeight: 600,
                    fontFamily: FONTS.mono,
                    color: COLORS.cobalt,
                    backgroundColor: COLORS.cobaltSoft,
                    border: `1px solid ${COLORS.cobaltBorder}`,
                    borderRadius: 6,
                    padding: '1.5px 8px',
                    lineHeight: 1.3,
                  }}
                >
                  {a4.versionBadge}
                </span>
              </div>

              {/* Right: Emerald PulseDot + Tri-Engine · Drive Synced + minimal window controls */}
              <div style={{ display: 'flex', alignItems: 'center', height: '100%' }}>
                <div
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 6,
                    height: 22,
                    borderRadius: 6,
                    padding: '0 10px',
                    marginRight: 10,
                    backgroundColor: COLORS.surfaceSubtle,
                    border: '1px solid #E5E9F0',
                  }}
                >
                  <PulseDot frame={frame} color={COLORS.emerald} size={6} />
                  <span
                    style={{
                      fontSize: 11.5,
                      fontWeight: 500,
                      fontFamily: FONTS.mono,
                      color: COLORS.inkSecondary,
                    }}
                  >
                    {a4.statusPill}
                  </span>
                </div>

                {[Minus, Square, X].map((WinIcon, idx) => (
                  <div
                    key={idx}
                    style={{
                      width: 38,
                      height: '100%',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      color: COLORS.inkSecondary,
                    }}
                  >
                    <WinIcon size={idx === 1 ? 11 : 13} strokeWidth={1.8} />
                  </div>
                ))}
              </div>
            </div>

            {/* 2. Shell Body: Left 60px Icon Rail + Clean Bento Workbench */}
            <div style={{ display: 'flex', flex: 1, minHeight: 0 }}>
              {/* Left 60px Icon Rail */}
              <div
                style={{
                  width: 60,
                  flexShrink: 0,
                  backgroundColor: COLORS.surface,
                  borderRight: '1px solid #E5E9F0',
                  display: 'flex',
                  flexDirection: 'column',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  padding: '16px 0',
                }}
              >
                <div style={{ display: 'flex', flexDirection: 'column', gap: 10, width: '100%', alignItems: 'center' }}>
                  {RAIL_ICONS.map(({ id, Icon, active }) => (
                    <div
                      key={id}
                      style={{
                        position: 'relative',
                        width: 42,
                        height: 42,
                        borderRadius: 10,
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        backgroundColor: active ? COLORS.cobaltSoft : 'transparent',
                        color: active ? COLORS.cobalt : COLORS.inkSecondary,
                      }}
                    >
                      {active && (
                        <div
                          style={{
                            position: 'absolute',
                            left: -9,
                            top: 9,
                            bottom: 9,
                            width: 3,
                            borderTopRightRadius: 999,
                            borderBottomRightRadius: 999,
                            backgroundColor: COLORS.cobalt,
                          }}
                        />
                      )}
                      <Icon size={20} strokeWidth={active ? 2.2 : 1.8} />
                    </div>
                  ))}
                </div>

                <div
                  style={{
                    width: 40,
                    height: 40,
                    borderRadius: 10,
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    color: COLORS.inkMuted,
                  }}
                >
                  <Settings size={19} strokeWidth={1.8} />
                </div>
              </div>

              {/* Main Workbench Preview (High-Readability 3-Card Bento + 4 KPIs) */}
              <div
                style={{
                  flex: 1,
                  backgroundColor: COLORS.canvasLight,
                  padding: '28px 32px',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 22,
                }}
              >
                {/* Top Row: 4 Crisp KPI Chips */}
                <div
                  style={{
                    display: 'grid',
                    gridTemplateColumns: 'repeat(4, 1fr)',
                    gap: 18,
                  }}
                >
                  {KPI_ITEMS.map((kpi, kpiIdx) => {
                    const Icon = kpi.icon;
                    const value = Math.round(kpi.start + (kpi.target - kpi.start) * kpiT);
                    const kpiLabel = a4.kpis[kpiIdx] ?? kpi.label;
                    return (
                      <div
                        key={kpi.label}
                        style={{
                          backgroundColor: COLORS.surface,
                          borderRadius: 14,
                          border: '1px solid #E5E9F0',
                          padding: '18px 22px',
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          boxShadow: '0 2px 8px rgba(15, 23, 42, 0.03)',
                        }}
                      >
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                          <span
                            style={{
                              fontSize: 15,
                              fontWeight: 500,
                              color: COLORS.inkSecondary,
                            }}
                          >
                            {kpiLabel}
                          </span>
                          <span
                            style={{
                              fontSize: 30,
                              fontWeight: 700,
                              fontFamily: FONTS.mono,
                              fontVariantNumeric: 'tabular-nums',
                              color: COLORS.inkPrimary,
                              lineHeight: 1.1,
                            }}
                          >
                            {value}
                          </span>
                        </div>
                        <div
                          style={{
                            width: 46,
                            height: 46,
                            borderRadius: 12,
                            backgroundColor: kpi.softBg,
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'center',
                            color: kpi.accent,
                          }}
                        >
                          <Icon size={22} strokeWidth={2} />
                        </div>
                      </div>
                    );
                  })}
                </div>

                {/* Main 3-Card Bento Grid: Left Zotero PDF + Codex | Right Scholar Radar + AI 科研简报 */}
                <div
                  style={{
                    flex: 1,
                    display: 'grid',
                    gridTemplateColumns: '1.16fr 1fr',
                    gap: 22,
                    minHeight: 0,
                  }}
                >
                  {/* Bento Card 1 (Left): Zotero PDF + Codex Preview */}
                  <div
                    style={{
                      backgroundColor: COLORS.surface,
                      borderRadius: 16,
                      border: '1px solid #E5E9F0',
                      padding: '24px 26px',
                      display: 'flex',
                      flexDirection: 'column',
                      justifyContent: 'space-between',
                      boxShadow: '0 4px 16px rgba(15, 23, 42, 0.03)',
                    }}
                  >
                    {/* Header */}
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                        <BookOpen size={20} color={COLORS.cobalt} strokeWidth={2.2} />
                        <span
                          style={{
                            fontSize: 18,
                            fontWeight: 700,
                            color: COLORS.inkPrimary,
                          }}
                        >
                          {a4.card1Title}
                        </span>
                      </div>
                      <span
                        style={{
                          fontSize: 13.5,
                          fontWeight: 600,
                          color: COLORS.emerald,
                          backgroundColor: COLORS.emeraldSoft,
                          borderRadius: 999,
                          padding: '4px 12px',
                        }}
                      >
                        {a4.card1Synced}
                      </span>
                    </div>

                    {/* Crisp Mini Figure 2B + Zotero Highlights Preview */}
                    <div
                      style={{
                        backgroundColor: COLORS.surfaceSubtle,
                        borderRadius: 12,
                        border: '1px solid #E5E9F0',
                        padding: '18px 20px',
                        display: 'flex',
                        alignItems: 'center',
                        gap: 20,
                      }}
                    >
                      {/* Clean SVG Mini Biomedical Plot with Cobalt Marquee Echo */}
                      <div
                        style={{
                          width: 168,
                          height: 112,
                          borderRadius: 10,
                          backgroundColor: COLORS.surface,
                          border: `1.5px solid ${COLORS.cobalt}`,
                          boxShadow: '0 0 0 3px rgba(47, 129, 247, 0.08)',
                          padding: 10,
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                          flexShrink: 0,
                        }}
                      >
                        <svg width="144" height="88" viewBox="0 0 144 88">
                          {/* Mini scientific gene heatmap / cluster bars */}
                          {[
                            { x: 10, h: 32, c: '#93C5FD' },
                            { x: 34, h: 52, c: '#60A5FA' },
                            { x: 58, h: 74, c: '#2F81F7' },
                            { x: 82, h: 46, c: '#F87171' },
                            { x: 106, h: 66, c: '#EF4444' },
                          ].map((bar, i) => (
                            <rect
                              key={i}
                              x={bar.x}
                              y={80 - bar.h}
                              width={18}
                              height={bar.h}
                              rx={4}
                              fill={bar.c}
                            />
                          ))}
                          <line
                            x1={4}
                            y1={82}
                            x2={138}
                            y2={82}
                            stroke="#CBD5E1"
                            strokeWidth={1.5}
                          />
                        </svg>
                      </div>

                      <div style={{ display: 'flex', flexDirection: 'column', gap: 9, flex: 1 }}>
                        <span
                          style={{
                            fontSize: 16,
                            fontWeight: 700,
                            fontFamily: FONTS.mono,
                            color: COLORS.inkPrimary,
                          }}
                        >
                          Figure 2B · OA Cluster
                        </span>
                        <span
                          style={{
                            fontSize: 15,
                            fontWeight: 600,
                            fontFamily: FONTS.mono,
                            color: COLORS.cobalt,
                          }}
                        >
                          MMP13 +2.8× · p &lt; 0.001
                        </span>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 2 }}>
                          {[
                            COLORS.zoteroYellow,
                            COLORS.zoteroRed,
                            COLORS.zoteroGreen,
                            COLORS.zoteroBlue,
                            COLORS.zoteroPurple,
                          ].map((hex) => (
                            <span
                              key={hex}
                              style={{
                                width: 12,
                                height: 12,
                                borderRadius: 999,
                                backgroundColor: hex,
                                display: 'inline-block',
                              }}
                            />
                          ))}
                        </div>
                      </div>
                    </div>

                    {/* Codex Insight Strip */}
                    <div
                      style={{
                        backgroundColor: '#F0F7FF',
                        borderRadius: 12,
                        border: '1px solid rgba(47, 129, 247, 0.24)',
                        padding: '16px 20px',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 10,
                      }}
                    >
                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                        }}
                      >
                        <div style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
                          <Sparkles size={16} color={COLORS.cobalt} />
                          <span
                            style={{
                              fontSize: 14.5,
                              fontWeight: 600,
                              fontFamily: FONTS.mono,
                              color: COLORS.cobalt,
                            }}
                          >
                            {a4.card1Model}
                          </span>
                        </div>
                        <span
                          style={{
                            fontSize: 13.5,
                            fontWeight: 600,
                            color: COLORS.emerald,
                          }}
                        >
                          {a4.card1Writeback}
                        </span>
                      </div>
                      <div
                        style={{
                          fontSize: 16.5,
                          fontWeight: 500,
                          color: COLORS.inkPrimary,
                          lineHeight: 1.5,
                        }}
                      >
                        {a4.card1Insight}
                      </div>
                    </div>

                    {/* Clean Local-First Tool Chips */}
                    <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                      {a4.card1Tags.map((tag) => (
                        <span
                          key={tag}
                          style={{
                            fontSize: 13.5,
                            fontWeight: 600,
                            fontFamily: FONTS.mono,
                            color: pillActivated ? COLORS.cobalt : COLORS.inkSecondary,
                            backgroundColor: pillActivated
                              ? COLORS.cobaltSoft
                              : COLORS.surfaceSubtle,
                            border: pillActivated
                              ? `1px solid ${COLORS.cobaltBorder}`
                              : '1px solid #E5E9F0',
                            borderRadius: 8,
                            padding: '5px 12px',
                          }}
                        >
                          {tag}
                        </span>
                      ))}
                    </div>
                  </div>

                  {/* Right Stacked Bento Column: Scholar Radar + AI 科研简报 */}
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 20, minHeight: 0 }}>
                    {/* Bento Card 2: Scholar Radar */}
                    <div
                      style={{
                        flex: 1,
                        backgroundColor: COLORS.surface,
                        borderRadius: 16,
                        border: '1px solid #E5E9F0',
                        padding: '22px 24px',
                        display: 'flex',
                        flexDirection: 'column',
                        justifyContent: 'space-between',
                        boxShadow: '0 4px 16px rgba(15, 23, 42, 0.03)',
                      }}
                    >
                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                        }}
                      >
                        <div style={{ display: 'flex', alignItems: 'center', gap: 9 }}>
                          <Radar size={20} color={COLORS.cobalt} strokeWidth={2.2} />
                          <span
                            style={{
                              fontSize: 18,
                              fontWeight: 700,
                              color: COLORS.inkPrimary,
                            }}
                          >
                            {a4.card2Title}
                          </span>
                        </div>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                          <span
                            style={{
                              fontSize: 13,
                              fontWeight: 700,
                              color: COLORS.danger,
                              backgroundColor: COLORS.dangerSoft,
                              borderRadius: 7,
                              padding: '3px 10px',
                            }}
                          >
                            {a4.card2Q1}
                          </span>
                          <span
                            style={{
                              fontSize: 13,
                              fontWeight: 700,
                              fontFamily: FONTS.mono,
                              color: COLORS.cobalt,
                              backgroundColor: COLORS.cobaltSoft,
                              borderRadius: 7,
                              padding: '3px 10px',
                            }}
                          >
                            IF 48.5
                          </span>
                        </div>
                      </div>

                      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                        <div
                          style={{
                            fontSize: 16.5,
                            fontWeight: 600,
                            color: COLORS.inkPrimary,
                            lineHeight: 1.38,
                          }}
                        >
                          Single-cell atlas of chondrocyte senescence
                        </div>
                        <div
                          style={{
                            fontSize: 14,
                            fontWeight: 500,
                            color: COLORS.inkSecondary,
                            lineHeight: 1.35,
                          }}
                        >
                          {a4.card2Meta}
                        </div>
                      </div>

                      {/* 12-Month Publication Activity Strip */}
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                        {HEATMAP_LEVELS.map((lvl, idx) => (
                          <div
                            key={idx}
                            style={{
                              flex: 1,
                              height: 22,
                              borderRadius: 5,
                              backgroundColor: `rgba(47, 129, 247, ${0.12 + lvl * 0.82})`,
                            }}
                          />
                        ))}
                      </div>
                    </div>

                    {/* Bento Card 3: Google Drive Cross-Platform Sync & Lab Export */}
                    <div
                      style={{
                        flex: 1,
                        backgroundColor: COLORS.surface,
                        borderRadius: 16,
                        border: '1px solid #E5E9F0',
                        padding: '22px 24px',
                        display: 'flex',
                        flexDirection: 'column',
                        justifyContent: 'space-between',
                        boxShadow: '0 4px 16px rgba(15, 23, 42, 0.03)',
                      }}
                    >
                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                        }}
                      >
                        <div style={{ display: 'flex', alignItems: 'center', gap: 9 }}>
                          <Cloud size={20} color={COLORS.cobalt} strokeWidth={2.2} />
                          <span
                            style={{
                              fontSize: 18,
                              fontWeight: 700,
                              color: COLORS.inkPrimary,
                            }}
                          >
                            {a4.card3Title}
                          </span>
                        </div>
                        <span
                          style={{
                            fontSize: 13,
                            fontWeight: 600,
                            fontFamily: FONTS.mono,
                            color: COLORS.emerald,
                            backgroundColor: COLORS.emeraldSoft,
                            border: '1px solid #86EFAC',
                            borderRadius: 7,
                            padding: '3px 10px',
                          }}
                        >
                          {a4.card3Badge}
                        </span>
                      </div>

                      {/* Row 1: Lab Paste + Export + Dual-Color Chips */}
                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                        }}
                      >
                        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                          <span
                            style={{
                              width: 9,
                              height: 9,
                              borderRadius: 999,
                              backgroundColor: COLORS.emerald,
                            }}
                          />
                          <span
                            style={{
                              fontSize: 15.5,
                              fontWeight: 500,
                              color: COLORS.inkPrimary,
                            }}
                          >
                            {a4.card3Row1}
                          </span>
                        </div>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
                          <span
                            style={{
                              fontSize: 13.5,
                              fontWeight: 600,
                              color: '#1677FF',
                              backgroundColor: '#E8F2FF',
                              borderRadius: 6,
                              padding: '3px 9px',
                            }}
                          >
                            {a4.card3Chip1}
                          </span>
                          <span
                            style={{
                              fontSize: 13.5,
                              fontWeight: 600,
                              color: COLORS.purple,
                              backgroundColor: COLORS.purpleSoft,
                              borderRadius: 6,
                              padding: '3px 9px',
                            }}
                          >
                            @SOP
                          </span>
                        </div>
                      </div>

                      {/* Row 2: 180-Day Submission Progress */}
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                        <div
                          style={{
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                          }}
                        >
                          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                            <span
                              style={{
                                width: 9,
                                height: 9,
                                borderRadius: 999,
                                backgroundColor: COLORS.cobalt,
                              }}
                            />
                            <span
                              style={{
                                fontSize: 15.5,
                                fontWeight: 500,
                                color: COLORS.inkPrimary,
                              }}
                            >
                              {a4.card3Row2}
                            </span>
                          </div>
                          <span
                            style={{
                              fontSize: 15,
                              fontWeight: 700,
                              fontFamily: FONTS.mono,
                              color: COLORS.cobalt,
                            }}
                          >
                            72%
                          </span>
                        </div>
                        <div
                          style={{
                            height: 8,
                            borderRadius: 999,
                            backgroundColor: '#E5E9F0',
                            overflow: 'hidden',
                          }}
                        >
                          <div
                            style={{
                              width: `${Math.round(52 + 20 * kpiT)}%`,
                              height: '100%',
                              borderRadius: 999,
                              backgroundColor: COLORS.cobalt,
                            }}
                          />
                        </div>
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            </div>

            {/* Subtle Focus Scrim Inside Desktop Window When Preflight Enters (118..134f) */}
            {!disableScrim && windowScrimT > 0.005 && (
              <div
                style={{
                  position: 'absolute',
                  inset: 0,
                  backgroundColor: `rgba(15, 23, 42, ${0.06 * windowScrimT})`,
                  backdropFilter: `blur(${(2.5 * windowScrimT).toFixed(2)}px)`,
                  WebkitBackdropFilter: `blur(${(2.5 * windowScrimT).toFixed(2)}px)`,
                  pointerEvents: 'none',
                  zIndex: 15,
                }}
              />
            )}
          </div>

          {/* Climax 3-Tick Preflight Card (118f+, triple chime at 138f / 156f / 174f) */}
          {preflightVisible && (
            <div
              style={{
                position: 'absolute',
                left: 1218,
                top: 710,
                width: 478,
                borderRadius: 16,
                backgroundColor: COLORS.surface,
                padding: '22px 26px',
                border: preflightCardBorder,
                boxShadow: SHADOWS.floating,
                zIndex: 40,
                opacity: clamp01(preflightSpring * 1.4) * (1 - partAExitT),
                transform: `translateY(${(1 - preflightSpring) * 28 - 14 * partAExitT}px) scale(${
                  (0.93 + 0.07 * preflightSpring) * (1 - 0.06 * partAExitT)
                })`,
                display: 'flex',
                flexDirection: 'column',
                gap: 15,
              }}
            >
              {PREFLIGHT_CHECKS.map((item, checkIdx) => {
                const checked = frame >= item.tickFrame;
                const checkLabel = a4.preflight[checkIdx] ?? item.label;
                const tickSpring = checked
                  ? spring({
                      frame: frame - item.tickFrame,
                      fps: VIDEO_FPS,
                      config: SPRING_POP,
                    })
                  : 0;
                const pingT = checked ? clamp01((frame - item.tickFrame) / 18) : 0;
                const rowWashOpacity = checked
                  ? interpolate(frame, [item.tickFrame, item.tickFrame + 10], [0.11, 0.045], {
                      extrapolateLeft: 'clamp',
                      extrapolateRight: 'clamp',
                    })
                  : 0;

                return (
                  <div
                    key={item.label}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: 15,
                      padding: '8px 12px',
                      margin: '-4px -12px',
                      borderRadius: 11,
                      backgroundColor: `rgba(22, 163, 74, ${rowWashOpacity})`,
                    }}
                  >
                    {/* Check Circle with Spring Bounce + Radial Emerald Ping */}
                    <div
                      style={{
                        position: 'relative',
                        width: 30,
                        height: 30,
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        flexShrink: 0,
                      }}
                    >
                      {checked && pingT > 0.01 && pingT < 0.99 && (
                        <div
                          style={{
                            position: 'absolute',
                            inset: 0,
                            borderRadius: 9999,
                            border: `2px solid ${COLORS.emerald}`,
                            transform: `scale(${1 + easeOutExpo(pingT) * 0.95})`,
                            opacity: (1 - pingT) * 0.65,
                          }}
                        />
                      )}

                      {!checked ? (
                        <div
                          style={{
                            width: 28,
                            height: 28,
                            borderRadius: 9999,
                            border: `2px solid ${COLORS.borderStrong}`,
                            backgroundColor: COLORS.surfaceSubtle,
                          }}
                        />
                      ) : (
                        <div
                          style={{
                            width: 30,
                            height: 30,
                            borderRadius: 9999,
                            backgroundColor: COLORS.emerald,
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'center',
                            transform: `scale(${0.25 + 0.75 * tickSpring})`,
                            boxShadow: '0 4px 12px rgba(22, 163, 74, 0.28)',
                          }}
                        >
                          <Check size={17} color="#FFFFFF" strokeWidth={3} />
                        </div>
                      )}
                    </div>

                    <span
                      style={{
                        fontSize: locale === 'en' ? 18.5 : 19.5,
                        fontWeight: 600,
                        color: checked ? COLORS.inkPrimary : COLORS.inkMuted,
                        letterSpacing: '-0.01em',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      {checkLabel}
                    </span>
                  </div>
                );
              })}
            </div>
          )}

          {/* Cursor for Top Floating Pill Interaction */}
          <Cursor
            x={cursorX}
            y={cursorY}
            kind="pointer"
            clicking={frame >= 77 && frame <= 83}
            clickProgress={cursorClickProgress}
            opacity={cursorOpacity * (1 - partAExitT)}
          />
        </AbsoluteFill>
      )}

      {/* =================================================================== */}
      {/* PART B — S9: Clean 180-Day Research Closure Sheet (204–444f)         */}
      {/* =================================================================== */}
      {showPartB && (
        <AbsoluteFill
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            opacity: sheetOpacity,
          }}
        >
          <div
            style={{
              width: 1220,
              height: 660,
              borderRadius: 22,
              backgroundColor: COLORS.surface,
              border: `1px solid ${COLORS.borderSubtle}`,
              boxShadow: SHADOWS.floating,
              padding: '40px 46px',
              display: 'flex',
              flexDirection: 'column',
              justifyContent: 'space-between',
              transform: `translateY(${sheetTranslateY}px) scale(${sheetScale})`,
            }}
          >
            {/* Minimal Sheet Top Header (No narration/subtitles) */}
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                paddingBottom: 24,
                borderBottom: '1px solid #EEF2F7',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                <OrionLogo size={28} variant="tile" />
                <span
                  style={{
                    fontSize: 20,
                    fontWeight: 700,
                    color: COLORS.inkPrimary,
                    letterSpacing: '-0.015em',
                  }}
                >
                  Orion Studio
                </span>
                <span style={{ color: '#CBD5E1', fontSize: 18 }}>/</span>
                <span
                  style={{
                    fontSize: 17,
                    fontWeight: 600,
                    fontFamily: FONTS.mono,
                    color: COLORS.inkSecondary,
                  }}
                >
                  Timeline · 180d
                </span>
              </div>

              {/* Dynamic Status Pill -> Emerald Accepted Badge at 324f (28.20s) */}
              <div style={{ position: 'relative' }}>
                {!isAccepted ? (
                  <div
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 8,
                      height: 38,
                      borderRadius: 9999,
                      padding: '0 18px',
                      backgroundColor: COLORS.cobaltSoft,
                      border: `1px solid ${COLORS.cobaltBorder}`,
                      color: COLORS.cobalt,
                      fontSize: 15,
                      fontWeight: 600,
                      fontFamily: FONTS.mono,
                    }}
                  >
                    <PulseDot frame={frame} color={COLORS.cobalt} size={7} />
                    <span>Day {playheadDay} / 180</span>
                  </div>
                ) : (
                  <div style={{ position: 'relative' }}>
                    {acceptRipple1 > 0.01 && acceptRipple1 < 0.99 && (
                      <div
                        style={{
                          position: 'absolute',
                          inset: -2,
                          borderRadius: 9999,
                          border: `2px solid ${COLORS.emerald}`,
                          opacity: (1 - acceptRipple1) * 0.5,
                          transform: `scale(${1 + easeOutExpo(acceptRipple1) * 0.14}, ${
                            1 + easeOutExpo(acceptRipple1) * 0.42
                          })`,
                          pointerEvents: 'none',
                        }}
                      />
                    )}
                    <div
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 8,
                        height: 40,
                        borderRadius: 9999,
                        padding: '0 20px',
                        backgroundColor: COLORS.emerald,
                        color: '#FFFFFF',
                        fontSize: 16,
                        fontWeight: 700,
                        boxShadow: '0 8px 24px rgba(22, 163, 74, 0.28)',
                        transform: `scale(${0.86 + 0.14 * acceptPop})`,
                      }}
                    >
                      <Check size={18} color="#FFFFFF" strokeWidth={3} />
                      <span>{a4.acceptedHeader}</span>
                    </div>
                  </div>
                )}
              </div>
            </div>

            {/* Main Focal Content: Left CountdownRing + Right 180-Day 3-Swimlane Chart */}
            <div
              style={{
                flex: 1,
                display: 'flex',
                alignItems: 'center',
                gap: 36,
                paddingTop: 18,
              }}
            >
              {/* Left Focal (~268px): Authentic CountdownRing SVG */}
              <div
                style={{
                  width: 268,
                  flexShrink: 0,
                  display: 'flex',
                  flexDirection: 'column',
                  alignItems: 'center',
                  justifyContent: 'center',
                }}
              >
                <div
                  style={{
                    position: 'relative',
                    width: 236,
                    height: 236,
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                  }}
                >
                  {/* Calm outward emerald halo when hitting 100% at 324f */}
                  {isAccepted && acceptRipple1 > 0.01 && acceptRipple1 < 0.99 && (
                    <div
                      style={{
                        position: 'absolute',
                        width: 196,
                        height: 196,
                        borderRadius: 9999,
                        border: `2.5px solid ${COLORS.emerald}`,
                        opacity: (1 - acceptRipple1) * 0.45,
                        transform: `scale(${1 + easeOutExpo(acceptRipple1) * 0.34})`,
                      }}
                    />
                  )}

                  <svg
                    width={236}
                    height={236}
                    viewBox="0 0 236 236"
                    style={{ transform: 'rotate(-90deg)', display: 'block' }}
                  >
                    <circle
                      cx={118}
                      cy={118}
                      r={ringRadius}
                      fill="none"
                      stroke="#E8EDF4"
                      strokeWidth={12}
                    />
                    <circle
                      cx={118}
                      cy={118}
                      r={ringRadius}
                      fill="none"
                      stroke={ringStrokeColor}
                      strokeWidth={12}
                      strokeLinecap="round"
                      strokeDasharray={ringCircumference}
                      strokeDashoffset={ringDashOffset}
                    />
                  </svg>

                  {/* Center Readout: 180d -> ✓ 已录用 */}
                  <div
                    style={{
                      position: 'absolute',
                      inset: 0,
                      display: 'flex',
                      flexDirection: 'column',
                      alignItems: 'center',
                      justifyContent: 'center',
                    }}
                  >
                    {!isAccepted ? (
                      <>
                        <span
                          style={{
                            fontSize: 48,
                            fontWeight: 700,
                            fontFamily: FONTS.mono,
                            fontVariantNumeric: 'tabular-nums',
                            color: COLORS.inkPrimary,
                            lineHeight: 1.05,
                            letterSpacing: '-0.03em',
                          }}
                        >
                          180d
                        </span>
                        <span
                          style={{
                            marginTop: 6,
                            fontSize: 17,
                            fontWeight: 600,
                            fontFamily: FONTS.mono,
                            fontVariantNumeric: 'tabular-nums',
                            color: COLORS.cobalt,
                          }}
                        >
                          {Math.round(ringRatio * 100)}%
                        </span>
                      </>
                    ) : (
                      <div
                        style={{
                          display: 'flex',
                          flexDirection: 'column',
                          alignItems: 'center',
                          gap: 8,
                          transform: `scale(${0.65 + 0.35 * acceptPop})`,
                        }}
                      >
                        <div
                          style={{
                            width: 48,
                            height: 48,
                            borderRadius: 9999,
                            backgroundColor: COLORS.emeraldSoft,
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'center',
                          }}
                        >
                          <Check size={28} color={COLORS.emerald} strokeWidth={3} />
                        </div>
                        <span
                          style={{
                            fontSize: locale === 'en' ? 24 : 27,
                            fontWeight: 700,
                            color: COLORS.emerald,
                            letterSpacing: '-0.01em',
                          }}
                        >
                          {a4.acceptedCenter}
                        </span>
                      </div>
                    )}
                  </div>
                </div>
              </div>

              {/* Hairline Divider */}
              <div
                style={{
                  width: 1,
                  height: 336,
                  backgroundColor: '#E8EDF4',
                  flexShrink: 0,
                }}
              />

              {/* Right Focal (~760px): Authentic 180-Day 3-Swimlane Research Timeline */}
              <div style={{ flex: 1, display: 'flex', alignItems: 'center' }}>
                <svg
                  width={760}
                  height={360}
                  viewBox="0 0 760 360"
                  style={{ display: 'block', overflow: 'visible' }}
                >
                  <defs>
                    <linearGradient id="playheadTrailGrad" x1="0" y1="0" x2="1" y2="0">
                      <stop offset="0%" stopColor={playheadColor} stopOpacity="0" />
                      <stop offset="100%" stopColor={playheadColor} stopOpacity="0.11" />
                    </linearGradient>
                  </defs>

                  {/* Vertical Dashed Day/Month Lines + Bottom Mono Labels */}
                  {TIMELINE_MONTH_TICKS.map((tick) => (
                    <g key={tick.label}>
                      <line
                        x1={tick.x}
                        y1={42}
                        x2={tick.x}
                        y2={314}
                        stroke="#E8EDF4"
                        strokeWidth={1.2}
                        strokeDasharray="4 5"
                      />
                      <text
                        x={tick.x}
                        y={342}
                        textAnchor="middle"
                        fontSize={13.5}
                        fontWeight={600}
                        fontFamily={FONTS.mono}
                        fill={
                          tick.x === 684 && isAccepted ? COLORS.emerald : COLORS.inkMuted
                        }
                      >
                        {tick.label}
                      </text>
                    </g>
                  ))}

                  {/* 3 Horizontal Swimlanes + Left Category Labels */}
                  {TIMELINE_LANES.map((lane, laneIdx) => (
                    <g key={lane.key}>
                      <text
                        x={86}
                        y={lane.y + 5}
                        textAnchor="end"
                        fontSize={locale === 'en' ? 14.5 : 16}
                        fontWeight={600}
                        fontFamily={copy.fontSans}
                        fill={COLORS.inkSecondary}
                      >
                        {a4.lanes[laneIdx] ?? lane.label}
                      </text>
                      {/* Base Subtle Track */}
                      <line
                        x1={104}
                        y1={lane.y}
                        x2={708}
                        y2={lane.y}
                        stroke="#E5E9F0"
                        strokeWidth={2}
                        strokeLinecap="round"
                      />
                      {/* Illuminated Track Behind Playhead */}
                      <line
                        x1={104}
                        y1={lane.y}
                        x2={Math.max(104, playheadX)}
                        y2={lane.y}
                        stroke={lane.color}
                        strokeOpacity={0.32}
                        strokeWidth={2.5}
                        strokeLinecap="round"
                      />
                    </g>
                  ))}

                  {/* Soft Trailing Wash Behind Playhead */}
                  {playheadX > 116 && (
                    <rect
                      x={Math.max(104, playheadX - 76)}
                      y={42}
                      width={Math.min(76, playheadX - 104)}
                      height={272}
                      fill="url(#playheadTrailGrad)"
                    />
                  )}

                  {/* Smooth Vertical Playhead Line */}
                  <line
                    x1={playheadX}
                    y1={36}
                    x2={playheadX}
                    y2={316}
                    stroke={playheadColor}
                    strokeWidth={2.2}
                    strokeLinecap="round"
                  />
                  {/* Top Playhead Indicator Dot */}
                  <circle cx={playheadX} cy={36} r={4.5} fill={playheadColor} />

                  {/* Milestone Nodes Across the 3 Swimlanes */}
                  {TIMELINE_NODES.map((node, nodeIdx) => {
                    const lane = TIMELINE_LANES[node.lane];
                    const reached = node.isFinal ? isAccepted : playheadX >= node.x - 2;
                    // Exact crossing frame via closed-form inverse of easeInOutCubic
                    const crossNorm = clamp01(
                      (node.x - playheadStartX) / (playheadEndX - playheadStartX),
                    );
                    const exactCrossFrame = node.isFinal
                      ? 324
                      : 240 + invertEaseInOutCubic(crossNorm) * 84;
                    const popScale = reached
                      ? spring({
                          frame: Math.max(0, frame - exactCrossFrame),
                          fps: VIDEO_FPS,
                          config: SPRING_POP,
                        })
                      : 0;
                    const nodeScale = reached ? 0.85 + 0.15 * popScale : 0.82;
                    const nodeOpacity = reached ? 1 : 0.34;
                    const activeFill = node.isFinal && isAccepted ? COLORS.emerald : lane.color;
                    const labelY = node.labelAbove ? lane.y - 22 : lane.y + 32;

                    return (
                      <g key={node.id} opacity={nodeOpacity}>
                        {/* Final Node Outward Calm Ripples at 324f (28.20s) */}
                        {node.isFinal && isAccepted && (
                          <>
                            {acceptRipple1 > 0.01 && acceptRipple1 < 0.99 && (
                              <circle
                                cx={node.x}
                                cy={lane.y}
                                r={14 + easeOutExpo(acceptRipple1) * 34}
                                fill="none"
                                stroke={COLORS.emerald}
                                strokeWidth={2.2}
                                strokeOpacity={(1 - acceptRipple1) * 0.58}
                              />
                            )}
                            {acceptRipple2 > 0.01 && acceptRipple2 < 0.99 && (
                              <circle
                                cx={node.x}
                                cy={lane.y}
                                r={14 + easeOutExpo(acceptRipple2) * 48}
                                fill="none"
                                stroke={COLORS.emerald}
                                strokeWidth={1.6}
                                strokeOpacity={(1 - acceptRipple2) * 0.36}
                              />
                            )}
                          </>
                        )}

                        {/* Soft Glow Halo on Reached Nodes */}
                        {reached && (
                          <circle
                            cx={node.x}
                            cy={lane.y}
                            r={node.isFinal ? 18 : 13}
                            fill={activeFill}
                            fillOpacity={node.isFinal ? 0.18 : 0.13}
                          />
                        )}

                        {/* Authentic Orion Lane Shapes: Square / Diamond / Circle */}
                        <g
                          transform={`translate(${node.x}, ${lane.y}) scale(${nodeScale})`}
                        >
                          {lane.shape === 'square' && (
                            <rect
                              x={-8}
                              y={-8}
                              width={16}
                              height={16}
                              rx={4}
                              fill={activeFill}
                              stroke={COLORS.surface}
                              strokeWidth={2.4}
                            />
                          )}

                          {lane.shape === 'diamond' && !node.isFinal && (
                            <polygon
                              points="0,-10 10,0 0,10 -10,0"
                              fill={activeFill}
                              stroke={COLORS.surface}
                              strokeWidth={2.4}
                            />
                          )}

                          {node.isFinal && (
                            <>
                              <circle
                                cx={0}
                                cy={0}
                                r={isAccepted ? 13 : 9}
                                fill={activeFill}
                                stroke={COLORS.surface}
                                strokeWidth={2.8}
                              />
                              {isAccepted && (
                                <path
                                  d="M-5 0.5L-1.5 4L5.5 -3.5"
                                  fill="none"
                                  stroke="#FFFFFF"
                                  strokeWidth={2.5}
                                  strokeLinecap="round"
                                  strokeLinejoin="round"
                                />
                              )}
                            </>
                          )}

                          {lane.shape === 'circle' && (
                            <circle
                              cx={0}
                              cy={0}
                              r={8.5}
                              fill={activeFill}
                              stroke={COLORS.surface}
                              strokeWidth={2.4}
                            />
                          )}
                        </g>

                        {/* Concise Node Label (Non-final nodes) */}
                        {!node.isFinal && (
                          <text
                            x={node.x}
                            y={labelY}
                            textAnchor="middle"
                            fontSize={locale === 'en' ? 12.5 : 13.5}
                            fontWeight={reached ? 600 : 500}
                            fontFamily={copy.fontSans}
                            fill={reached ? COLORS.inkPrimary : COLORS.inkMuted}
                          >
                            {a4.nodes[nodeIdx] ?? node.label}
                          </text>
                        )}
                      </g>
                    );
                  })}

                  {/* Compact Crisp Emerald Badge Locking onto Final Node at 324f */}
                  {isAccepted && (
                    <g
                      transform={`translate(684, ${142 - 4 * acceptPop}) scale(${
                        0.82 + 0.18 * acceptPop
                      })`}
                    >
                      <rect
                        x={-54}
                        y={-15}
                        width={108}
                        height={30}
                        rx={15}
                        fill={COLORS.emeraldSoft}
                        stroke={COLORS.emerald}
                        strokeWidth={1.5}
                      />
                      <text
                        x={0}
                        y={4.5}
                        textAnchor="middle"
                        fontSize={14}
                        fontWeight={700}
                        fontFamily={copy.fontSans}
                        fill={COLORS.emerald}
                      >
                        {a4.acceptedNodeBadge}
                      </text>
                    </g>
                  )}
                </svg>
              </div>
            </div>
          </div>
        </AbsoluteFill>
      )}
    </AbsoluteFill>
  );
};

export default Act4Closure;
