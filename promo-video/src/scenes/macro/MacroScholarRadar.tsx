import React from 'react';
import { spring } from 'remotion';
import {
  Activity,
  BookOpen,
  Check,
  Languages,
  Search,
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

export interface MacroScholarRadarProps {
  frame: number;
  locale?: Locale;
}

const SCHOLARS = ['L. Zhang', 'H. Chen', 'M. Takahashi', 'S. Patel'] as const;

// Deterministic 4 x 12 publication intensity matrix (0..4)
const HEATMAP_MATRIX: ReadonlyArray<ReadonlyArray<number>> = [
  [1, 2, 0, 1, 3, 2, 1, 4, 2, 3, 4, 2], // L. Zhang
  [0, 1, 2, 1, 1, 3, 2, 1, 3, 2, 1, 3], // H. Chen
  [2, 1, 1, 3, 2, 0, 2, 3, 4, 2, 3, 1], // M. Takahashi
  [1, 0, 2, 1, 2, 2, 3, 1, 2, 4, 2, 2], // S. Patel
];

const HEAT_COLORS = [
  '#EEF2F7', // 0
  '#DBEAFE', // 1
  '#93C5FD', // 2
  '#3B82F6', // 3
  '#1D4ED8', // 4
] as const;

// Exact geometry constants (1920x1080 panel coords)
const COL_LEFT = 240;
const COL_W = 1440;
const CARD_TOP = 196;
const CARD_PAD_X = 42;
const CARD_PAD_TOP = 34;

const TRANSLATE_BTN_W = 166;
const TRANSLATE_BTN_H = 44;
const TRANSLATE_BTN_X = COL_LEFT + COL_W - CARD_PAD_X - TRANSLATE_BTN_W; // 1472
const TRANSLATE_BTN_Y = CARD_TOP + CARD_PAD_TOP; // 230
const TRANSLATE_CX = TRANSLATE_BTN_X + TRANSLATE_BTN_W / 2; // 1555
const TRANSLATE_CY = TRANSLATE_BTN_Y + TRANSLATE_BTN_H / 2; // 252

const lerp = (a: number, b: number, t: number): number => a + (b - a) * t;

export const MacroScholarRadar: React.FC<MacroScholarRadarProps> = ({ frame, locale = 'zh' }) => {
  const copy = PROMO_COPY[locale];
  const ms = copy.macroScholar;
  // Hero paper card springs into focus (256..292f)
  const cardSpring =
    frame >= 256
      ? spring({
          frame: frame - 256,
          fps: VIDEO_FPS,
          config: SPRING_SNAPPY,
        })
      : 0;

  // Authentic JournalBadges pop right on the audio beat at 294f (19.10s)
  const badgeSprings = [0, 1, 2, 3].map((idx) => {
    const start = 294 + idx * 3;
    return frame >= start
      ? spring({
          frame: frame - start,
          fps: VIDEO_FPS,
          config: SPRING_POP,
        })
      : 0;
  });

  // Translate click at 333f (19.75s) — sequential EN-out then ZH-in for zero ghosting
  const translated = frame >= 333;
  const translateSpring =
    frame >= 333
      ? spring({
          frame: frame - 333,
          fps: VIDEO_FPS,
          config: SPRING_SNAPPY,
        })
      : 0;
  const enFadeOut = clamp01((frame - 333) / 5);
  const zhFadeIn = clamp01((frame - 338) / 5);
  const translateRingT = clamp01((frame - 333) / 24);
  const translateRingOpacity =
    translated && translateRingT < 1 ? (1 - translateRingT) * 0.55 : 0;

  // Heatmap card settles in smoothly
  const heatmapCardSpring =
    frame >= 266
      ? spring({
          frame: frame - 266,
          fps: VIDEO_FPS,
          config: SPRING_SNAPPY,
        })
      : 0;

  // Cursor trajectory (panel-local)
  let cursorX = 1360;
  let cursorY = 440;
  let cursorOpacity = 0;
  let clickProgress: number | undefined = undefined;

  if (frame >= 298 && frame < 333) {
    cursorOpacity = clamp01((frame - 298) / 10);
    const t = easeInOutCubic((frame - 304) / (333 - 304));
    cursorX = lerp(1360, TRANSLATE_CX, t);
    cursorY = lerp(440, TRANSLATE_CY, t);
  } else if (frame >= 333 && frame < 362) {
    cursorOpacity = 1;
    // Gently clear the "✓ 已译" pill right after click so hand never covers text
    const clearT = easeOutExpo(clamp01((frame - 337) / 14));
    cursorX = lerp(TRANSLATE_CX, TRANSLATE_CX + 68, clearT);
    cursorY = lerp(TRANSLATE_CY, TRANSLATE_CY + 58, clearT);
    if (frame <= 346) {
      clickProgress = clamp01((frame - 333) / 13);
    }
  } else if (frame >= 362 && frame <= 406) {
    const t = easeInOutCubic((frame - 362) / (388 - 362));
    cursorX = lerp(TRANSLATE_CX + 68, 1456, t);
    cursorY = lerp(TRANSLATE_CY + 58, 728, t);
    cursorOpacity = frame >= 394 ? 1 - clamp01((frame - 394) / 12) : 1;
  }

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
      {/* ==================== TOP MINIMAL SEARCH PILL ==================== */}
      <div
        style={{
          position: 'absolute',
          left: COL_LEFT,
          top: 84,
          width: COL_W,
          height: 76,
          borderRadius: 9999,
          background: '#FFFFFF',
          border: '1px solid #DCE3EE',
          boxShadow: SHADOWS.pill,
          padding: '0 22px 0 30px',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          boxSizing: 'border-box',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 16 }}>
          <Search size={24} color={COLORS.cobalt} strokeWidth={2.4} />
          <span
            style={{
              fontSize: 22,
              fontWeight: 600,
              color: COLORS.inkPrimary,
              letterSpacing: '-0.015em',
            }}
          >
            {ms.searchQuery}
          </span>
        </div>

        {/* Open Academic Source Pills (8-Source Search) */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          {(['PubMed', 'OpenAlex', 'arXiv', ms.extraSourcesPill] as const).map((source, idx) => (
            <div
              key={source}
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 7,
                padding: '7px 14px',
                borderRadius: 9999,
                background: idx === 0 ? COLORS.cobaltSoft : '#F1F5F9',
                border: `1px solid ${idx === 0 ? 'rgba(47, 129, 247, 0.25)' : '#E2E8F0'}`,
                fontFamily: idx === 3 ? copy.fontSans : FONTS.mono,
                fontSize: 14,
                fontWeight: 600,
                color: idx === 0 ? COLORS.cobalt : COLORS.inkSecondary,
              }}
            >
              <span
                style={{
                  width: 7,
                  height: 7,
                  borderRadius: 9999,
                  background: idx === 0 ? COLORS.emerald : idx === 3 ? COLORS.cobalt : '#94A3B8',
                }}
              />
              {source}
            </div>
          ))}
        </div>
      </div>

      {/* ==================== HERO SCHOLAR PAPER CARD ==================== */}
      <div
        style={{
          position: 'absolute',
          left: COL_LEFT,
          top: CARD_TOP,
          width: COL_W,
          height: 368,
          borderRadius: 24,
          background: '#FFFFFF',
          border: '1px solid #E2E8F0',
          boxShadow: SHADOWS.card,
          padding: `${CARD_PAD_TOP}px ${CARD_PAD_X}px`,
          boxSizing: 'border-box',
          opacity: clamp01(cardSpring),
          transform: `translateY(${(1 - cardSpring) * 22}px) scale(${0.975 + 0.025 * cardSpring})`,
        }}
      >
        {/* Row 1: Orion Authentic JournalBadges + [译为中文] Pill */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            height: 44,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
            {/* Badge 1: Nature (dark ink pill) */}
            <div
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 8,
                padding: '8px 16px',
                borderRadius: 10,
                background: '#111418',
                color: '#FFFFFF',
                fontSize: 17,
                fontWeight: 700,
                letterSpacing: '-0.01em',
                opacity: clamp01(badgeSprings[0]),
                transform: `scale(${0.8 + 0.2 * badgeSprings[0]})`,
              }}
            >
              <BookOpen size={16} strokeWidth={2.2} />
              <span>Nature</span>
            </div>

            {/* Badge 2: 1区 Top (crimson soft) */}
            <div
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                padding: '8px 16px',
                borderRadius: 10,
                background: COLORS.dangerSoft,
                border: '1.5px solid #FCA5A5',
                color: COLORS.danger,
                fontSize: 17,
                fontWeight: 700,
                opacity: clamp01(badgeSprings[1]),
                transform: `scale(${0.8 + 0.2 * badgeSprings[1]})`,
              }}
            >
              {ms.q1Badge}
            </div>

            {/* Badge 3: IF 48.5 (cobalt soft) */}
            <div
              style={{
                display: 'inline-flex',
                alignItems: 'baseline',
                gap: 5,
                padding: '8px 16px',
                borderRadius: 10,
                background: COLORS.cobaltSoft,
                border: '1.5px solid rgba(47, 129, 247, 0.30)',
                color: COLORS.cobalt,
                fontFamily: FONTS.mono,
                fontSize: 17,
                fontWeight: 700,
                fontVariantNumeric: 'tabular-nums',
                opacity: clamp01(badgeSprings[2]),
                transform: `scale(${0.8 + 0.2 * badgeSprings[2]})`,
              }}
            >
              <span style={{ fontSize: 14, opacity: 0.78 }}>IF</span>
              <span>48.5</span>
            </div>

            {/* Badge 4: ORCID Verified (emerald soft) */}
            <div
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                padding: '8px 15px',
                borderRadius: 10,
                background: COLORS.emeraldSoft,
                border: '1.5px solid #86EFAC',
                color: COLORS.emerald,
                fontFamily: FONTS.mono,
                fontSize: 16,
                fontWeight: 700,
                opacity: clamp01(badgeSprings[3]),
                transform: `scale(${0.8 + 0.2 * badgeSprings[3]})`,
              }}
            >
              {ms.orcidBadge}
            </div>
          </div>

          {/* Interactive Translate / AI TL;DR Pill Button */}
          <div style={{ position: 'relative' }}>
            {translateRingOpacity > 0.01 && (
              <div
                style={{
                  position: 'absolute',
                  inset: -2 - translateRingT * 12,
                  borderRadius: 9999,
                  border: `2px solid ${COLORS.cobalt}`,
                  opacity: translateRingOpacity,
                  pointerEvents: 'none',
                }}
              />
            )}
            <div
              style={{
                width: TRANSLATE_BTN_W,
                height: TRANSLATE_BTN_H,
                borderRadius: 9999,
                background: translated ? COLORS.cobalt : '#FFFFFF',
                border: `1.5px solid ${translated ? COLORS.cobalt : '#CBD5E1'}`,
                color: translated ? '#FFFFFF' : COLORS.inkPrimary,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 8,
                fontSize: 16.5,
                fontWeight: 600,
                boxShadow: translated
                  ? '0 8px 20px rgba(47, 129, 247, 0.28)'
                  : '0 2px 8px rgba(15, 23, 42, 0.04)',
                transform: `scale(${translated ? 1 + 0.05 * Math.sin(clamp01(translateSpring) * Math.PI) : 1})`,
                boxSizing: 'border-box',
              }}
            >
              {translated ? (
                <>
                  <Check size={18} strokeWidth={2.8} />
                  <span>{ms.actionDone}</span>
                </>
              ) : (
                <>
                  {locale === 'zh' ? (
                    <Languages size={17} strokeWidth={2.2} color={COLORS.cobalt} />
                  ) : (
                    <Sparkles size={17} strokeWidth={2.2} color={COLORS.cobalt} />
                  )}
                  <span>{ms.actionIdle}</span>
                </>
              )}
            </div>
          </div>
        </div>

        {/* Row 2: Crisp Paper Title & Author Line */}
        <div
          style={{
            marginTop: 22,
            fontSize: 31,
            fontWeight: 700,
            color: COLORS.inkPrimary,
            letterSpacing: '-0.022em',
            lineHeight: 1.25,
          }}
        >
          Single-cell atlas of chondrocyte senescence in osteoarthritis
        </div>

        <div
          style={{
            marginTop: 10,
            display: 'flex',
            alignItems: 'center',
            gap: 16,
            fontSize: 16.5,
            color: COLORS.inkSecondary,
            fontWeight: 500,
          }}
        >
          <span>L. Zhang, H. Chen, M. Takahashi</span>
          <span style={{ color: '#CBD5E1' }}>•</span>
          <span style={{ fontFamily: FONTS.mono, fontVariantNumeric: 'tabular-nums' }}>
            2025-03
          </span>
          <span style={{ color: '#CBD5E1' }}>•</span>
          <span style={{ fontFamily: FONTS.mono, fontVariantNumeric: 'tabular-nums' }}>
            Citations 142
          </span>
        </div>

        {/* Row 3: Abstract Smooth EN -> ZH Cross-Fade */}
        <div
          style={{
            marginTop: 22,
            paddingLeft: 18,
            borderLeft: `3.5px solid ${translated ? COLORS.cobalt : '#D0D7E2'}`,
            position: 'relative',
            height: 82,
          }}
        >
          {/* English Abstract */}
          <div
            style={{
              position: 'absolute',
              left: 18,
              right: 0,
              top: 2,
              fontSize: 20,
              lineHeight: 1.58,
              color: '#475569',
              fontWeight: 450,
              opacity: 1 - enFadeOut,
              transform: `translateY(${-8 * enFadeOut}px)`,
            }}
          >
            Single-cell transcriptomic profiling of 48,200 articular chondrocytes reveals an
            MMP13-high senescent subpopulation driving cartilage matrix degradation.
          </div>

          {/* Translated / Distilled Abstract */}
          <div
            style={{
              position: 'absolute',
              left: 18,
              right: 0,
              top: 4,
              fontSize: locale === 'en' ? 21 : 23,
              lineHeight: 1.55,
              color: COLORS.inkPrimary,
              fontWeight: 600,
              letterSpacing: '-0.01em',
              opacity: easeOutExpo(zhFadeIn),
              transform: `translateY(${10 * (1 - easeOutExpo(zhFadeIn))}px)`,
            }}
          >
            {ms.abstractAfter}
          </div>
        </div>
      </div>

      {/* ==================== 12-MONTH SCHOLAR PUBLICATION HEATMAP ==================== */}
      <div
        style={{
          position: 'absolute',
          left: COL_LEFT,
          top: 598,
          width: COL_W,
          height: 394,
          borderRadius: 24,
          background: '#FFFFFF',
          border: '1px solid #E2E8F0',
          boxShadow: SHADOWS.card,
          padding: '28px 42px 26px 42px',
          boxSizing: 'border-box',
          opacity: clamp01(heatmapCardSpring),
          transform: `translateY(${(1 - heatmapCardSpring) * 20}px)`,
        }}
      >
        {/* Heatmap Header */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            marginBottom: 22,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
            <div
              style={{
                width: 34,
                height: 34,
                borderRadius: 10,
                background: COLORS.cobaltSoft,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                color: COLORS.cobalt,
              }}
            >
              <Activity size={18} strokeWidth={2.3} />
            </div>
            <span style={{ fontSize: 20, fontWeight: 700, color: COLORS.inkPrimary }}>
              {ms.heatmapTitle}
            </span>
            <span
              style={{
                fontFamily: locale === 'zh' ? copy.fontSans : FONTS.mono,
                fontSize: 13.5,
                fontWeight: 600,
                color: COLORS.inkMuted,
                background: '#F1F5F9',
                padding: '4px 10px',
                borderRadius: 8,
                fontVariantNumeric: 'tabular-nums',
              }}
            >
              {ms.journalsBadge}
            </span>
          </div>

          {/* Cobalt Intensity Scale Legend */}
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 8,
              fontFamily: FONTS.mono,
              fontSize: 13,
              color: COLORS.inkMuted,
            }}
          >
            <span>0</span>
            {HEAT_COLORS.map((hex) => (
              <div
                key={hex}
                style={{
                  width: 16,
                  height: 16,
                  borderRadius: 5,
                  background: hex,
                }}
              />
            ))}
            <span>4+</span>
          </div>
        </div>

        {/* 4 x 12 Rounded Cell Heatmap Grid */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          {SCHOLARS.map((scholar, rIdx) => (
            <div
              key={scholar}
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 18,
              }}
            >
              <div
                style={{
                  width: 148,
                  textAlign: 'right',
                  fontSize: 16.5,
                  fontWeight: 600,
                  color: rIdx === 0 ? COLORS.inkPrimary : COLORS.inkSecondary,
                  flexShrink: 0,
                }}
              >
                {scholar}
              </div>

              <div
                style={{
                  flex: 1,
                  display: 'grid',
                  gridTemplateColumns: 'repeat(12, 1fr)',
                  gap: 11,
                }}
              >
                {HEATMAP_MATRIX[rIdx].map((level, cIdx) => {
                  // Populate smoothly left-to-right as S6 settles (286..336f) so f=1195 (343f) is richly filled
                  const colStart = 286 + cIdx * 3.0 + rIdx * 1.0;
                  const cellT = easeOutExpo(clamp01((frame - colStart) / 14));
                  const isActive = level > 0 && cellT > 0.02;
                  // Secondary audio-synced shimmer cascade across 340..388f on spike cells
                  const shimmerStart = 340 + cIdx * 3.2;
                  const shimmerT = clamp01((frame - shimmerStart) / 12);
                  const shimmerWave =
                    level >= 3 && shimmerT > 0 && shimmerT < 1
                      ? Math.sin(shimmerT * Math.PI)
                      : 0;
                  const spikeBump =
                    1 +
                    (level >= 3 && cellT > 0 && cellT < 1 ? 0.08 * Math.sin(cellT * Math.PI) : 0) +
                    shimmerWave * 0.07;

                  return (
                    <div
                      key={`${rIdx}-${cIdx}`}
                      style={{
                        height: 48,
                        borderRadius: 11,
                        background: '#F1F5F9',
                        position: 'relative',
                        overflow: 'hidden',
                        transform: `scale(${spikeBump})`,
                      }}
                    >
                      {isActive && (
                        <div
                          style={{
                            position: 'absolute',
                            inset: 0,
                            borderRadius: 11,
                            background: HEAT_COLORS[level],
                            opacity: cellT,
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'center',
                            boxShadow:
                              level === 4 || shimmerWave > 0.25
                                ? 'inset 0 1px 0 rgba(255,255,255,0.34), 0 4px 14px rgba(29, 78, 216, 0.28)'
                                : 'none',
                          }}
                        >
                          {level >= 3 && (
                            <span
                              style={{
                                fontFamily: FONTS.mono,
                                fontSize: 14.5,
                                fontWeight: 700,
                                color: '#FFFFFF',
                                fontVariantNumeric: 'tabular-nums',
                              }}
                            >
                              {level}
                            </span>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          ))}

          {/* Month Tick Footer Row */}
          <div style={{ display: 'flex', alignItems: 'center', gap: 18, marginTop: 4 }}>
            <div style={{ width: 148, flexShrink: 0 }} />
            <div
              style={{
                flex: 1,
                display: 'grid',
                gridTemplateColumns: 'repeat(12, 1fr)',
                gap: 11,
              }}
            >
              {ms.months.map((m) => (
                <div
                  key={m}
                  style={{
                    textAlign: 'center',
                    fontFamily: FONTS.mono,
                    fontSize: 13.5,
                    fontWeight: 500,
                    color: COLORS.inkMuted,
                    fontVariantNumeric: 'tabular-nums',
                  }}
                >
                  {m}
                </div>
              ))}
            </div>
          </div>
        </div>
      </div>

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

export default MacroScholarRadar;
