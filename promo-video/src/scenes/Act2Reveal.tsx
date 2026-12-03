import React from 'react';
import {
  AbsoluteFill,
  interpolate,
  spring,
  useCurrentFrame,
  useVideoConfig,
} from 'remotion';
import { COLORS, VIDEO_FPS } from '../design/tokens';
import { clamp01, easeInOutCubic, SPRING_SNAPPY } from '../design/motion';
import { PROMO_COPY, type Locale } from '../i18n';

export interface Act2RevealProps {
  locale?: Locale;
}

export const Act2Reveal: React.FC<Act2RevealProps> = ({ locale = 'zh' }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const activeFps = fps || VIDEO_FPS;
  const copy = PROMO_COPY[locale];

  // Crisp 0–18f spring entrance (translateY 24 -> 0, scale 0.94 -> 1.0)
  const enter = spring({
    frame,
    fps: activeFps,
    config: SPRING_SNAPPY,
  });

  const opacity = clamp01(frame / 7);
  const translateY = interpolate(enter, [0, 1], [24, 0]);
  const enterScale = interpolate(enter, [0, 1], [0.94, 1.0]);

  // Whisper-subtle 1.0 -> 1.015 drift holding rock-steady through the silent breath until frame 126
  const driftProgress = easeInOutCubic((frame - 18) / (126 - 18));
  const driftScale = 1.0 + 0.015 * driftProgress;
  const scale = enterScale * driftScale;

  return (
    <AbsoluteFill
      style={{
        backgroundColor: COLORS.cobalt,
        backgroundImage:
          'radial-gradient(ellipse 68% 68% at 50% 50%, #3589FF 0%, #2F81F7 54%, #256FE5 100%)',
        justifyContent: 'center',
        alignItems: 'center',
        overflow: 'hidden',
      }}
    >
      <div
        style={{
          opacity,
          transform: `translateY(${translateY.toFixed(2)}px) scale(${scale.toFixed(5)})`,
          fontFamily: copy.fontSans,
          fontSize: copy.act2.revealFontSize,
          fontWeight: 700,
          color: '#FFFFFF',
          letterSpacing: '-0.02em',
          lineHeight: 1.12,
          textAlign: 'center',
          whiteSpace: 'nowrap',
          textShadow: '0 8px 28px rgba(13, 46, 112, 0.18)',
        }}
      >
        {copy.act2.revealText}
      </div>
    </AbsoluteFill>
  );
};
