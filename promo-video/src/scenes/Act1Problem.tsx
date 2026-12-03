import React from 'react';
import {
  AbsoluteFill,
  interpolate,
  spring,
  useCurrentFrame,
  useVideoConfig,
} from 'remotion';
import {
  AlertTriangle,
  BellRing,
  FileSpreadsheet,
  FileText,
  GitBranch,
  Globe,
  Mail,
  MessageSquare,
  RefreshCw,
  Scissors,
  Sparkles,
  StickyNote,
  Terminal,
  WifiOff,
} from 'lucide-react';
import { COLORS, FONTS, SHADOWS, VIDEO_FPS } from '../design/tokens';
import {
  clamp01,
  easeInOutCubic,
  easeOutExpo,
  SPRING_GENTLE,
  SPRING_POP,
  SPRING_SNAPPY,
} from '../design/motion';
import { PROMO_COPY, type Locale } from '../i18n';

// Deterministic heatmap matrix (5 genes x 6 clusters) for Fig. 2b inside the Nature PDF card
const HEATMAP_GENES = ['COL2A1', 'MMP13', 'IL1B', 'PRG4', 'SOX9'] as const;
const HEATMAP_CLUSTERS = ['C1', 'C2', 'C3', 'C4', 'C5', 'C6'] as const;
const HEATMAP_VALUES: readonly (readonly number[])[] = [
  [0.92, 0.78, 0.24, 0.12, 0.35, 0.18],
  [0.14, 0.22, 0.86, 0.95, 0.62, 0.31],
  [0.09, 0.18, 0.74, 0.89, 0.48, 0.22],
  [0.84, 0.69, 0.31, 0.16, 0.28, 0.81],
  [0.76, 0.88, 0.19, 0.11, 0.44, 0.64],
];

const BAR_DATA = [
  { label: 'Ctrl', value: 0.34, err: 0.06, color: '#CBD5E1' },
  { label: 'OA-1', value: 0.72, err: 0.07, color: '#60A5FA' },
  { label: 'OA-2', value: 0.91, err: 0.05, color: COLORS.cobalt },
  { label: 'Tx', value: 0.46, err: 0.06, color: '#16A34A' },
] as const;

const heatColor = (v: number): string => {
  if (v >= 0.85) return '#1D4ED8';
  if (v >= 0.7) return '#3B82F6';
  if (v >= 0.5) return '#93C5FD';
  if (v >= 0.3) return '#DBEAFE';
  if (v >= 0.18) return '#EFF6FF';
  return '#F8FAFC';
};

const ABSTRACT_LINES_LEFT = [96, 100, 88, 94, 100, 68] as const;
const ABSTRACT_LINES_RIGHT = [100, 92, 98, 84, 95, 74] as const;
const BODY_LINES_LEFT = [94, 100, 86, 72] as const;
const BODY_LINES_RIGHT = [100, 89, 96, 62] as const;

type ChaosPropVariant =
  | 'browser'
  | 'chat'
  | 'amberWarning'
  | 'zoteroSync'
  | 'spreadsheet'
  | 'terminal'
  | 'memo'
  | 'reviewerMail'
  | 'chatLost'
  | 'docFile'
  | 'dangerBadge'
  | 'workflowPill'
  | 'conflictChip'
  | 'dangerToast';

interface ChaosPropDef {
  id: number;
  startFrame: number;
  x: number;
  y: number;
  rotate: number;
  zIndex: number;
  variant: ChaosPropVariant;
  text: string;
}

