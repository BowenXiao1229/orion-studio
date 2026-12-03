import React from 'react';
import { spring } from 'remotion';
import {
  AtSign,
  BookOpen,
  Check,
  ClipboardList,
  Download,
  FlaskConical,
  Image as ImageIcon,
  Sparkles,
} from 'lucide-react';
import { COLORS, FONTS, SHADOWS, VIDEO_FPS } from '../../design/tokens';
import {
  clamp01,
  easeInOutCubic,
  easeOutExpo,
  SPRING_POP,
  SPRING_SNAPPY,
} from '../../design/motion';
import { Cursor } from '../../components/Cursor';
import { PROMO_COPY, type Locale } from '../../i18n';

export interface MacroLabSopProps {
  frame: number;
  locale?: Locale;
}

// Exact layout coordinates (1920x1080 panel coords)
const LEFT_CARD_X = 112;
const LEFT_CARD_Y = 190;
const LEFT_CARD_W = 780;
const LEFT_CARD_H = 700;
const LEFT_PAD_X = 44;

const STEPS_TOP_IN_CARD = 166;
const STEP_ROW_H = 116;
const STEP_ROW_GAP = 18;

// Exact Step 3 checkbox center:
// Row 3 Y = 190 + 166 + 2*(116 + 18) = 624; center Y = 624 + 58 = 682
// Checkbox X = 112 + 44 + 26 + 18 = 200
const STEP3_CHECK_CX = LEFT_CARD_X + LEFT_PAD_X + 26 + 18; // 200
const STEP3_CHECK_CY =
  LEFT_CARD_Y + STEPS_TOP_IN_CARD + 2 * (STEP_ROW_H + STEP_ROW_GAP) + STEP_ROW_H / 2; // 682

const RIGHT_CARD_X = 932;
const RIGHT_CARD_Y = 190;
const RIGHT_CARD_W = 876;
const RIGHT_CARD_H = 700;

// Mention Popover Menu & Row 1 click target (directly under '@' on Line 2)
const POPOVER_X = RIGHT_CARD_X + 124; // 1056
const POPOVER_Y = 492;
const POPOVER_W = 516;
const MENTION_CLICK_CX = POPOVER_X + 190; // 1246
const MENTION_CLICK_CY = POPOVER_Y + 42; // 534

const lerp = (a: number, b: number, t: number): number => a + (b - a) * t;

