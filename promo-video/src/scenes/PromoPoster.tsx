import React from 'react';
import { AbsoluteFill } from 'remotion';
import { Play } from 'lucide-react';
import { FONTS } from '../design/tokens';
import { PROMO_COPY, type Locale } from '../i18n';
import { OrionLogo } from '../components/OrionLogo';
import { Act4Closure } from './Act4Closure';

export interface PromoPosterProps {
  locale?: Locale;
}

/**
 * High-resolution 1280x720 clickable video poster for GitHub README.
 * Renders the razor-sharp Act 4 climax workbench frame (all 3 preflight checks ticked)
 * with a clean editorial bottom scrim and centered Play CTA (zero backdrop-filter artifacts).
 */
export const PromoPoster: React.FC<PromoPosterProps> = ({ locale = 'zh' }) => {
  const copy = PROMO_COPY[locale];
  const p = copy.poster;

  return (
    <AbsoluteFill
      style={{
        backgroundColor: '#0C0E12',
        overflow: 'hidden',
        fontFamily: copy.fontSans,
      }}
    >
      {/* Razor-Sharp Scaled 1920x1080 -> 1280x720 Act 4 Climax Workbench Stage */}
      <div
        style={{
          position: 'absolute',
          left: 0,
          top: 0,
          width: 1920,
          height: 1080,
          transform: 'scale(0.6666667)',
          transformOrigin: 'top left',
        }}
      >
        <Act4Closure locale={locale} frameOverride={192} disableScrim />
      </div>

      {/* Clean Subtle Top-to-Bottom Editorial Scrim (keeps UI crisp & readable!) */}
      <AbsoluteFill
        style={{
          background:
            'linear-gradient(180deg, rgba(12, 14, 18, 0.20) 0%, rgba(12, 14, 18, 0.06) 36%, rgba(12, 14, 18, 0.16) 64%, rgba(12, 14, 18, 0.82) 100%)',
        }}
      />

      {/* Top-Left Brand Chip */}
      <div
        style={{
          position: 'absolute',
          left: 34,
          top: 28,
          display: 'inline-flex',
          alignItems: 'center',
          gap: 10,
          padding: '8px 16px',
          borderRadius: 9999,
          background: 'rgba(12, 14, 18, 0.84)',
          border: '1px solid rgba(255, 255, 255, 0.18)',
          boxShadow: '0 10px 28px rgba(0, 0, 0, 0.28)',
        }}
      >
        <OrionLogo variant="inverted" size={24} />
        <span
          style={{
            fontSize: 15,
            fontWeight: 600,
            color: '#FFFFFF',
            letterSpacing: '0.01em',
          }}
        >
          {p.badge}
        </span>
      </div>

      {/* Top-Right Duration + Spec Pill */}
      <div
        style={{
          position: 'absolute',
          right: 34,
          top: 28,
          padding: '8px 14px',
          borderRadius: 9999,
          background: 'rgba(12, 14, 18, 0.84)',
          border: '1px solid rgba(255, 255, 255, 0.18)',
          color: 'rgba(255, 255, 255, 0.94)',
          fontFamily: FONTS.mono,
          fontSize: 13.5,
          fontWeight: 600,
          letterSpacing: '0.02em',
          boxShadow: '0 10px 28px rgba(0, 0, 0, 0.24)',
        }}
      >
        0:33 · 1080p60
      </div>

      {/* Centered High-Contrast Cobalt Play Button */}
      <AbsoluteFill
        style={{
          alignItems: 'center',
          justifyContent: 'center',
        }}
      >
        <div
          style={{
            position: 'relative',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
          }}
        >
          {/* Outer Luminous Halo */}
          <div
            style={{
              position: 'absolute',
              width: 142,
              height: 142,
              borderRadius: 9999,
              background: 'rgba(47, 129, 247, 0.22)',
              border: '1.5px solid rgba(47, 129, 247, 0.55)',
              boxShadow: '0 0 40px rgba(47, 129, 247, 0.35)',
            }}
          />
          {/* Core Play Circle */}
          <div
            style={{
              width: 104,
              height: 104,
              borderRadius: 9999,
              background: 'linear-gradient(135deg, #3B8DFF 0%, #1E64D8 100%)',
              border: '2.5px solid rgba(255, 255, 255, 0.94)',
              boxShadow:
                '0 18px 46px rgba(15, 23, 42, 0.45), 0 8px 24px rgba(37, 111, 229, 0.45)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
            }}
          >
            <Play
              size={44}
              color="#FFFFFF"
              fill="#FFFFFF"
              strokeWidth={1.8}
              style={{ marginLeft: 6 }}
            />
          </div>
        </div>
      </AbsoluteFill>

      {/* Bottom Headline & CTA Strip */}
      <div
        style={{
          position: 'absolute',
          left: 42,
          right: 42,
          bottom: 30,
          display: 'flex',
          alignItems: 'flex-end',
          justifyContent: 'space-between',
        }}
      >
        <div>
          <div
            style={{
              fontSize: locale === 'en' ? 35 : 39,
              fontWeight: 700,
              color: '#FFFFFF',
              letterSpacing: '-0.02em',
              lineHeight: 1.15,
              textShadow: '0 4px 20px rgba(0, 0, 0, 0.55)',
            }}
          >
            {p.headline}
          </div>
          <div
            style={{
              marginTop: 7,
              fontSize: 16.5,
              fontWeight: 500,
              color: 'rgba(255, 255, 255, 0.92)',
              letterSpacing: '0.01em',
              textShadow: '0 2px 10px rgba(0, 0, 0, 0.45)',
            }}
          >
            {p.cta}
          </div>
        </div>

        <div
          style={{
            padding: '8px 16px',
            borderRadius: 10,
            background: 'rgba(12, 14, 18, 0.72)',
            border: '1px solid rgba(255, 255, 255, 0.24)',
            color: '#FFFFFF',
            fontFamily: FONTS.mono,
            fontSize: 13.5,
            fontWeight: 600,
          }}
        >
          Windows · macOS Apple Silicon
        </div>
      </div>
    </AbsoluteFill>
  );
};

export default PromoPoster;