// Exact 14 chaos beat timestamps matching audio-designer's tactile pop SFX at 60fps
const CHAOS_PROPS: readonly ChaosPropDef[] = [
  {
    id: 1,
    startFrame: 162,
    x: 540,
    y: 196,
    rotate: -2.2,
    zIndex: 10,
    variant: 'browser',
    text: 'Chrome · 23 个标签页未关闭',
  },
  {
    id: 2,
    startFrame: 216,
    x: 1385,
    y: 224,
    rotate: 2.0,
    zIndex: 11,
    variant: 'chat',
    text: '复制到网页端：请总结全文…',
  },
  {
    id: 3,
    startFrame: 264,
    x: 495,
    y: 520,
    rotate: -2.8,
    zIndex: 12,
    variant: 'amberWarning',
    text: '无法直接读取 PDF 局部图表',
  },
  {
    id: 4,
    startFrame: 306,
    x: 1410,
    y: 525,
    rotate: 2.5,
    zIndex: 13,
    variant: 'zoteroSync',
    text: 'Zotero 笔记未同步 · 3 天前',
  },
  {
    id: 5,
    startFrame: 348,
    x: 545,
    y: 822,
    rotate: 2.1,
    zIndex: 14,
    variant: 'spreadsheet',
    text: '文献汇总_v14_最终版.xlsx',
  },
  {
    id: 6,
    startFrame: 384,
    x: 1365,
    y: 814,
    rotate: -2.4,
    zIndex: 15,
    variant: 'terminal',
    text: 'Context limit exceeded',
  },
  {
    id: 7,
    startFrame: 420,
    x: 960,
    y: 148,
    rotate: 1.4,
    zIndex: 16,
    variant: 'memo',
    text: '灵感备忘录（未归档 47 条）',
  },
  {
    id: 8,
    startFrame: 450,
    x: 965,
    y: 912,
    rotate: -1.6,
    zIndex: 17,
    variant: 'reviewerMail',
    text: '审稿意见 R2 · 3 天后截止',
  },
  {
    id: 9,
    startFrame: 480,
    x: 645,
    y: 362,
    rotate: 3.1,
    zIndex: 18,
    variant: 'chatLost',
    text: '重新上传 PDF，刚才的上下文丢了',
  },
  {
    id: 10,
    startFrame: 507,
    x: 1280,
    y: 372,
    rotate: -2.9,
    zIndex: 19,
    variant: 'docFile',
    text: '实验记录_2026_未命名(6).docx',
  },
  {
    id: 11,
    startFrame: 531,
    x: 665,
    y: 678,
    rotate: -3.3,
    zIndex: 20,
    variant: 'dangerBadge',
    text: 'PubMed / arXiv 漏追 12 篇',
  },
  {
    id: 12,
    startFrame: 555,
    x: 1255,
    y: 668,
    rotate: 3.2,
    zIndex: 21,
    variant: 'workflowPill',
    text: '截图 → 粘贴 → 重写 Prompt',
  },
  {
    id: 13,
    startFrame: 576,
    x: 840,
    y: 492,
    rotate: -3.5,
    zIndex: 22,
    variant: 'conflictChip',
    text: 'SOP 版本冲突 · qPCR_final2',
  },
  {
    id: 14,
    startFrame: 597,
    x: 1105,
    y: 566,
    rotate: 2.7,
    zIndex: 23,
    variant: 'dangerToast',
    text: '连接超时 · 重试 (4/5)',
  },
];