export const MacroLabSop: React.FC<MacroLabSopProps> = ({ frame, locale = 'zh' }) => {
  const copy = PROMO_COPY[locale];
  const ml = copy.macroLab;
  // Action Beat 1: Step 3 checkbox ticks at 447f (21.65s)
  const step3Checked = frame >= 447;
  const checkSpring =
    frame >= 447
      ? spring({
          frame: frame - 447,
          fps: VIDEO_FPS,
          config: SPRING_POP,
        })
      : 0;
  const progressFillT = frame >= 447 ? easeOutExpo(clamp01((frame - 447) / 18)) : 0;
  const progressPct = 66.67 + 33.33 * progressFillT;

  const checkRingT = clamp01((frame - 447) / 22);
  const checkRingOpacity = step3Checked && checkRingT < 1 ? (1 - checkRingT) * 0.65 : 0;

  // Action Beat 2: Mention menu opens 460..476f, chips snap at 475f & 478f
  const editorFocused = frame >= 456 && frame <= 483;
  const mentionOpen = frame >= 460 && frame < 477;
  const mentionOpenSpring =
    frame >= 460
      ? spring({
          frame: frame - 460,
          fps: VIDEO_FPS,
          config: SPRING_SNAPPY,
        })
      : 0;
  const mentionCloseFade = frame >= 475 ? 1 - clamp01((frame - 475) / 2) : 1;

  const chip1Spring =
    frame >= 475
      ? spring({
          frame: frame - 474,
          fps: VIDEO_FPS,
          config: SPRING_POP,
        })
      : 0;
  const chip2Spring =
    frame >= 478
      ? spring({
          frame: frame - 477,
          fps: VIDEO_FPS,
          config: SPRING_POP,
        })
      : 0;

  // AI 质控审阅 -> ✓ 质控通过 at 482f (settled & vivid by f=1338 / local 486f)
  const qcPassed = frame >= 482;
  const qcSpring =
    frame >= 482
      ? spring({
          frame: frame - 481,
          fps: VIDEO_FPS,
          config: SPRING_POP,
        })
      : 0;
  const qcRingT = clamp01((frame - 482) / 24);
  const qcRingOpacity = qcPassed && qcRingT < 1 ? (1 - qcRingT) * 0.65 : 0;

  // Bottom metric tiles settle in smoothly after chips land
  const metricsSpring =
    frame >= 479
      ? spring({
          frame: frame - 479,
          fps: VIDEO_FPS,
          config: SPRING_SNAPPY,
        })
      : 0;

  // Cursor trajectory (panel-local)
  let cursorX = 360;
  let cursorY = 610;
  let cursorOpacity = 0;
  let clickProgress: number | undefined = undefined;

  if (frame >= 426 && frame < 447) {
    cursorOpacity = clamp01((frame - 426) / 8);
    const t = easeInOutCubic((frame - 430) / (447 - 430));
    cursorX = lerp(360, STEP3_CHECK_CX, t);
    cursorY = lerp(610, STEP3_CHECK_CY, t);
  } else if (frame >= 447 && frame < 457) {
    cursorOpacity = 1;
    cursorX = STEP3_CHECK_CX;
    cursorY = STEP3_CHECK_CY;
    clickProgress = clamp01((frame - 447) / 12);
  } else if (frame >= 457 && frame < 475) {
    cursorOpacity = 1;
    const t = easeInOutCubic((frame - 457) / (475 - 457));
    cursorX = lerp(STEP3_CHECK_CX, MENTION_CLICK_CX, t);
    cursorY = lerp(STEP3_CHECK_CY, MENTION_CLICK_CY, t);
  } else if (frame >= 475) {
    // Stay neatly inside editor zone and smoothly fade out so cursor never sits on metric card border
    const driftT = easeOutExpo(clamp01((frame - 479) / 12));
    cursorX = lerp(MENTION_CLICK_CX, MENTION_CLICK_CX + 34, driftT);
    cursorY = lerp(MENTION_CLICK_CY, MENTION_CLICK_CY - 16, driftT);
    cursorOpacity = frame >= 481 ? 1 - clamp01((frame - 481) / 9) : 1;
    if (frame <= 486) {
      clickProgress = clamp01((frame - 475) / 11);
    }
  }

  const steps = [
    {
      title: ml.steps[0],
      param: 'A260/280 = 2.04',
      checked: true,
      isTarget: false,
    },
    {
      title: ml.steps[1],
      param: '37°C · 15 min',
      checked: true,
      isTarget: false,
    },
    {
      title: ml.steps[2],
      param: '40 Cycles',
      checked: step3Checked,
      isTarget: true,
    },
  ] as const;

  return (
    <div
      style={{
        position: 'relative',
        width: 1920,
        height: 1080,
        background: '#F7F9FC',
        fontFamily: copy.fontSans,
        color: COLORS.inkPrimary,
        overflow: 'hidden',
        borderLeft: '1px solid #E5E9F0',
        boxSizing: 'border-box',
        flexShrink: 0,
      }}
    >
      {/* ==================== LEFT CARD: SOP CHECKLIST ==================== */}
      <div
        style={{
          position: 'absolute',
          left: LEFT_CARD_X,
          top: LEFT_CARD_Y,
          width: LEFT_CARD_W,
          height: LEFT_CARD_H,
          borderRadius: 24,
          background: '#FFFFFF',
          border: '1px solid #E2E8F0',
          boxShadow: SHADOWS.card,
          padding: `40px ${LEFT_PAD_X}px`,
          boxSizing: 'border-box',
        }}
      >
        {/* SOP Card Header */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 14 }}>
            <div
              style={{
                width: 46,
                height: 46,
                borderRadius: 13,
                background: COLORS.cobaltSoft,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                color: COLORS.cobalt,
              }}
            >
              <FlaskConical size={23} strokeWidth={2.2} />
            </div>
            <div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                <span
                  style={{
                    fontSize: 25,
                    fontWeight: 700,
                    color: COLORS.inkPrimary,
                    letterSpacing: '-0.02em',
                  }}
                >
                  {ml.sopTitle}
                </span>
                <span
                  style={{
                    fontFamily: FONTS.mono,
                    fontSize: 13.5,
                    fontWeight: 600,
                    color: COLORS.inkMuted,
                    background: '#F1F5F9',
                    padding: '3px 9px',
                    borderRadius: 7,
                  }}
                >
                  v2.4
                </span>
              </div>
            </div>
          </div>

          {/* Completion Counter Pill: 2/3 -> 3/3 */}
          <div
            style={{
              padding: '7px 16px',
              borderRadius: 9999,
              background: step3Checked ? COLORS.emeraldSoft : COLORS.cobaltSoft,
              border: `1.5px solid ${step3Checked ? '#86EFAC' : 'rgba(47, 129, 247, 0.28)'}`,
              color: step3Checked ? COLORS.emerald : COLORS.cobalt,
              fontFamily: FONTS.mono,
              fontSize: 18,
              fontWeight: 700,
              fontVariantNumeric: 'tabular-nums',
              transform: `scale(${step3Checked ? 1 + 0.08 * Math.sin(clamp01(checkSpring) * Math.PI) : 1})`,
            }}
          >
            {step3Checked ? '3 / 3' : '2 / 3'}
          </div>
        </div>

        {/* Crisp Progress Track (2/3 -> 3/3) */}
        <div
          style={{
            marginTop: 28,
            height: 11,
            borderRadius: 9999,
            background: '#EEF2F7',
            overflow: 'hidden',
          }}
        >
          <div
            style={{
              width: `${progressPct}%`,
              height: '100%',
              borderRadius: 9999,
              background: step3Checked ? COLORS.emerald : COLORS.cobalt,
            }}
          />
        </div>

        {/* 3 Large Crisp SOP Steps */}
        <div
          style={{
            position: 'absolute',
            left: LEFT_PAD_X,
            right: LEFT_PAD_X,
            top: STEPS_TOP_IN_CARD,
            display: 'flex',
            flexDirection: 'column',
            gap: STEP_ROW_GAP,
          }}
        >
          {steps.map((step, idx) => {
            const isTargetChecked = step.isTarget && step3Checked;
            return (
              <div
                key={step.title}
                style={{
                  height: STEP_ROW_H,
                  borderRadius: 18,
                  padding: '0 26px',
                  background: isTargetChecked
                    ? '#F0FDF4'
                    : step.isTarget
                      ? '#F8FBFF'
                      : '#FAFBFD',
                  border: `1.5px solid ${
                    isTargetChecked
                      ? '#86EFAC'
                      : step.isTarget
                        ? 'rgba(47, 129, 247, 0.35)'
                        : '#E8EDF4'
                  }`,
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  boxSizing: 'border-box',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 20 }}>
                  {/* Checkbox */}
                  <div style={{ position: 'relative', width: 36, height: 36, flexShrink: 0 }}>
                    {step.isTarget && checkRingOpacity > 0.01 && (
                      <div
                        style={{
                          position: 'absolute',
                          inset: -2 - checkRingT * 14,
                          borderRadius: 9999,
                          border: `2.5px solid ${COLORS.emerald}`,
                          opacity: checkRingOpacity,
                          pointerEvents: 'none',
                        }}
                      />
                    )}
                    <div
                      style={{
                        width: 36,
                        height: 36,
                        borderRadius: 11,
                        background: step.checked ? COLORS.emerald : '#FFFFFF',
                        border: `2.5px solid ${step.checked ? COLORS.emerald : COLORS.cobalt}`,
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        color: '#FFFFFF',
                        boxSizing: 'border-box',
                        transform: step.isTarget
                          ? `scale(${step3Checked ? 0.85 + 0.15 * checkSpring : 1})`
                          : 'none',
                      }}
                    >
                      {step.checked && <Check size={21} strokeWidth={3} />}
                    </div>
                  </div>

                  {/* Step Title */}
                  <div>
                    <div
                      style={{
                        fontSize: locale === 'en' ? 19.5 : 22,
                        fontWeight: step.isTarget ? 700 : 600,
                        color:
                          idx < 2 ? '#475569' : COLORS.inkPrimary,
                        letterSpacing: '-0.01em',
                      }}
                    >
                      {step.title}
                    </div>
                  </div>
                </div>

                {/* Parameter Mono Chip */}
                <span
                  style={{
                    fontFamily: FONTS.mono,
                    fontSize: 15,
                    fontWeight: 600,
                    color: isTargetChecked ? COLORS.emerald : COLORS.inkSecondary,
                    background: isTargetChecked ? COLORS.emeraldSoft : '#F1F5F9',
                    padding: '6px 12px',
                    borderRadius: 9,
                    fontVariantNumeric: 'tabular-nums',
                    flexShrink: 0,
                  }}
                >
                  {step.param}
                </span>
              </div>
            );
          })}
        </div>

        {/* Clean Batch Footer */}
        <div
          style={{
            position: 'absolute',
            left: LEFT_PAD_X,
            right: LEFT_PAD_X,
            bottom: 36,
            paddingTop: 20,
            borderTop: '1px solid #EDF1F6',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            fontFamily: FONTS.mono,
            fontSize: 14.5,
            color: COLORS.inkMuted,
            fontVariantNumeric: 'tabular-nums',
          }}
        >
          <span>Batch #042 · SYBR Green</span>
          <span>3× Tech Reps</span>
        </div>
      </div>

      {/* ==================== RIGHT CARD: LAB DAILY LOG & @ CHIPS ==================== */}
      <div
        style={{
          position: 'absolute',
          left: RIGHT_CARD_X,
          top: RIGHT_CARD_Y,
          width: RIGHT_CARD_W,
          height: RIGHT_CARD_H,
          borderRadius: 24,
          background: '#FFFFFF',
          border: '1px solid #E2E8F0',
          boxShadow: SHADOWS.card,
          padding: '40px 44px',
          boxSizing: 'border-box',
        }}
      >
        {/* Right Card Header + AI QC Pill */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 14 }}>
            <div
              style={{
                width: 46,
                height: 46,
                borderRadius: 13,
                background: COLORS.purpleSoft,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                color: COLORS.purple,
              }}
            >
              <ClipboardList size={23} strokeWidth={2.2} />
            </div>
            <span
              style={{
                fontSize: 25,
                fontWeight: 700,
                color: COLORS.inkPrimary,
                letterSpacing: '-0.02em',
              }}
            >
              {ml.dailyTitle}
            </span>
          </div>

          {/* AI QC -> QC Passed */}
          <div style={{ position: 'relative' }}>
            {qcRingOpacity > 0.01 && (
              <div
                style={{
                  position: 'absolute',
                  inset: -2 - qcRingT * 14,
                  borderRadius: 9999,
                  border: `2.5px solid ${COLORS.emerald}`,
                  opacity: qcRingOpacity,
                  pointerEvents: 'none',
                }}
              />
            )}
            <div
              style={{
                height: 46,
                padding: '0 20px',
                borderRadius: 9999,
                background: qcPassed ? COLORS.emeraldSoft : '#F1F5F9',
                border: `1.5px solid ${qcPassed ? '#4ADE80' : '#D0D7E2'}`,
                color: qcPassed ? '#15803D' : COLORS.inkSecondary,
                display: 'flex',
                alignItems: 'center',
                gap: 9,
                fontSize: 17.5,
                fontWeight: 700,
                boxShadow: qcPassed ? '0 8px 22px rgba(22, 163, 74, 0.22)' : 'none',
                transform: `scale(${qcPassed ? 0.9 + 0.1 * qcSpring : 1})`,
                boxSizing: 'border-box',
              }}
            >
              {qcPassed ? (
                <>
                  <span
                    style={{
                      width: 22,
                      height: 22,
                      borderRadius: 9999,
                      background: COLORS.emerald,
                      color: '#FFFFFF',
                      display: 'inline-flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                    }}
                  >
                    <Check size={14} strokeWidth={3.2} />
                  </span>
                  <span>{ml.qcDone}</span>
                </>
              ) : (
                <>
                  <Sparkles size={17} color={COLORS.cobalt} strokeWidth={2.2} />
                  <span>{ml.qcIdle}</span>
                </>
              )}
            </div>
          </div>
        </div>

        {/* Interactive Lab Daily Log Editor */}
        <div
          style={{
            marginTop: 34,
            borderRadius: 20,
            border: `1.8px solid ${editorFocused ? COLORS.cobalt : '#DDE4EE'}`,
            background: '#FAFCFF',
            boxShadow: editorFocused ? '0 0 0 4px rgba(47, 129, 247, 0.10)' : 'none',
            padding: '30px 32px',
            minHeight: 236,
            boxSizing: 'border-box',
          }}
        >
          <div
            style={{
              fontSize: locale === 'en' ? 20.5 : 22,
              lineHeight: 1.75,
              fontWeight: 500,
              color: COLORS.inkPrimary,
            }}
          >
            {ml.noteLinePrefix}
            <strong style={{ fontFamily: FONTS.mono, fontWeight: 700 }}>MMP13</strong>
            {ml.noteLineMid}
            <span style={{ fontFamily: FONTS.mono, fontWeight: 600, color: COLORS.cobalt }}>
              CV &lt; 1.2%
            </span>
            {ml.noteLineEnd}
          </div>

          {/* Line 2: Inline @ Dual-Color Chips Row */}
          <div
            style={{
              marginTop: 24,
              display: 'flex',
              alignItems: 'center',
              flexWrap: 'wrap',
              gap: 12,
              minHeight: 46,
              fontSize: 21,
              fontWeight: 500,
              color: COLORS.inkSecondary,
            }}
          >
            <span>{ml.linkedLabel}</span>

            {/* Active '@' trigger before chips snap in */}
            {frame >= 460 && frame < 475 && (
              <span
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 2,
                  color: COLORS.cobalt,
                  fontFamily: FONTS.mono,
                  fontWeight: 700,
                  fontSize: 22,
                }}
              >
                <span>@</span>
                <span
                  style={{
                    width: 2.5,
                    height: 24,
                    background: COLORS.cobalt,
                    borderRadius: 2,
                  }}
                />
              </span>
            )}

            {/* Authentic Orion Blue Mention Chip */}
            {frame >= 475 && (
              <div
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 8,
                  padding: '6px 15px',
                  borderRadius: 11,
                  background: '#E8F2FF',
                  border: '1.5px solid #B6D4FF',
                  color: '#1677FF',
                  fontSize: 19,
                  fontWeight: 700,
                  opacity: clamp01(chip1Spring),
                  transform: `scale(${0.78 + 0.22 * chip1Spring})`,
                }}
              >
                <FlaskConical size={17} strokeWidth={2.3} />
                <span>{ml.chipLog}</span>
              </div>
            )}

            {/* Authentic Orion Purple Mention Chip */}
            {frame >= 478 && (
              <div
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 8,
                  padding: '6px 15px',
                  borderRadius: 11,
                  background: '#F3E8FF',
                  border: '1.5px solid #D8B4FE',
                  color: '#7C3AED',
                  fontSize: 19,
                  fontWeight: 700,
                  opacity: clamp01(chip2Spring),
                  transform: `scale(${0.78 + 0.22 * chip2Spring})`,
                }}
              >
                <BookOpen size={17} strokeWidth={2.3} />
                <span>{ml.chipSop}</span>
              </div>
            )}
          </div>
        </div>

        {/* Bottom v1.6 Feature Tiles: Clipboard Image Paste + ZIP/PDF/JSON Full Export */}
        <div
          style={{
            marginTop: 30,
            display: 'grid',
            gridTemplateColumns: '1.15fr 1fr',
            gap: 20,
            opacity: 0.45 + 0.55 * clamp01(metricsSpring),
            transform: `translateY(${(1 - clamp01(metricsSpring)) * 8}px)`,
          }}
        >
          {/* Tile 1: v1.6 Quick Notes Clipboard Image Paste */}
          <div
            style={{
              borderRadius: 18,
              border: '1px solid #DCE5F2',
              background: '#F8FAFC',
              padding: '18px 20px',
              display: 'flex',
              alignItems: 'center',
              gap: 16,
            }}
          >
            {/* Authentic Dark-Field Agarose Gel / Blot Thumbnail */}
            <div
              style={{
                width: 96,
                height: 76,
                borderRadius: 11,
                background: '#0F172A',
                border: '1.5px solid #334155',
                flexShrink: 0,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                overflow: 'hidden',
              }}
            >
              <svg width={88} height={68} viewBox="0 0 88 68">
                {/* 4 Gel Lanes + Fluorescent Bands */}
                {[12, 32, 52, 72].map((lx, i) => (
                  <g key={lx}>
                    <rect x={lx - 6} y={6} width={12} height={4} rx={1.5} fill="#334155" />
                    {/* Loading control GAPDH band */}
                    <rect
                      x={lx - 6}
                      y={48}
                      width={12}
                      height={5}
                      rx={2}
                      fill="#93C5FD"
                      fillOpacity={0.78}
                    />
                    {/* MMP13 target band (brighter in OA lanes 3-4) */}
                    <rect
                      x={lx - 6}
                      y={24}
                      width={12}
                      height={i >= 2 ? 6.5 : 4.5}
                      rx={2}
                      fill={i >= 2 ? '#38BDF8' : '#60A5FA'}
                      fillOpacity={i >= 2 ? 0.96 : 0.35}
                    />
                  </g>
                ))}
              </svg>
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6, minWidth: 0 }}>
              <div
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 6,
                  fontFamily: FONTS.mono,
                  fontSize: 12.5,
                  fontWeight: 700,
                  color: COLORS.cobalt,
                }}
              >
                <ImageIcon size={14} strokeWidth={2.3} />
                <span>{ml.pasteTag}</span>
              </div>
              <div
                style={{
                  fontSize: 16.5,
                  fontWeight: 700,
                  color: COLORS.inkPrimary,
                  whiteSpace: 'nowrap',
                }}
              >
                {ml.pasteTitle}
              </div>
            </div>
          </div>

          {/* Tile 2: v1.6 QC Metric + Full Lab Archive Export */}
          <div
            style={{
              borderRadius: 18,
              border: `1px solid ${qcPassed ? '#86EFAC' : '#E5E9F0'}`,
              background: qcPassed ? '#F0FDF4' : '#F8FAFC',
              padding: '18px 22px',
              display: 'flex',
              flexDirection: 'column',
              justifyContent: 'center',
              gap: 10,
            }}
          >
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 7,
                fontFamily: FONTS.mono,
                fontSize: 13.5,
                fontWeight: 600,
                color: qcPassed ? '#15803D' : COLORS.inkMuted,
              }}
            >
              <Download size={14} strokeWidth={2.4} />
              <span>{ml.exportSubtitle}</span>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              {(['ZIP', 'PDF', 'JSON'] as const).map((fmt) => (
                <span
                  key={fmt}
                  style={{
                    fontFamily: FONTS.mono,
                    fontSize: 14,
                    fontWeight: 700,
                    padding: '5px 11px',
                    borderRadius: 8,
                    background: qcPassed ? '#FFFFFF' : '#EEF2F7',
                    border: `1px solid ${qcPassed ? '#86EFAC' : '#DCE3EE'}`,
                    color: qcPassed ? COLORS.emerald : COLORS.inkPrimary,
                  }}
                >
                  {fmt}
                </span>
              ))}
            </div>
          </div>
        </div>
      </div>

      {/* ==================== FLOATING @ MENTION POPOVER ==================== */}
      {mentionOpen && (
        <div
          style={{
            position: 'absolute',
            left: POPOVER_X,
            top: POPOVER_Y,
            width: POPOVER_W,
            borderRadius: 18,
            background: 'rgba(255, 255, 255, 0.98)',
            border: '1px solid #D0D7E2',
            boxShadow: SHADOWS.floating,
            padding: 12,
            boxSizing: 'border-box',
            opacity: clamp01(mentionOpenSpring) * mentionCloseFade,
            transform: `translateY(${(1 - mentionOpenSpring) * 10}px) scale(${0.94 + 0.06 * mentionOpenSpring})`,
            transformOrigin: 'top left',
          }}
        >
          {/* Active Mention Item 1 */}
          <div
            style={{
              height: 60,
              padding: '0 16px',
              borderRadius: 12,
              background: '#E8F2FF',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
              <FlaskConical size={20} color="#1677FF" strokeWidth={2.3} />
              <span style={{ fontSize: 19, fontWeight: 700, color: '#1677FF' }}>
                {ml.popoverLog}
              </span>
            </div>
            <span
              style={{
                fontFamily: FONTS.mono,
                fontSize: 13.5,
                fontWeight: 600,
                color: COLORS.emerald,
                background: '#FFFFFF',
                padding: '4px 10px',
                borderRadius: 7,
              }}
            >
              3/3
            </span>
          </div>

          {/* Mention Item 2 */}
          <div
            style={{
              height: 60,
              marginTop: 6,
              padding: '0 16px',
              borderRadius: 12,
              background: '#FAF5FF',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
              <BookOpen size={20} color="#7C3AED" strokeWidth={2.3} />
              <span style={{ fontSize: 19, fontWeight: 600, color: '#5B21B6' }}>
                {ml.popoverSop}
              </span>
            </div>
            <span
              style={{
                fontSize: 13.5,
                fontWeight: 600,
                color: '#7C3AED',
                background: '#FFFFFF',
                padding: '4px 10px',
                borderRadius: 7,
              }}
            >
              {ml.popoverWetLab}
            </span>
          </div>

          <div
            style={{
              marginTop: 8,
              padding: '4px 12px 2px 12px',
              display: 'flex',
              alignItems: 'center',
              gap: 6,
              fontFamily: FONTS.mono,
              fontSize: 12.5,
              color: COLORS.inkMuted,
            }}
          >
            <AtSign size={13} />
            <span>{ml.popoverFooter}</span>
          </div>
        </div>
      )}

      {/* Deterministic Pointer Cursor */}
      <Cursor
        x={cursorX}
        y={cursorY}
        kind="pointer"
        clickProgress={clickProgress}
        opacity={cursorOpacity}
        scale={1.08}
      />
    </div>
  );
};

export default MacroLabSop;
