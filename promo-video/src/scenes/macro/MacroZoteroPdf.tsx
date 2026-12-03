import React from 'react';
import { spring } from 'remotion';
import {
  BookPlus,
  Bot,
  Check,
  FileText,
  Lightbulb,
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
import { Cursor, type CursorKind } from '../../components/Cursor';
import { PROMO_COPY, type Locale } from '../../i18n';

export interface MacroZoteroPdfProps {
  frame: number;
  locale?: Locale;
}

// Deterministic Panel-A scatter points (Healthy vs OA MMP13 log2 expression)
const HEALTHY_DOTS: ReadonlyArray<readonly [number, number]> = [
  [76, 178],
  [88, 166],
  [96, 184],
  [104, 158],
  [112, 172],
  [118, 190],
  [126, 164],
  [134, 175],
  [84, 152],
  [108, 146],
  [122, 182],
  [94, 169],
  [115, 160],
  [101, 179],
];

const OA_DOTS: ReadonlyArray<readonly [number, number]> = [
  [234, 72],
  [244, 58],
  [252, 86],
  [260, 64],
  [268, 78],
  [276, 52],
  [284, 68],
  [292, 82],
  [240, 94],
  [256, 48],
  [272, 62],
  [286, 74],
  [264, 90],
  [248, 69],
  [280, 59],
];

// Deterministic 5 genes x 6 clusters Z-scored heatmap matrix (Figure 2B)
const HEATMAP_GENES = ['COL2A1', 'ACAN', 'MMP13', 'IL1B', 'SOX9'] as const;
const HEATMAP_CLUSTERS = ['C0', 'C1', 'C2', 'C3', 'C4', 'C5'] as const;
const HEATMAP_VALUES: ReadonlyArray<ReadonlyArray<number>> = [
  [0.86, 0.74, 0.62, 0.24, 0.12, 0.08], // COL2A1 (high in healthy)
  [0.78, 0.82, 0.56, 0.28, 0.16, 0.14], // ACAN
  [0.10, 0.14, 0.22, 0.72, 0.94, 0.98], // MMP13 (strong OA spike)
  [0.12, 0.18, 0.28, 0.68, 0.84, 0.90], // IL1B
  [0.80, 0.70, 0.58, 0.34, 0.20, 0.16], // SOX9
];

const ZOTERO_DOTS = [
  COLORS.zoteroYellow,
  COLORS.zoteroRed,
  COLORS.zoteroGreen,
  COLORS.zoteroBlue,
  COLORS.zoteroPurple,
] as const;

// Scientific blue-slate-coral heatmap palette
function heatmapCellColor(v: number): string {
  if (v < 0.2) return '#1D4E89';
  if (v < 0.35) return '#3B82C4';
  if (v < 0.55) return '#89B8DF';
  if (v < 0.7) return '#F4D4C8';
  if (v < 0.85) return '#EC7A5C';
  return '#C93B2B';
}

// Exact layout & interaction geometry (1920x1080 panel coordinates)
const LEFT_PANE_W = 1152; // 60%
const RIGHT_PANE_W = 768; // 40%

// Exact marquee rectangle framing Figure 2B heatmap (420 x 286 px)
const MARQUEE_X0 = 600;
const MARQUEE_Y0 = 384;
const MARQUEE_W = 420;
const MARQUEE_H = 286;
const MARQUEE_X1 = MARQUEE_X0 + MARQUEE_W; // 1020
const MARQUEE_Y1 = MARQUEE_Y0 + MARQUEE_H; // 670

// Floating pill toolbar directly above marquee box (clears Figure 2B header cleanly)
const TOOLBAR_X = MARQUEE_X0; // 600
const TOOLBAR_Y = 286;
const ASK_BTN_W = 148;
const ASK_BTN_H = 40;
const ASK_BTN_CX = TOOLBAR_X + 8 + ASK_BTN_W / 2; // 682
const ASK_BTN_CY = TOOLBAR_Y + 7 + ASK_BTN_H / 2; // 313

// Exact Writeback button coordinates in Right AI Pane
const WRITEBACK_BTN_X = LEFT_PANE_W + 36; // 1188
const WRITEBACK_BTN_Y = 676;
const WRITEBACK_BTN_W = 248;
const WRITEBACK_BTN_H = 56;
const WRITEBACK_BTN_CX = WRITEBACK_BTN_X + WRITEBACK_BTN_W / 2; // 1312
const WRITEBACK_BTN_CY = WRITEBACK_BTN_Y + WRITEBACK_BTN_H / 2; // 704

const lerp = (a: number, b: number, t: number): number => a + (b - a) * t;

const MiniHeatmapCropSvg: React.FC = () => (
  <svg width={108} height={72} viewBox="0 0 108 72" style={{ display: 'block' }}>
    <rect width={108} height={72} rx={5} fill="#FFFFFF" />
    {HEATMAP_VALUES.map((row, r) =>
      row.map((val, c) => (
        <rect
          key={`${r}-${c}`}
          x={14 + c * 14.5}
          y={8 + r * 11.2}
          width={12.8}
          height={9.5}
          rx={1.8}
          fill={heatmapCellColor(val)}
        />
      )),
    )}
    <rect
      x={13}
      y={29.5}
      width={88.5}
      height={11.5}
      rx={2}
      fill="none"
      stroke="#111418"
      strokeWidth={1.1}
      strokeDasharray="2.5 1.5"
    />
  </svg>
);

export const MacroZoteroPdf: React.FC<MacroZoteroPdfProps> = ({ frame, locale = 'zh' }) => {
  const copy = PROMO_COPY[locale];
  const mz = copy.macroZotero;
  // Beat timings (local 60fps frames) — lock marquee at 76f so f=935 (83f) is 100% crisp
  const dragT = frame < 30 ? 0 : easeInOutCubic(clamp01((frame - 30) / (76 - 30)));
  const marqueeVisible = frame >= 30 && dragT > 0.005;
  const marqueeLocked = frame >= 76;

  const curW = Math.max(0, Math.round(MARQUEE_W * dragT));
  const curH = Math.max(0, Math.round(MARQUEE_H * dragT));

  // Lock flash pulse at 76f
  const lockFlashT = clamp01((frame - 76) / 16);
  const lockRingOpacity = marqueeLocked && lockFlashT < 1 ? (1 - lockFlashT) * 0.65 : 0;

  // Floating pill toolbar pops sharply at 76f (full opacity by 81f, well before f=935 / 83f)
  const toolbarSpring =
    frame >= 76
      ? spring({
          frame: frame - 76,
          fps: VIDEO_FPS,
          config: SPRING_POP,
        })
      : 0;
  const toolbarOpacity = frame >= 76 ? clamp01((frame - 76) / 5) : 0;

  // Click "问 Codex" at 111f — smooth cross-fade starter prompts out with zero blank frame
  const askClicked = frame >= 111;
  const askPressT = frame >= 111 && frame <= 122 ? Math.sin(((frame - 111) / 11) * Math.PI) : 0;
  const starterOpacity = 1 - clamp01((frame - 111) / 5);

  // Codex response cards (start at 111f with frame-110 offset so 111f is already visible)
  const userMsgSpring =
    frame >= 111
      ? spring({
          frame: frame - 110,
          fps: VIDEO_FPS,
          config: SPRING_SNAPPY,
        })
      : 0;
  const aiCardSpring =
    frame >= 117
      ? spring({
          frame: frame - 117,
          fps: VIDEO_FPS,
          config: SPRING_SNAPPY,
        })
      : 0;

  // Deterministic streaming reveal for the 3 ultra-concise analysis lines (120..162f)
  const line1Progress = clamp01((frame - 120) / 14);
  const line2Progress = clamp01((frame - 134) / 14);
  const line3Progress = clamp01((frame - 148) / 14);
  const streamDone = frame >= 162;

  // Click "写回 Zotero" at 183f
  const writebackClicked = frame >= 183;
  const writebackSpring =
    frame >= 183
      ? spring({
          frame: frame - 183,
          fps: VIDEO_FPS,
          config: SPRING_SNAPPY,
        })
      : 0;
  const writebackRingT = clamp01((frame - 183) / 28);
  const writebackRingOpacity =
    writebackClicked && writebackRingT < 1 ? (1 - writebackRingT) * 0.65 : 0;

  // Cursor trajectory
  let cursorX = 310;
  let cursorY = 260;
  let cursorKind: CursorKind = 'crosshair';
  let clicking = false;
  let clickProgress: number | undefined = undefined;
  let cursorOpacity = 1;

  if (frame < 30) {
    const t = easeInOutCubic(frame / 30);
    cursorX = lerp(310, MARQUEE_X0, t);
    cursorY = lerp(260, MARQUEE_Y0, t);
    cursorKind = 'crosshair';
    cursorOpacity = clamp01(frame / 8);
  } else if (frame <= 76) {
    cursorX = MARQUEE_X0 + curW;
    cursorY = MARQUEE_Y0 + curH;
    cursorKind = 'crosshair';
    clicking = true;
    if (frame <= 42) {
      clickProgress = clamp01((frame - 30) / 12);
    }
  } else if (frame < 86) {
    cursorX = MARQUEE_X1;
    cursorY = MARQUEE_Y1;
    cursorKind = 'crosshair';
  } else if (frame < 111) {
    const t = easeInOutCubic((frame - 86) / (111 - 86));
    cursorX = lerp(MARQUEE_X1, ASK_BTN_CX, t);
    cursorY = lerp(MARQUEE_Y1, ASK_BTN_CY, t);
    cursorKind = 'pointer';
  } else if (frame < 158) {
    cursorX = ASK_BTN_CX;
    cursorY = ASK_BTN_CY;
    cursorKind = 'pointer';
    if (frame <= 126) {
      clickProgress = clamp01((frame - 111) / 15);
    }
  } else if (frame < 183) {
    const t = easeInOutCubic((frame - 158) / (183 - 158));
    cursorX = lerp(ASK_BTN_CX, WRITEBACK_BTN_CX, t);
    cursorY = lerp(ASK_BTN_CY, WRITEBACK_BTN_CY, t);
    cursorKind = 'pointer';
  } else {
    cursorX = WRITEBACK_BTN_CX;
    cursorY = WRITEBACK_BTN_CY;
    cursorKind = 'pointer';
    if (frame <= 199) {
      clickProgress = clamp01((frame - 183) / 16);
    }
    if (frame >= 212) {
      cursorOpacity = 1 - clamp01((frame - 212) / 14);
    }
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
        flexShrink: 0,
      }}
    >
      {/* ==================== LEFT PDF PANE (60%) ==================== */}
      <div
        style={{
          position: 'absolute',
          left: 0,
          top: 0,
          width: LEFT_PANE_W,
          height: 1080,
          background: '#F4F6FA',
          borderRight: '1px solid #E5E9F0',
          boxSizing: 'border-box',
        }}
      >
        {/* Minimal Authentic Orion PDF Top Bar */}
        <div
          style={{
            height: 60,
            padding: '0 32px',
            background: '#FFFFFF',
            borderBottom: '1px solid #E5E9F0',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
            <div
              style={{
                width: 30,
                height: 30,
                borderRadius: 8,
                background: COLORS.cobaltSoft,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                color: COLORS.cobalt,
              }}
            >
              <FileText size={16} strokeWidth={2.2} />
            </div>
            <span
              style={{
                fontSize: 16,
                fontWeight: 600,
                color: COLORS.inkPrimary,
                letterSpacing: '-0.01em',
              }}
            >
              Nature_2025_Chondrocyte_OA.pdf
            </span>
            <span
              style={{
                fontSize: 13,
                fontFamily: FONTS.mono,
                color: COLORS.inkMuted,
                background: '#F1F5F9',
                padding: '3px 9px',
                borderRadius: 6,
                fontVariantNumeric: 'tabular-nums',
              }}
            >
              p. 4 / 12
            </span>
          </div>

          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 10,
              fontFamily: FONTS.mono,
              fontSize: 13,
              color: COLORS.inkSecondary,
              fontVariantNumeric: 'tabular-nums',
            }}
          >
            <span
              style={{
                padding: '4px 10px',
                borderRadius: 7,
                border: '1px solid #E2E8F0',
                background: '#F8FAFC',
              }}
            >
              150%
            </span>
            <span
              style={{
                padding: '4px 10px',
                borderRadius: 7,
                background: COLORS.cobaltSoft,
                color: COLORS.cobalt,
                fontWeight: 600,
              }}
            >
              Zotero 7
            </span>
          </div>
        </div>

        {/* Elevated White Academic PDF Page */}
        <div
          style={{
            position: 'absolute',
            left: 64,
            top: 86,
            width: 1024,
            height: 942,
            background: '#FFFFFF',
            borderRadius: 14,
            border: '1px solid #E5E9F0',
            boxShadow: SHADOWS.card,
            overflow: 'hidden',
          }}
        >
          {/* Journal Running Head */}
          <div
            style={{
              position: 'absolute',
              left: 44,
              right: 44,
              top: 28,
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              paddingBottom: 12,
              borderBottom: '1px solid #EDF1F6',
              fontFamily: FONTS.mono,
              fontSize: 12,
              letterSpacing: '0.06em',
              color: '#8A94A6',
            }}
          >
            <span>ARTICLE · NATURE · VOL 638</span>
            <span>SINGLE-CELL OA ATLAS</span>
          </div>

          {/* Authentic Paper Body Prose Excerpt */}
          <div
            style={{
              position: 'absolute',
              left: 44,
              right: 44,
              top: 82,
              fontFamily: FONTS.serif,
              fontSize: 15,
              lineHeight: 1.65,
              color: '#526072',
              display: 'grid',
              gridTemplateColumns: '1fr 1fr',
              gap: 28,
            }}
          >
            <p style={{ margin: 0 }}>
              Differential expression across 48,200 articular chondrocytes identified a discrete
              hypertrophic-senescent cluster (C4–C5) enriched in osteoarthritic cartilage lesions.
            </p>
            <p style={{ margin: 0 }}>
              Catabolic matrix metalloproteinase{' '}
              <em style={{ fontStyle: 'italic', color: '#1E293B' }}>MMP13</em> and{' '}
              <em style={{ fontStyle: 'italic', color: '#1E293B' }}>IL1B</em> exhibited robust
              co-activation inversely correlated with anabolic{' '}
              <em style={{ fontStyle: 'italic', color: '#1E293B' }}>COL2A1</em>.
            </p>
          </div>

          {/* ==================== FIGURE 2 SCIENTIFIC CARD ==================== */}
          <div
            style={{
              position: 'absolute',
              left: 44,
              top: 196,
              width: 936,
              height: 540,
              borderRadius: 12,
              border: '1px solid #E5E9F0',
              background: '#FCFDFE',
              padding: '22px 26px',
              boxSizing: 'border-box',
            }}
          >
            {/* Figure Title (all left-aligned so floating toolbar never covers metadata) */}
            <div
              style={{
                display: 'flex',
                alignItems: 'baseline',
                gap: 12,
                marginBottom: 18,
              }}
            >
              <span
                style={{
                  fontSize: 18,
                  fontWeight: 700,
                  color: COLORS.inkPrimary,
                  letterSpacing: '-0.01em',
                }}
              >
                Figure 2
              </span>
              <span style={{ fontSize: 15, color: COLORS.inkSecondary, fontWeight: 500 }}>
                Single-cell OA Cluster Expression
              </span>
              <span
                style={{
                  fontFamily: FONTS.mono,
                  fontSize: 12,
                  color: COLORS.inkMuted,
                }}
              >
                · n = 48,200 cells
              </span>
            </div>

            {/* Panel A (Left Scatter/Violin) + Panel B (Right 6x5 Heatmap) */}
            <div style={{ display: 'flex', gap: 22, alignItems: 'flex-start' }}>
              {/* Panel A: Violin / Jittered Scatter Plot */}
              <div
                style={{
                  width: 442,
                  height: 364,
                  background: '#FFFFFF',
                  border: '1px solid #EDF1F6',
                  borderRadius: 10,
                  padding: '14px 16px',
                  boxSizing: 'border-box',
                }}
              >
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    marginBottom: 6,
                  }}
                >
                  <span style={{ fontSize: 14, fontWeight: 700, color: COLORS.inkPrimary }}>
                    a{' '}
                    <span style={{ fontWeight: 500, color: COLORS.inkSecondary }}>
                      MMP13 Expression (log₂ CPM)
                    </span>
                  </span>
                </div>

                <svg width={408} height={304} viewBox="0 0 380 260" style={{ display: 'block' }}>
                  {/* Horizontal Gridlines */}
                  {[40, 90, 140, 190, 226].map((y, idx) => (
                    <g key={y}>
                      <line
                        x1={44}
                        y1={y}
                        x2={358}
                        y2={y}
                        stroke={idx === 4 ? '#CBD5E1' : '#F1F5F9'}
                        strokeWidth={idx === 4 ? 1.4 : 1}
                      />
                      <text
                        x={34}
                        y={y + 4}
                        textAnchor="end"
                        fontSize={11}
                        fontFamily={FONTS.mono}
                        fill="#8A94A6"
                      >
                        {[8, 6, 4, 2, 0][idx]}
                      </text>
                    </g>
                  ))}
                  {/* Y axis line */}
                  <line x1={44} y1={32} x2={44} y2={226} stroke="#CBD5E1" strokeWidth={1.4} />

                  {/* Violin silhouettes */}
                  <path
                    d="M106 126 C132 142, 144 166, 136 184 C128 202, 114 210, 106 212 C98 210, 84 202, 76 184 C68 166, 80 142, 106 126 Z"
                    fill="rgba(47, 129, 247, 0.14)"
                    stroke="#2F81F7"
                    strokeWidth={1.6}
                  />
                  <path
                    d="M264 38 C294 50, 308 72, 298 92 C288 112, 274 122, 264 126 C254 122, 240 112, 230 92 C220 72, 234 50, 264 38 Z"
                    fill="rgba(224, 90, 71, 0.16)"
                    stroke="#E05A47"
                    strokeWidth={1.6}
                  />

                  {/* Healthy dots */}
                  {HEALTHY_DOTS.map(([cx, cy], idx) => (
                    <circle
                      key={`h-${idx}`}
                      cx={cx}
                      cy={cy}
                      r={4.2}
                      fill="#2F81F7"
                      fillOpacity={0.78}
                    />
                  ))}
                  {/* OA dots */}
                  {OA_DOTS.map(([cx, cy], idx) => (
                    <circle
                      key={`o-${idx}`}
                      cx={cx}
                      cy={cy}
                      r={4.2}
                      fill="#E05A47"
                      fillOpacity={0.82}
                    />
                  ))}

                  {/* Median bars */}
                  <line x1={82} y1={171} x2={130} y2={171} stroke="#111418" strokeWidth={2.4} />
                  <line x1={238} y1={70} x2={290} y2={70} stroke="#111418" strokeWidth={2.4} />

                  {/* Significance bracket */}
                  <path
                    d="M106 34 L106 22 L264 22 L264 34"
                    fill="none"
                    stroke="#111418"
                    strokeWidth={1.4}
                  />
                  <text
                    x={185}
                    y={16}
                    textAnchor="middle"
                    fontSize={12}
                    fontWeight={700}
                    fontFamily={FONTS.mono}
                    fill="#111418"
                  >
                    p &lt; 0.001 ***
                  </text>

                  {/* Group X labels */}
                  <text
                    x={106}
                    y={248}
                    textAnchor="middle"
                    fontSize={13}
                    fontWeight={600}
                    fill="#334155"
                  >
                    Healthy
                  </text>
                  <text
                    x={264}
                    y={248}
                    textAnchor="middle"
                    fontSize={13}
                    fontWeight={600}
                    fill="#C93B2B"
                  >
                    OA Lesion
                  </text>
                </svg>
              </div>

              {/* Panel B: 6x5 Gene Heatmap — Exact Target of Marquee Box! */}
              <div
                style={{
                  width: 420,
                  height: 364,
                  background: '#FFFFFF',
                  border: '1px solid #EDF1F6',
                  borderRadius: 10,
                  padding: '14px 16px',
                  boxSizing: 'border-box',
                }}
              >
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    marginBottom: 14,
                  }}
                >
                  <span style={{ fontSize: 14, fontWeight: 700, color: COLORS.inkPrimary }}>
                    b{' '}
                    <span style={{ fontWeight: 500, color: COLORS.inkSecondary }}>
                      Cluster Z-Score Matrix
                    </span>
                  </span>
                  <span
                    style={{
                      fontSize: 11.5,
                      fontFamily: FONTS.mono,
                      fontWeight: 600,
                      color: '#C93B2B',
                      background: '#FEE2E2',
                      padding: '2px 7px',
                      borderRadius: 5,
                    }}
                  >
                    2.8× OA
                  </span>
                </div>

                {/* Exact Heatmap SVG inside (MARQUEE_X0=592, MARQUEE_Y0=368 -> 420x286) */}
                <svg width={388} height={268} viewBox="0 0 388 268" style={{ display: 'block' }}>
                  {/* Cluster Column Headers */}
                  {HEATMAP_CLUSTERS.map((cl, c) => (
                    <text
                      key={cl}
                      x={98 + c * 42}
                      y={16}
                      textAnchor="middle"
                      fontSize={12}
                      fontWeight={600}
                      fontFamily={FONTS.mono}
                      fill={c >= 4 ? '#C93B2B' : '#475569'}
                    >
                      {cl}
                    </text>
                  ))}

                  {/* Gene Rows & Cells */}
                  {HEATMAP_GENES.map((gene, r) => (
                    <g key={gene}>
                      <text
                        x={68}
                        y={48 + r * 42}
                        textAnchor="end"
                        fontSize={12.5}
                        fontWeight={gene === 'MMP13' ? 700 : 600}
                        fontFamily={FONTS.mono}
                        fill={gene === 'MMP13' ? '#111418' : '#475569'}
                      >
                        {gene}
                      </text>
                      {HEATMAP_VALUES[r].map((val, c) => (
                        <rect
                          key={`${r}-${c}`}
                          x={79 + c * 42}
                          y={26 + r * 42}
                          width={38}
                          height={36}
                          rx={5}
                          fill={heatmapCellColor(val)}
                        />
                      ))}
                    </g>
                  ))}

                  {/* Vertical Colorbar on right */}
                  <defs>
                    <linearGradient id="orionHeatScale" x1="0" y1="1" x2="0" y2="0">
                      <stop offset="0%" stopColor="#1D4E89" />
                      <stop offset="35%" stopColor="#89B8DF" />
                      <stop offset="65%" stopColor="#F4D4C8" />
                      <stop offset="100%" stopColor="#C93B2B" />
                    </linearGradient>
                  </defs>
                  <rect
                    x={344}
                    y={34}
                    width={12}
                    height={190}
                    rx={4}
                    fill="url(#orionHeatScale)"
                  />
                  <text
                    x={362}
                    y={43}
                    fontSize={10.5}
                    fontFamily={FONTS.mono}
                    fill="#64748B"
                  >
                    +2
                  </text>
                  <text
                    x={362}
                    y={132}
                    fontSize={10.5}
                    fontFamily={FONTS.mono}
                    fill="#64748B"
                  >
                    0
                  </text>
                  <text
                    x={362}
                    y={222}
                    fontSize={10.5}
                    fontFamily={FONTS.mono}
                    fill="#64748B"
                  >
                    -2
                  </text>

                  {/* Bottom Axis Caption */}
                  <text
                    x={204}
                    y={254}
                    textAnchor="middle"
                    fontSize={11.5}
                    fontFamily={FONTS.mono}
                    fill="#64748B"
                  >
                    Healthy (C0–C2) · OA Senescent (C3–C5)
                  </text>
                </svg>
              </div>
            </div>

            {/* Authentic Compact Figure Legend */}
            <div
              style={{
                marginTop: 18,
                paddingTop: 14,
                borderTop: '1px solid #EDF1F6',
                fontFamily: FONTS.sans,
                fontSize: 13.5,
                lineHeight: 1.55,
                color: '#5A6577',
              }}
            >
              <strong style={{ color: COLORS.inkPrimary }}>a,</strong> Violin distribution of
              single-cell <em>MMP13</em> expression (Wilcoxon rank-sum test,{' '}
              <span style={{ fontFamily: FONTS.mono }}>p &lt; 0.001</span>).{' '}
              <strong style={{ color: COLORS.inkPrimary }}>b,</strong> Standardized marker gene
              expression across six chondrocyte clusters highlighting catabolic activation in C4–C5.
            </div>
          </div>

          {/* Lower PDF Paragraph Continuation */}
          <div
            style={{
              position: 'absolute',
              left: 44,
              right: 44,
              top: 768,
              fontFamily: FONTS.serif,
              fontSize: 15,
              lineHeight: 1.7,
              color: '#64748B',
              display: 'grid',
              gridTemplateColumns: '1fr 1fr',
              gap: 28,
            }}
          >
            <p style={{ margin: 0 }}>
              Pathway enrichment of the C4–C5 gene signature revealed significant activation of
              canonical NF-κB and IL-1β inflammatory signaling cascades.
            </p>
            <p style={{ margin: 0 }}>
              Pharmacological blockade of downstream IKKβ attenuated matrix degradation markers in
              primary human OA chondrocyte explants.
            </p>
          </div>
        </div>

        {/* ==================== ORION MARQUEE BOX OVERLAY ==================== */}
        {marqueeVisible && (
          <div
            style={{
              position: 'absolute',
              left: MARQUEE_X0,
              top: MARQUEE_Y0,
              width: curW,
              height: curH,
              border: '1.5px solid #2F81F7',
              background: 'rgba(47, 129, 247, 0.10)',
              borderRadius: 4,
              boxShadow:
                '0 0 0 1px rgba(255, 255, 255, 0.7) inset, 0 6px 18px rgba(47, 129, 247, 0.16)',
              boxSizing: 'border-box',
              pointerEvents: 'none',
            }}
          >
            {/* Subtle lock pulse outline at 81f */}
            {lockRingOpacity > 0.01 && (
              <div
                style={{
                  position: 'absolute',
                  inset: -4 - lockFlashT * 8,
                  borderRadius: 8,
                  border: '2px solid #2F81F7',
                  opacity: lockRingOpacity,
                }}
              />
            )}

            {/* 4 Crisp 8px White-Fill Cobalt-Stroke Corner Handles */}
            {[
              { left: -4, top: -4 },
              { right: -4, top: -4 },
              { left: -4, bottom: -4 },
              { right: -4, bottom: -4 },
            ].map((pos, idx) => (
              <div
                key={idx}
                style={{
                  position: 'absolute',
                  ...pos,
                  width: 8,
                  height: 8,
                  borderRadius: 9999,
                  background: '#FFFFFF',
                  border: '1.8px solid #2F81F7',
                  boxShadow: '0 1px 4px rgba(15, 23, 42, 0.25)',
                  boxSizing: 'border-box',
                }}
              />
            ))}

            {/* Live Pixel Dimension Badge — outside bottom-right edge so zero caption text is covered */}
            {curW > 70 && curH > 32 && (
              <div
                style={{
                  position: 'absolute',
                  right: 0,
                  bottom: -30,
                  padding: '3px 9px',
                  borderRadius: 6,
                  background: 'rgba(17, 20, 24, 0.88)',
                  color: '#FFFFFF',
                  fontFamily: FONTS.mono,
                  fontSize: 12.5,
                  fontWeight: 600,
                  fontVariantNumeric: 'tabular-nums',
                  letterSpacing: '0.02em',
                  boxShadow: '0 2px 8px rgba(15, 23, 42, 0.16)',
                }}
              >
                {curW} × {curH}
              </div>
            )}
          </div>
        )}

        {/* ==================== FROSTED FLOATING PILL TOOLBAR ==================== */}
        {frame >= 76 && (
          <div
            style={{
              position: 'absolute',
              left: TOOLBAR_X,
              top: TOOLBAR_Y,
              height: 54,
              padding: '7px 16px 7px 8px',
              background: 'rgba(255, 255, 255, 0.98)',
              border: '1px solid #D0D7E2',
              borderRadius: 9999,
              boxShadow: SHADOWS.floating,
              display: 'flex',
              alignItems: 'center',
              gap: 12,
              boxSizing: 'border-box',
              opacity: toolbarOpacity,
              transform: `translateY(${(1 - toolbarSpring) * 10}px) scale(${0.92 + 0.08 * toolbarSpring})`,
              transformOrigin: 'left bottom',
            }}
          >
            {/* Primary Cobalt Pill: ✦ 问 AI / Ask AI */}
            <div
              style={{
                width: ASK_BTN_W,
                height: ASK_BTN_H,
                borderRadius: 9999,
                background: askClicked ? '#1D6FE8' : COLORS.cobalt,
                color: '#FFFFFF',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 7,
                fontSize: 16,
                fontWeight: 600,
                boxShadow: '0 4px 14px rgba(47, 129, 247, 0.34)',
                transform: `scale(${1 - 0.06 * askPressT})`,
              }}
            >
              <Sparkles size={16} strokeWidth={2.3} />
              <span>{mz.askBtn}</span>
            </div>

            {/* Secondary Action: 存为 Idea / Save Idea */}
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 6,
                padding: '0 8px',
                fontSize: 15,
                fontWeight: 600,
                color: '#334155',
              }}
            >
              <Lightbulb size={16} strokeWidth={2.1} color="#D97706" />
              <span>{mz.saveIdeaToolbar}</span>
            </div>

            {/* Divider */}
            <div style={{ width: 1, height: 22, background: '#E2E8F0' }} />

            {/* 5 Authentic Zotero Highlight Dots */}
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              {ZOTERO_DOTS.map((hex) => (
                <div
                  key={hex}
                  style={{
                    width: 17,
                    height: 17,
                    borderRadius: 9999,
                    background: hex,
                    boxShadow: 'inset 0 0 0 1.5px rgba(15, 23, 42, 0.14)',
                  }}
                />
              ))}
            </div>
          </div>
        )}
      </div>

      {/* ==================== RIGHT CODEX PANE (40%) ==================== */}
      <div
        style={{
          position: 'absolute',
          left: LEFT_PANE_W,
          top: 0,
          width: RIGHT_PANE_W,
          height: 1080,
          background: '#FFFFFF',
          boxSizing: 'border-box',
        }}
      >
        {/* Codex Pane Top Bar */}
        <div
          style={{
            height: 60,
            padding: '0 36px',
            borderBottom: '1px solid #E5E9F0',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 11 }}>
            <div
              style={{
                width: 32,
                height: 32,
                borderRadius: 9,
                background: COLORS.cobaltSoft,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                color: COLORS.cobalt,
              }}
            >
              <Bot size={18} strokeWidth={2.2} />
            </div>
            <span style={{ fontSize: 19, fontWeight: 700, color: COLORS.inkPrimary }}>
              {mz.engineTitle}
            </span>
            <div
              style={{
                width: 8,
                height: 8,
                borderRadius: 9999,
                background: COLORS.emerald,
              }}
            />
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <span
              style={{
                fontFamily: FONTS.mono,
                fontSize: 12.5,
                fontWeight: 600,
                color: COLORS.inkSecondary,
                background: '#F1F5F9',
                padding: '4px 10px',
                borderRadius: 7,
              }}
            >
              {mz.engineBadge}
            </span>
            <span
              style={{
                fontFamily: FONTS.mono,
                fontSize: 12.5,
                fontWeight: 600,
                color: COLORS.cobalt,
                background: COLORS.cobaltSoft,
                padding: '4px 9px',
                borderRadius: 7,
              }}
            >
              Vision
            </span>
          </div>
        </div>

        {/* Active Context Strip */}
        <div
          style={{
            margin: '28px 36px 0 36px',
            padding: '12px 16px',
            borderRadius: 12,
            background: '#F8FAFC',
            border: '1px solid #E5E9F0',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
          }}
        >
          <span style={{ fontSize: 14.5, fontWeight: 600, color: COLORS.inkSecondary }}>
            {mz.contextPrefix}
          </span>
          <span
            style={{
              fontFamily: FONTS.mono,
              fontSize: 12.5,
              fontWeight: 600,
              color: COLORS.emerald,
              background: COLORS.emeraldSoft,
              padding: '3px 9px',
              borderRadius: 9999,
            }}
          >
            {mz.linkedBadge}
          </span>
        </div>

        {/* Pre-click clean quick prompts (smooth 5f cross-fade out at 111f so pane never flashes blank) */}
        {starterOpacity > 0.01 && (
          <div
            style={{
              position: 'absolute',
              left: 36,
              right: 36,
              top: 180,
              opacity: starterOpacity,
              transform: `translateY(${(1 - starterOpacity) * -8}px)`,
            }}
          >
            <div
              style={{
                display: 'flex',
                flexDirection: 'column',
                gap: 14,
              }}
            >
              {mz.starterPrompts.map((prompt) => (
                <div
                  key={prompt}
                  style={{
                    padding: '16px 20px',
                    borderRadius: 14,
                    border: '1px solid #E5E9F0',
                    background: '#FFFFFF',
                    fontSize: 17,
                    fontWeight: 500,
                    color: COLORS.inkSecondary,
                    display: 'flex',
                    alignItems: 'center',
                    gap: 10,
                  }}
                >
                  <Sparkles size={16} color={COLORS.cobalt} />
                  <span>{prompt}</span>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Active AI Multimodal Turn (111f+) */}
        {askClicked && (
          <div style={{ padding: '32px 36px 0 36px' }}>
            {/* Cropped Figure 2B User Message Bubble */}
            <div
              style={{
                display: 'flex',
                justifyContent: 'flex-end',
                opacity: clamp01(userMsgSpring),
                transform: `translateY(${(1 - userMsgSpring) * 16}px)`,
              }}
            >
              <div
                style={{
                  background: '#F0F6FF',
                  border: '1px solid rgba(47, 129, 247, 0.24)',
                  borderRadius: 16,
                  padding: '14px 18px',
                  display: 'flex',
                  alignItems: 'center',
                  gap: 16,
                  maxWidth: 620,
                }}
              >
                <div
                  style={{
                    borderRadius: 8,
                    overflow: 'hidden',
                    border: '1.5px solid #2F81F7',
                    boxShadow: '0 4px 12px rgba(47, 129, 247, 0.16)',
                    flexShrink: 0,
                  }}
                >
                  <MiniHeatmapCropSvg />
                </div>
                <div>
                  <div
                    style={{
                      fontFamily: FONTS.mono,
                      fontSize: 12.5,
                      fontWeight: 600,
                      color: COLORS.cobalt,
                      marginBottom: 6,
                    }}
                  >
                    Figure 2B · 420 × 286
                  </div>
                  <div
                    style={{
                      fontSize: 18,
                      fontWeight: 600,
                      color: COLORS.inkPrimary,
                    }}
                  >
                    {mz.userPrompt}
                  </div>
                </div>
              </div>
            </div>

            {/* Structured Analysis Card */}
            <div
              style={{
                marginTop: 26,
                background: '#F8FAFC',
                border: '1px solid #E2E8F0',
                borderRadius: 20,
                padding: '28px 30px 30px 30px',
                boxShadow: '0 10px 30px rgba(15, 23, 42, 0.04)',
                opacity: clamp01(aiCardSpring),
                transform: `translateY(${(1 - aiCardSpring) * 18}px)`,
              }}
            >
              {/* Card Header */}
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  marginBottom: 22,
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 9 }}>
                  <Sparkles size={18} color={COLORS.cobalt} strokeWidth={2.2} />
                  <span style={{ fontSize: 16, fontWeight: 700, color: COLORS.inkPrimary }}>
                    {mz.analysisHeader}
                  </span>
                </div>
                <span
                  style={{
                    fontFamily: FONTS.mono,
                    fontSize: 12.5,
                    color: streamDone ? COLORS.emerald : COLORS.cobalt,
                    background: streamDone ? COLORS.emeraldSoft : COLORS.cobaltSoft,
                    padding: '3px 10px',
                    borderRadius: 9999,
                    fontWeight: 600,
                  }}
                >
                  {streamDone ? mz.statusDone : mz.statusAnalyzing}
                </span>
              </div>

              {/* 3 Ultra-Concise High-Legibility Lines */}
              <div
                style={{
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 20,
                  fontSize: locale === 'en' ? 19.5 : 21,
                  lineHeight: 1.55,
                  fontWeight: 500,
                  color: COLORS.inkPrimary,
                }}
              >
                {/* Line 1 */}
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'baseline',
                    gap: 12,
                    opacity: easeOutExpo(line1Progress),
                    transform: `translateY(${(1 - easeOutExpo(line1Progress)) * 10}px)`,
                  }}
                >
                  <span
                    style={{
                      width: 8,
                      height: 8,
                      borderRadius: 9999,
                      background: COLORS.cobalt,
                      flexShrink: 0,
                      transform: 'translateY(-3px)',
                    }}
                  />
                  <span>
                    <strong style={{ fontFamily: FONTS.mono, fontWeight: 700 }}>
                      {mz.line1Prefix}
                    </strong>
                    {mz.line1Mid}
                    <span
                      style={{
                        fontFamily: FONTS.mono,
                        fontWeight: 700,
                        color: COLORS.cobalt,
                        background: COLORS.cobaltSoft,
                        padding: '2px 8px',
                        borderRadius: 7,
                        fontVariantNumeric: 'tabular-nums',
                      }}
                    >
                      2.8×
                    </span>
                  </span>
                </div>

                {/* Line 2 */}
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'baseline',
                    gap: 12,
                    opacity: easeOutExpo(line2Progress),
                    transform: `translateY(${(1 - easeOutExpo(line2Progress)) * 10}px)`,
                  }}
                >
                  <span
                    style={{
                      width: 8,
                      height: 8,
                      borderRadius: 9999,
                      background: '#DC2626',
                      flexShrink: 0,
                      transform: 'translateY(-3px)',
                    }}
                  />
                  <span>
                    {mz.line2Text}
                    <span
                      style={{
                        fontFamily: FONTS.mono,
                        fontWeight: 700,
                        color: COLORS.danger,
                        background: COLORS.dangerSoft,
                        padding: '2px 8px',
                        borderRadius: 7,
                        fontVariantNumeric: 'tabular-nums',
                      }}
                    >
                      p &lt; 0.001 ***
                    </span>
                  </span>
                </div>

                {/* Line 3 */}
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'baseline',
                    gap: 12,
                    opacity: easeOutExpo(line3Progress),
                    transform: `translateY(${(1 - easeOutExpo(line3Progress)) * 10}px)`,
                  }}
                >
                  <span
                    style={{
                      width: 8,
                      height: 8,
                      borderRadius: 9999,
                      background: COLORS.emerald,
                      flexShrink: 0,
                      transform: 'translateY(-3px)',
                    }}
                  />
                  <span>
                    {mz.line3Prefix}
                    <strong style={{ fontFamily: FONTS.mono, fontWeight: 700 }}>NF-κB</strong>
                    {mz.line3Suffix}
                  </span>
                </div>
              </div>
            </div>
          </div>
        )}

        {/* Fixed-Coordinate Bottom Action Row (145f+ fade in, click at 183f) */}
        {frame >= 148 && (
          <div
            style={{
              position: 'absolute',
              left: WRITEBACK_BTN_X - LEFT_PANE_W,
              top: WRITEBACK_BTN_Y,
              display: 'flex',
              alignItems: 'center',
              gap: 16,
              opacity: clamp01((frame - 148) / 14),
            }}
          >
            {/* Primary Button: Write to Zotero -> Saved to Zotero */}
            <div style={{ position: 'relative' }}>
              {writebackRingOpacity > 0.01 && (
                <div
                  style={{
                    position: 'absolute',
                    inset: -2 - writebackRingT * 14,
                    borderRadius: 18,
                    border: `2.5px solid ${COLORS.emerald}`,
                    opacity: writebackRingOpacity,
                    pointerEvents: 'none',
                  }}
                />
              )}
              <div
                style={{
                  width: WRITEBACK_BTN_W,
                  height: WRITEBACK_BTN_H,
                  borderRadius: 14,
                  background: writebackClicked ? COLORS.emerald : '#E8F2FF',
                  border: `1.5px solid ${writebackClicked ? COLORS.emerald : '#B6D4FF'}`,
                  color: writebackClicked ? '#FFFFFF' : '#1677FF',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: 10,
                  fontSize: 18,
                  fontWeight: 700,
                  boxShadow: writebackClicked
                    ? '0 10px 26px rgba(22, 163, 74, 0.28)'
                    : '0 4px 14px rgba(47, 129, 247, 0.12)',
                  transform: `scale(${writebackClicked ? 1 + 0.05 * Math.sin(clamp01(writebackSpring) * Math.PI) : 1})`,
                  boxSizing: 'border-box',
                }}
              >
                {writebackClicked ? (
                  <>
                    <Check size={21} strokeWidth={2.8} />
                    <span>{mz.writebackDone}</span>
                  </>
                ) : (
                  <>
                    <BookPlus size={20} strokeWidth={2.2} />
                    <span>{mz.writebackIdle}</span>
                  </>
                )}
              </div>
            </div>

            {/* Secondary Button: Save Idea */}
            <div
              style={{
                height: WRITEBACK_BTN_H,
                padding: '0 22px',
                borderRadius: 14,
                background: '#FFFFFF',
                border: '1.5px solid #E2E8F0',
                color: COLORS.inkSecondary,
                display: 'flex',
                alignItems: 'center',
                gap: 8,
                fontSize: 17,
                fontWeight: 600,
                boxSizing: 'border-box',
              }}
            >
              <Lightbulb size={18} color="#D97706" />
              <span>{mz.saveIdeaBottom}</span>
            </div>
          </div>
        )}
      </div>

      {/* Deterministic Cursor in Exact Panel Coordinates */}
      <Cursor
        x={cursorX}
        y={cursorY}
        kind={cursorKind}
        clicking={clicking}
        clickProgress={clickProgress}
        opacity={cursorOpacity}
        scale={1.08}
      />
    </div>
  );
};

export default MacroZoteroPdf;