const AcademicPaperCard: React.FC = () => {
  return (
    <div
      style={{
        width: 540,
        height: 680,
        backgroundColor: COLORS.surface,
        borderRadius: 16,
        border: '1px solid rgba(15, 23, 42, 0.06)',
        boxShadow: SHADOWS.card,
        padding: '32px 34px 24px',
        boxSizing: 'border-box',
        display: 'flex',
        flexDirection: 'column',
        fontFamily: FONTS.sans,
        color: COLORS.inkPrimary,
        overflow: 'hidden',
      }}
    >
      {/* Journal Masthead */}
      <div
        style={{
          display: 'flex',
          alignItems: 'baseline',
          justifyContent: 'space-between',
          paddingBottom: 10,
          borderBottom: '1px solid rgba(15, 23, 42, 0.1)',
          marginBottom: 16,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'baseline', gap: 8 }}>
          <span
            style={{
              fontFamily: FONTS.serif,
              fontSize: 14,
              fontWeight: 700,
              letterSpacing: '0.18em',
              color: COLORS.inkPrimary,
            }}
          >
            NATURE
          </span>
          <span
            style={{
              fontSize: 10,
              fontWeight: 600,
              letterSpacing: '0.14em',
              color: COLORS.inkSecondary,
            }}
          >
            · ARTICLE
          </span>
        </div>
        <span
          style={{
            fontFamily: FONTS.mono,
            fontSize: 10.5,
            color: COLORS.inkMuted,
            fontVariantNumeric: 'tabular-nums',
          }}
        >
          Vol. 638 · 2026
        </span>
      </div>

      {/* Serif Article Title */}
      <div
        style={{
          fontFamily: FONTS.serif,
          fontSize: 20,
          fontWeight: 700,
          lineHeight: 1.28,
          letterSpacing: '-0.01em',
          color: COLORS.inkPrimary,
          marginBottom: 8,
        }}
      >
        Spatial single-cell atlas of synovial remodeling in joint inflammation
      </div>

      {/* Authors & DOI */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          marginBottom: 18,
        }}
      >
        <span style={{ fontSize: 11, color: COLORS.inkSecondary, fontWeight: 500 }}>
          L. Chen, H. Zhao, M. Lotz &amp; W. Huang
        </span>
        <span
          style={{
            fontFamily: FONTS.mono,
            fontSize: 9.5,
            color: COLORS.inkMuted,
          }}
        >
          10.1038/s41586-026-08412-9
        </span>
      </div>

      {/* 2-Column Editorial Abstract Bars */}
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: '1fr 1fr',
          gap: 18,
          marginBottom: 18,
        }}
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          <span
            style={{
              fontFamily: FONTS.serif,
              fontSize: 10,
              fontWeight: 700,
              color: '#334155',
              letterSpacing: '0.04em',
              marginBottom: 1,
            }}
          >
            Abstract
          </span>
          {ABSTRACT_LINES_LEFT.map((w, idx) => (
            <div
              key={idx}
              style={{
                width: `${w}%`,
                height: 5,
                borderRadius: 2.5,
                backgroundColor: idx === 0 ? '#CBD5E1' : '#E2E8F0',
              }}
            />
          ))}
        </div>
        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: 6,
            paddingTop: 15,
          }}
        >
          {ABSTRACT_LINES_RIGHT.map((w, idx) => (
            <div
              key={idx}
              style={{
                width: `${w}%`,
                height: 5,
                borderRadius: 2.5,
                backgroundColor: '#E2E8F0',
              }}
            />
          ))}
        </div>
      </div>

      {/* Vector Biomedical Figure Box (Fig. 2b) */}
      <div
        style={{
          backgroundColor: '#FAFBFC',
          border: '1px solid rgba(15, 23, 42, 0.06)',
          borderRadius: 10,
          padding: '14px 16px 12px',
          marginBottom: 18,
        }}
      >
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            marginBottom: 10,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
            <span
              style={{
                fontSize: 11.5,
                fontWeight: 700,
                color: COLORS.inkPrimary,
              }}
            >
              Fig. 2b
            </span>
            <span style={{ fontSize: 10.5, color: COLORS.inkSecondary }}>
              Marker Expression &amp; Enrichment
            </span>
          </div>
          <span
            style={{
              fontFamily: FONTS.mono,
              fontSize: 10,
              fontWeight: 600,
              color: COLORS.cobalt,
              backgroundColor: COLORS.cobaltSoft,
              padding: '2px 7px',
              borderRadius: 4,
            }}
          >
            p &lt; 0.001
          </span>
        </div>

        <svg
          width="438"
          height="176"
          viewBox="0 0 438 176"
          style={{ display: 'block', width: '100%', height: 'auto' }}
        >
          {/* Left Panel: Gene Expression Heatmap */}
          <text
            x="4"
            y="12"
            fontSize="9.5"
            fontWeight="700"
            fill="#334155"
            fontFamily={FONTS.sans}
          >
            a
          </text>
          {HEATMAP_GENES.map((gene, r) => (
            <g key={gene}>
              <text
                x="48"
                y={34 + r * 24}
                textAnchor="end"
                fontSize="8.5"
                fill="#475569"
                fontFamily={FONTS.mono}
              >
                {gene}
              </text>
              {HEATMAP_VALUES[r].map((val, c) => (
                <rect
                  key={`${r}-${c}`}
                  x={56 + c * 25}
                  y={20 + r * 24}
                  width={22}
                  height={20}
                  rx={3}
                  fill={heatColor(val)}
                />
              ))}
            </g>
          ))}
          {HEATMAP_CLUSTERS.map((cl, c) => (
            <text
              key={cl}
              x={67 + c * 25}
              y={154}
              textAnchor="middle"
              fontSize="8.5"
              fill="#64748B"
              fontFamily={FONTS.mono}
            >
              {cl}
            </text>
          ))}

          {/* Mini Colorbar Scale */}
          <defs>
            <linearGradient id="heatScale" x1="0" y1="0" x2="1" y2="0">
              <stop offset="0%" stopColor="#EFF6FF" />
              <stop offset="50%" stopColor="#60A5FA" />
              <stop offset="100%" stopColor="#1D4ED8" />
            </linearGradient>
          </defs>
          <rect x="56" y="164" width="76" height="5" rx="2.5" fill="url(#heatScale)" />
          <text x="138" y="169" fontSize="7.5" fill="#94A3B8" fontFamily={FONTS.mono}>
            z-score
          </text>

          {/* Subtle Panel Divider */}
          <line
            x1="224"
            y1="14"
            x2="224"
            y2="164"
            stroke="rgba(15, 23, 42, 0.08)"
            strokeWidth="1"
          />

          {/* Right Panel: Grouped Bar Plot with Error Whiskers & Significance */}
          <text
            x="238"
            y="12"
            fontSize="9.5"
            fontWeight="700"
            fill="#334155"
            fontFamily={FONTS.sans}
          >
            b
          </text>

          {/* Horizontal Gridlines */}
          {[0, 0.25, 0.5, 0.75, 1.0].map((tick, idx) => {
            const y = 140 - tick * 108;
            return (
              <g key={idx}>
                <line
                  x1="264"
                  y1={y}
                  x2="424"
                  y2={y}
                  stroke={idx === 0 ? '#94A3B8' : 'rgba(15, 23, 42, 0.06)'}
                  strokeWidth={idx === 0 ? 1 : 0.75}
                />
                {idx % 2 === 0 && (
                  <text
                    x="258"
                    y={y + 3}
                    textAnchor="end"
                    fontSize="8"
                    fill="#94A3B8"
                    fontFamily={FONTS.mono}
                  >
                    {tick.toFixed(1)}
                  </text>
                )}
              </g>
            );
          })}

          {/* Y Axis */}
          <line x1="264" y1="30" x2="264" y2="140" stroke="#94A3B8" strokeWidth="1" />

          {/* Bars + Whiskers */}
          {BAR_DATA.map((d, i) => {
            const bx = 278 + i * 36;
            const barH = d.value * 108;
            const by = 140 - barH;
            const errH = d.err * 108;
            return (
              <g key={d.label}>
                <rect x={bx} y={by} width={22} height={barH} rx={3} fill={d.color} />
                <line
                  x1={bx + 11}
                  y1={by - errH}
                  x2={bx + 11}
                  y2={by + errH}
                  stroke="#334155"
                  strokeWidth="1.2"
                />
                <line
                  x1={bx + 6}
                  y1={by - errH}
                  x2={bx + 16}
                  y2={by - errH}
                  stroke="#334155"
                  strokeWidth="1.2"
                />
                <text
                  x={bx + 11}
                  y={154}
                  textAnchor="middle"
                  fontSize="8.5"
                  fill="#475569"
                  fontFamily={FONTS.mono}
                >
                  {d.label}
                </text>
              </g>
            );
          })}

          {/* Significance Bracket between Ctrl and OA-2 */}
          <path
            d="M 289 34 L 289 24 L 361 24 L 361 34"
            fill="none"
            stroke="#334155"
            strokeWidth="1"
          />
          <text
            x="325"
            y="21"
            textAnchor="middle"
            fontSize="10"
            fontWeight="700"
            fill="#111418"
            fontFamily={FONTS.mono}
          >
            ***
          </text>
        </svg>

        {/* Figure Caption Mini Bars */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 4, marginTop: 8 }}>
          <div style={{ width: '92%', height: 4, borderRadius: 2, backgroundColor: '#E2E8F0' }} />
          <div style={{ width: '64%', height: 4, borderRadius: 2, backgroundColor: '#EDF2F7' }} />
        </div>
      </div>

      {/* Bottom 2-Column Body Text Bars */}
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: '1fr 1fr',
          gap: 18,
          flex: 1,
        }}
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          {BODY_LINES_LEFT.map((w, idx) => (
            <div
              key={idx}
              style={{
                width: `${w}%`,
                height: 5,
                borderRadius: 2.5,
                backgroundColor: '#E2E8F0',
              }}
            />
          ))}
        </div>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          {BODY_LINES_RIGHT.map((w, idx) => (
            <div
              key={idx}
              style={{
                width: `${w}%`,
                height: 5,
                borderRadius: 2.5,
                backgroundColor: '#E2E8F0',
              }}
            />
          ))}
        </div>
      </div>

      {/* Subtle Editorial Footer */}
      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          paddingTop: 10,
          borderTop: '1px solid rgba(15, 23, 42, 0.06)',
          fontFamily: FONTS.mono,
          fontSize: 9.5,
          color: COLORS.inkMuted,
        }}
      >
        <span>Nature | Vol 638 | 412</span>
        <span>PDF · 14 pages</span>
      </div>
    </div>
  );
};

