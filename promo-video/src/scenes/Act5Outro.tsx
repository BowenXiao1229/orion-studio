import React from 'react';
import { AbsoluteFill, interpolate, useCurrentFrame } from 'remotion';
import { COLORS, FONTS } from '../design/tokens';
import { clamp01, easeInOutCubic, easeOutExpo } from '../design/motion';
import { OrionLogo } from '../components/OrionLogo';
import { PROMO_COPY, type Locale } from '../i18n';

export interface Act5OutroProps {
  locale?: Locale;
}

// ---------------------------------------------------------------------------
// Act5Outro (0–198f local = 29.70s–33.00s global — Calm Dark Brand Outro)
// Ultra-minimal Tavotto-style dark ending: OrionLogo + Orion Studio + Unified v1.6 Pill
// ---------------------------------------------------------------------------
export const Act5Outro: React.FC<Act5OutroProps> = ({ locale = 'zh' }) => {
  const frame = useCurrentFrame();
  const copy = PROMO_COPY[locale];

  // 0–30f (0.5s): Smooth opacity cross-dissolve over Act 4 into dark obsidian #0C0E12
  const sceneOpacity = easeInOutCubic(clamp01(frame / 30));

  // Tavotto-style converging low-saturation steel-blue radial glow orb (10f -> 95f)
  const orbConvergeT = easeOutExpo(clamp01((frame - 10) / 85));
  const orbScale = interpolate(orbConvergeT, [0, 1], [1.25, 1.0]);
  const orbRevealOpacity = easeOutExpo(clamp01((frame - 8) / 48));

  // Calm subtle 8% glow breath fade toward frame 198 (33.00s)
  const tailBreath = interpolate(frame, [95, 198], [1.0, 0.92], {
    extrapolateLeft: 'clamp',
    extrapolateRight: 'clamp',
  });

  // Centered brand lockup entrance: 24f–66f with easeOutExpo, translateY 18 -> 0
  const lockupT = easeOutExpo(clamp01((frame - 24) / 42));
  const lockupOpacity = clamp01((frame - 24) / 26);
  const lockupY = interpolate(lockupT, [0, 1], [18, 0]);

  // Subtle 8-frame gentle stagger for the single platform/edition pill
  const pillT = easeOutExpo(clamp01((frame - 32) / 40));
  const pillOpacity = clamp01((frame - 32) / 24);
  const pillY = interpolate(pillT, [0, 1], [12, 0]);

  const repoOpacity = clamp01((frame - 44) / 26) * 0.56;

  return (
    <AbsoluteFill
      style={{
        backgroundColor: COLORS.darkBg,
        opacity: sceneOpacity,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        fontFamily: copy.fontSans,
        overflow: 'hidden',
      }}
    >
      {/* Converging Low-Saturation Steel-Blue Radial Glow Orb */}
      <div
        style={{
          position: 'absolute',
          width: 980,
          height: 980,
          borderRadius: '50%',
          background:
            'radial-gradient(circle, rgba(47, 129, 247, 0.24) 0%, rgba(62, 71, 86, 0.14) 38%, rgba(38, 45, 56, 0.05) 62%, rgba(12, 14, 18, 0) 76%)',
          transform: `scale(${orbScale})`,
          opacity: orbRevealOpacity * tailBreath,
          pointerEvents: 'none',
        }}
      />

      {/* Centered Ultra-Minimal Brand Lockup */}
      <div
        style={{
          position: 'relative',
          zIndex: 2,
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          opacity: lockupOpacity,
          transform: `translateY(${lockupY}px)`,
        }}
      >
        <OrionLogo
          variant="inverted"
          size={88}
          style={{
            filter: 'drop-shadow(0 14px 36px rgba(47, 129, 247, 0.20))',
          }}
        />

        <div
          style={{
            marginTop: 28,
            fontSize: 68,
            fontWeight: 700,
            color: '#FFFFFF',
            letterSpacing: '-0.025em',
            lineHeight: 1.08,
          }}
        >
          Orion Studio
        </div>

        <div
          style={{
            marginTop: 22,
            padding: '9px 24px',
            borderRadius: 9999,
            backgroundColor: 'rgba(255, 255, 255, 0.07)',
            border: '1px solid rgba(255, 255, 255, 0.16)',
            color: 'rgba(255, 255, 255, 0.86)',
            fontSize: 18,
            fontWeight: 500,
            letterSpacing: '0.015em',
            lineHeight: 1.35,
            opacity: pillOpacity,
            transform: `translateY(${pillY}px)`,
          }}
        >
          {copy.act5.pill}
        </div>

        <div
          style={{
            marginTop: 18,
            fontFamily: FONTS.mono,
            fontSize: 15,
            fontWeight: 500,
            letterSpacing: '0.02em',
            color: '#FFFFFF',
            opacity: repoOpacity,
          }}
        >
          {copy.act5.repoUrl}
        </div>
      </div>
    </AbsoluteFill>
  );
};

export default Act5Outro;