const ChaosPropContent: React.FC<{ item: ChaosPropDef; text: string; fontSans: string }> = ({
  item,
  text,
  fontSans,
}) => {
  const baseText: React.CSSProperties = {
    fontFamily: fontSans,
    fontSize: 20,
    fontWeight: 600,
    lineHeight: 1.2,
    whiteSpace: 'nowrap',
    letterSpacing: '-0.01em',
  };

  switch (item.variant) {
    case 'browser':
      return (
        <div
          style={{
            backgroundColor: COLORS.surface,
            borderRadius: 14,
            border: '1px solid rgba(15, 23, 42, 0.08)',
            boxShadow: SHADOWS.floating,
            overflow: 'hidden',
          }}
        >
          {/* Mini Browser Tab Chrome */}
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 6,
              padding: '8px 14px 6px',
              backgroundColor: '#F1F5F9',
              borderBottom: '1px solid rgba(15, 23, 42, 0.06)',
            }}
          >
            <span style={{ width: 8, height: 8, borderRadius: 99, backgroundColor: '#FF5F56' }} />
            <span style={{ width: 8, height: 8, borderRadius: 99, backgroundColor: '#FFBD2E' }} />
            <span style={{ width: 8, height: 8, borderRadius: 99, backgroundColor: '#27C93F' }} />
            <div style={{ display: 'flex', gap: 4, marginLeft: 8 }}>
              {[0, 1, 2, 3].map((t) => (
                <span
                  key={t}
                  style={{
                    width: 30,
                    height: 10,
                    borderRadius: 4,
                    backgroundColor: t === 0 ? '#FFFFFF' : 'rgba(15, 23, 42, 0.08)',
                  }}
                />
              ))}
              <span
                style={{
                  fontFamily: FONTS.mono,
                  fontSize: 10,
                  color: COLORS.inkMuted,
                  marginLeft: 2,
                }}
              >
                +19
              </span>
            </div>
          </div>
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 11,
              padding: '13px 20px',
            }}
          >
            <div
              style={{
                width: 30,
                height: 30,
                borderRadius: 8,
                backgroundColor: COLORS.cobaltSoft,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                flexShrink: 0,
              }}
            >
              <Globe size={17} color={COLORS.cobalt} strokeWidth={2.2} />
            </div>
            <span style={{ ...baseText, color: COLORS.inkPrimary }}>{text}</span>
          </div>
        </div>
      );

    case 'chat':
      return (
        <div
          style={{
            backgroundColor: COLORS.surface,
            borderRadius: '18px 18px 4px 18px',
            border: '1px solid rgba(15, 23, 42, 0.08)',
            boxShadow: SHADOWS.floating,
            padding: '14px 20px',
            display: 'flex',
            alignItems: 'center',
            gap: 12,
          }}
        >
          <div
            style={{
              width: 30,
              height: 30,
              borderRadius: 99,
              backgroundColor: '#F1F5F9',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              flexShrink: 0,
            }}
          >
            <MessageSquare size={16} color={COLORS.inkPrimary} strokeWidth={2.2} />
          </div>
          <span style={{ ...baseText, color: COLORS.inkPrimary }}>{text}</span>
          <span
            style={{
              fontFamily: FONTS.mono,
              fontSize: 12,
              color: COLORS.inkMuted,
              marginLeft: 4,
            }}
          >
            14:02
          </span>
        </div>
      );

    case 'amberWarning':
      return (
        <div
          style={{
            backgroundColor: '#FFFBEB',
            borderRadius: 999,
            border: '1px solid rgba(217, 119, 6, 0.34)',
            boxShadow: SHADOWS.pill,
            padding: '13px 22px',
            display: 'flex',
            alignItems: 'center',
            gap: 11,
          }}
        >
          <AlertTriangle size={20} color={COLORS.amber} strokeWidth={2.3} />
          <span style={{ ...baseText, color: '#92400E' }}>{text}</span>
        </div>
      );

    case 'zoteroSync':
      return (
        <div
          style={{
            backgroundColor: COLORS.surface,
            borderRadius: 14,
            border: '1px solid rgba(15, 23, 42, 0.08)',
            boxShadow: SHADOWS.floating,
            padding: '14px 20px',
            display: 'flex',
            alignItems: 'center',
            gap: 12,
          }}
        >
          <div
            style={{
              width: 30,
              height: 30,
              borderRadius: 8,
              backgroundColor: COLORS.dangerSoft,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              flexShrink: 0,
            }}
          >
            <RefreshCw size={16} color={COLORS.danger} strokeWidth={2.3} />
          </div>
          <span style={{ ...baseText, color: COLORS.inkPrimary }}>{text}</span>
          <span
            style={{
              width: 8,
              height: 8,
              borderRadius: 99,
              backgroundColor: COLORS.amber,
              flexShrink: 0,
            }}
          />
        </div>
      );

    case 'spreadsheet':
      return (
        <div
          style={{
            backgroundColor: COLORS.surface,
            borderRadius: 12,
            border: '1px solid rgba(22, 163, 74, 0.22)',
            boxShadow: SHADOWS.pill,
            padding: '12px 18px',
            display: 'flex',
            alignItems: 'center',
            gap: 11,
          }}
        >
          <div
            style={{
              width: 30,
              height: 30,
              borderRadius: 8,
              backgroundColor: COLORS.emeraldSoft,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              flexShrink: 0,
            }}
          >
            <FileSpreadsheet size={17} color={COLORS.emerald} strokeWidth={2.2} />
          </div>
          <span
            style={{
              ...baseText,
              fontFamily: FONTS.mono,
              fontSize: 18.5,
              color: COLORS.inkPrimary,
            }}
          >
            {text}
          </span>
        </div>
      );

    case 'terminal':
      return (
        <div
          style={{
            backgroundColor: COLORS.darkSurface,
            borderRadius: 12,
            border: '1px solid rgba(248, 81, 73, 0.34)',
            boxShadow: SHADOWS.floating,
            padding: '14px 20px',
            display: 'flex',
            alignItems: 'center',
            gap: 11,
          }}
        >
          <Terminal size={18} color="#F87171" strokeWidth={2.3} />
          <span
            style={{
              fontFamily: FONTS.mono,
              fontSize: 11,
              fontWeight: 700,
              color: '#FCA5A5',
              backgroundColor: 'rgba(220, 38, 38, 0.25)',
              padding: '3px 7px',
              borderRadius: 5,
            }}
          >
            ERR
          </span>
          <span
            style={{
              ...baseText,
              fontFamily: FONTS.mono,
              fontSize: 19,
              color: '#F8FAFC',
            }}
          >
            {text}
          </span>
        </div>
      );

    case 'memo':
      return (
        <div
          style={{
            backgroundColor: '#FFFDF5',
            borderRadius: 14,
            border: '1px solid rgba(217, 119, 6, 0.22)',
            borderTop: '4px solid #F59E0B',
            boxShadow: SHADOWS.floating,
            padding: '12px 20px 14px',
            display: 'flex',
            alignItems: 'center',
            gap: 11,
          }}
        >
          <StickyNote size={19} color="#B45309" strokeWidth={2.2} />
          <span style={{ ...baseText, color: COLORS.inkPrimary }}>{text}</span>
        </div>
      );

    case 'reviewerMail':
      return (
        <div
          style={{
            backgroundColor: COLORS.surface,
            borderRadius: 999,
            border: '1px solid rgba(15, 23, 42, 0.09)',
            boxShadow: SHADOWS.floating,
            padding: '13px 22px',
            display: 'flex',
            alignItems: 'center',
            gap: 11,
          }}
        >
          <span
            style={{
              width: 9,
              height: 9,
              borderRadius: 99,
              backgroundColor: COLORS.danger,
              flexShrink: 0,
            }}
          />
          <Mail size={18} color={COLORS.inkSecondary} strokeWidth={2.2} />
          <span style={{ ...baseText, color: COLORS.inkPrimary }}>{text}</span>
        </div>
      );

    case 'chatLost':
      return (
        <div
          style={{
            backgroundColor: COLORS.surface,
            borderRadius: '18px 18px 18px 4px',
            border: '1px solid rgba(47, 129, 247, 0.24)',
            boxShadow: SHADOWS.floating,
            padding: '14px 20px',
            display: 'flex',
            alignItems: 'center',
            gap: 11,
          }}
        >
          <div
            style={{
              width: 30,
              height: 30,
              borderRadius: 99,
              backgroundColor: COLORS.cobaltSoft,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              flexShrink: 0,
            }}
          >
            <MessageSquare size={16} color={COLORS.cobalt} strokeWidth={2.2} />
          </div>
          <span style={{ ...baseText, color: COLORS.inkPrimary }}>{text}</span>
        </div>
      );

    case 'docFile':
      return (
        <div
          style={{
            backgroundColor: COLORS.surface,
            borderRadius: 12,
            border: '1px solid rgba(47, 129, 247, 0.22)',
            boxShadow: SHADOWS.floating,
            padding: '12px 18px',
            display: 'flex',
            alignItems: 'center',
            gap: 11,
          }}
        >
          <div
            style={{
              width: 30,
              height: 30,
              borderRadius: 8,
              backgroundColor: COLORS.cobaltSoft,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              flexShrink: 0,
            }}
          >
            <FileText size={17} color={COLORS.cobalt} strokeWidth={2.2} />
          </div>
          <span
            style={{
              ...baseText,
              fontFamily: FONTS.mono,
              fontSize: 18.5,
              color: COLORS.inkPrimary,
            }}
          >
            {text}
          </span>
        </div>
      );

    case 'dangerBadge':
      return (
        <div
          style={{
            backgroundColor: '#FEF2F2',
            borderRadius: 999,
            border: '1px solid rgba(220, 38, 38, 0.3)',
            boxShadow: SHADOWS.floating,
            padding: '13px 22px',
            display: 'flex',
            alignItems: 'center',
            gap: 10,
          }}
        >
          <BellRing size={19} color={COLORS.danger} strokeWidth={2.3} />
          <span style={{ ...baseText, color: '#991B1B' }}>{text}</span>
        </div>
      );

    case 'workflowPill':
      return (
        <div
          style={{
            backgroundColor: COLORS.surface,
            borderRadius: 999,
            border: '1px solid rgba(15, 23, 42, 0.1)',
            boxShadow: SHADOWS.floating,
            padding: '13px 22px',
            display: 'flex',
            alignItems: 'center',
            gap: 11,
          }}
        >
          <Scissors size={18} color={COLORS.inkSecondary} strokeWidth={2.2} />
          <span style={{ ...baseText, color: COLORS.inkPrimary }}>{text}</span>
        </div>
      );

    case 'conflictChip':
      return (
        <div
          style={{
            backgroundColor: COLORS.surface,
            borderRadius: 12,
            border: '1px solid rgba(124, 58, 237, 0.28)',
            boxShadow: SHADOWS.floating,
            padding: '13px 19px',
            display: 'flex',
            alignItems: 'center',
            gap: 11,
          }}
        >
          <div
            style={{
              width: 28,
              height: 28,
              borderRadius: 7,
              backgroundColor: COLORS.purpleSoft,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              flexShrink: 0,
            }}
          >
            <GitBranch size={16} color={COLORS.purple} strokeWidth={2.3} />
          </div>
          <span style={{ ...baseText, color: COLORS.inkPrimary }}>{text}</span>
        </div>
      );

    case 'dangerToast':
      return (
        <div
          style={{
            backgroundColor: COLORS.danger,
            borderRadius: 14,
            border: '1px solid rgba(255, 255, 255, 0.2)',
            boxShadow: '0 22px 54px rgba(220, 38, 38, 0.34), 0 6px 18px rgba(15, 23, 42, 0.14)',
            padding: '14px 22px',
            display: 'flex',
            alignItems: 'center',
            gap: 11,
          }}
        >
          <WifiOff size={19} color="#FFFFFF" strokeWidth={2.3} />
          <span style={{ ...baseText, color: '#FFFFFF' }}>{text}</span>
        </div>
      );
  }
};

export interface Act1ProblemProps {
  locale?: Locale;
}

export const Act1Problem: React.FC<Act1ProblemProps> = ({ locale = 'zh' }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const activeFps = fps || VIDEO_FPS;
  const copy = PROMO_COPY[locale];

  // --- Continuous Single-Shot Camera Scale (1.0 -> 1.04 -> 0.96 -> 0.945) ---
  let cameraScale = 1.0;
  if (frame >= 150 && frame < 390) {
    const t = easeInOutCubic((frame - 150) / 240);
    cameraScale = 1.0 + 0.04 * t;
  } else if (frame >= 390 && frame < 636) {
    const t = easeInOutCubic((frame - 390) / 246);
    cameraScale = 1.04 - 0.08 * t;
  } else if (frame >= 636) {
    const t = easeOutExpo((frame - 636) / 90);
    cameraScale = 0.96 - 0.015 * t;
  }

  // --- Beat S1: Academic Paper PDF Card ---
  const paperEnter = spring({
    frame: Math.max(0, frame - 4),
    fps: activeFps,
    config: SPRING_GENTLE,
  });
  const paperOpacity = clamp01(frame / 14);
  const paperEnterY = interpolate(paperEnter, [0, 1], [40, 0]);
  const paperEnterScale = interpolate(paperEnter, [0, 1], [0.95, 1.0]);

  // Smoothly center paper from right-center (1120, 540) to stage center (960, 540) as chaos begins
  const centerProgress = easeInOutCubic((frame - 150) / 86);
  const paperCenterX = 1120 - 160 * centerProgress;
  const paperRotate = -1.4 + 0.6 * centerProgress;

  // --- Beat S1: Top-Left Headline ("AI 时代做科研。") ---
  const headlineEnter = spring({
    frame: Math.max(0, frame - 6),
    fps: activeFps,
    config: SPRING_GENTLE,
  });
  const headlineFadeIn = clamp01((frame - 4) / 14);
  const headlineFadeOut = 1 - easeInOutCubic((frame - 148) / 37); // Gone by frame 185
  const headlineOpacity = headlineFadeIn * headlineFadeOut;
  const headlineY =
    interpolate(headlineEnter, [0, 1], [22, 0]) -
    14 * easeInOutCubic((frame - 148) / 37);

  // --- Beat S1: Prompt Pill ("“帮我精读这篇 Nature”", pops in at frame 28–50) ---
  const pillEnter = spring({
    frame: Math.max(0, frame - 28),
    fps: activeFps,
    config: SPRING_POP,
  });
  const pillFadeIn = clamp01((frame - 28) / 8);
  const pillFadeOut = 1 - easeInOutCubic((frame - 154) / 31); // Gone by frame 185
  const pillOpacity = frame < 28 ? 0 : pillFadeIn * pillFadeOut;
  const pillScale = interpolate(pillEnter, [0, 1], [0.88, 1.0]);
  const pillY =
    interpolate(pillEnter, [0, 1], [16, 0]) -
    10 * easeInOutCubic((frame - 154) / 31);

  // --- Beat S3: Frosted Freeze (636–726f) ---
  const freezeProgress = easeOutExpo((frame - 636) / 20); // 636–656f
  const blurPx = 12 * freezeProgress;
  const veilOpacity = 0.56 * freezeProgress;
  const floatDamping = 1 - clamp01((frame - 632) / 18);

  const s3Spring = spring({
    frame: Math.max(0, frame - 640),
    fps: activeFps,
    config: SPRING_SNAPPY,
  });
  const s3Opacity = frame < 640 ? 0 : clamp01((frame - 640) / 12);
  const s3Scale = interpolate(s3Spring, [0, 1], [0.94, 1.0]);
  const s3Y = interpolate(s3Spring, [0, 1], [16, 0]);

  return (
    <AbsoluteFill
      style={{
        backgroundColor: COLORS.canvasWarm,
        overflow: 'hidden',
        fontFamily: copy.fontSans,
      }}
    >
      {/* Continuous Single-Shot Stage Layer (blurs smoothly on S3 freeze) */}
      <AbsoluteFill
        style={{
          transform: `scale(${cameraScale})`,
          transformOrigin: '960px 540px',
          filter: blurPx > 0.05 ? `blur(${blurPx.toFixed(2)}px)` : 'none',
          willChange: 'transform, filter',
        }}
      >
        {/* S1 Opening Headline (Top-Left, fades out cleanly by frame 185) */}
        {headlineOpacity > 0.005 && (
          <div
            style={{
              position: 'absolute',
              left: 160,
              top: 230,
              opacity: headlineOpacity,
              transform: `translateY(${headlineY.toFixed(2)}px)`,
              fontSize: copy.act1.headlineFontSize,
              fontWeight: 700,
              color: COLORS.inkPrimary,
              letterSpacing: '-0.02em',
              lineHeight: 1.12,
              whiteSpace: 'nowrap',
            }}
          >
            {copy.act1.headlineLines.map((line) => (
              <div key={line}>{line}</div>
            ))}
          </div>
        )}

        {/* S1 User Prompt Pill (pops in at frame 28–50, fades out by frame 185) */}
        {pillOpacity > 0.005 && (
          <div
            style={{
              position: 'absolute',
              left: 160,
              top: copy.act1.promptTop,
              opacity: pillOpacity,
              transform: `translateY(${pillY.toFixed(2)}px) scale(${pillScale.toFixed(4)})`,
              transformOrigin: 'left center',
              backgroundColor: COLORS.surface,
              borderRadius: 999,
              border: '1px solid rgba(15, 23, 42, 0.07)',
              boxShadow: SHADOWS.pill,
              padding: '14px 26px 14px 18px',
              display: 'inline-flex',
              alignItems: 'center',
              gap: 12,
            }}
          >
            <div
              style={{
                width: 30,
                height: 30,
                borderRadius: 99,
                backgroundColor: COLORS.cobaltSoft,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
              }}
            >
              <Sparkles size={16} color={COLORS.cobalt} strokeWidth={2.4} />
            </div>
            <span
              style={{
                fontSize: 22,
                fontWeight: 500,
                color: COLORS.inkPrimary,
                letterSpacing: '-0.01em',
                whiteSpace: 'nowrap',
              }}
            >
              {copy.act1.promptText}
            </span>
          </div>
        )}

        {/* Center Academic Paper PDF Card */}
        <div
          style={{
            position: 'absolute',
            left: paperCenterX,
            top: 540,
            opacity: paperOpacity,
            transform: `translate(-50%, -50%) translateY(${paperEnterY.toFixed(2)}px) scale(${paperEnterScale.toFixed(4)}) rotate(${paperRotate.toFixed(2)}deg)`,
            zIndex: 5,
          }}
        >
          <AcademicPaperCard />
        </div>

        {/* S2: 14 Exact Beat-Synced Fragmented Tool Chaos Props */}
        {CHAOS_PROPS.map((item, idx) => {
          if (frame < item.startFrame) {
            return null;
          }
          const localFrame = frame - item.startFrame;
          const pop = spring({
            frame: localFrame,
            fps: activeFps,
            config: SPRING_POP,
          });
          const itemOpacity = clamp01(localFrame / 5);
          const itemScale = interpolate(pop, [0, 1], [0.78, 1.0]);
          const enterY = interpolate(pop, [0, 1], [24, 0]);
          const idleDriftY =
            Math.sin(localFrame * 0.045 + idx * 1.37) * 2.2 * floatDamping;

          return (
            <div
              key={item.id}
              style={{
                position: 'absolute',
                left: item.x,
                top: item.y,
                zIndex: item.zIndex,
                opacity: itemOpacity,
                transform: `translate(-50%, -50%) translateY(${(enterY + idleDriftY).toFixed(2)}px) scale(${itemScale.toFixed(4)}) rotate(${item.rotate}deg)`,
                willChange: 'transform, opacity',
              }}
            >
              <ChaosPropContent
                item={item}
                text={copy.act1.chaosProps[idx] ?? item.text}
                fontSans={copy.fontSans}
              />
            </div>
          );
        })}
      </AbsoluteFill>

      {/* S3: Sleek Frosted Smoky Veil (636–726f) */}
      {veilOpacity > 0.002 && (
        <AbsoluteFill
          style={{
            backgroundColor: `rgba(15, 20, 30, ${veilOpacity.toFixed(4)})`,
            zIndex: 40,
          }}
        />
      )}

      {/* S3: Dead-Center Punchy Single-Line Headline (ZERO subtitle, ZERO badges) */}
      {s3Opacity > 0.002 && (
        <AbsoluteFill
          style={{
            justifyContent: 'center',
            alignItems: 'center',
            zIndex: 50,
          }}
        >
          <div
            style={{
              opacity: s3Opacity,
              transform: `translateY(${s3Y.toFixed(2)}px) scale(${s3Scale.toFixed(4)})`,
              fontFamily: copy.fontSans,
              fontSize: copy.act1.freezeFontSize,
              fontWeight: 700,
              color: '#FFFFFF',
              letterSpacing: '-0.02em',
              lineHeight: 1.12,
              textAlign: 'center',
              whiteSpace: 'nowrap',
              textShadow: '0 10px 36px rgba(0, 0, 0, 0.35)',
            }}
          >
            {copy.act1.freezeHeadline}
          </div>
        </AbsoluteFill>
      )}
    </AbsoluteFill>
  );
};
