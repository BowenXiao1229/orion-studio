import React from 'react';
import { AbsoluteFill, useCurrentFrame } from 'remotion';
import { clamp01, easeInOutCubic, easeOutExpo } from '../design/motion';
import type { Locale } from '../i18n';
import { MacroZoteroPdf } from './macro/MacroZoteroPdf';
import { MacroScholarRadar } from './macro/MacroScholarRadar';
import { MacroLabSop } from './macro/MacroLabSop';

export interface Act3MacroCanvasProps {
  locale?: Locale;
}

/**
 * Act 3 — Continuous Horizontal Macro Stage (516 frames @ 60fps = 14.20s–22.80s)
 * Three zoomed Light-Theme Orion Studio macro modules placed side-by-side on a
 * seamless 5760px horizontal strip, navigated by a smooth virtual camera dolly.
 */
export const Act3MacroCanvas: React.FC<Act3MacroCanvasProps> = ({ locale = 'zh' }) => {
  const frame = useCurrentFrame();

  // Pan 1: 228f -> 262f (18.00s -> 18.57s), x: 0 -> -1920
  const pan1 = easeInOutCubic(clamp01((frame - 228) / (262 - 228)));

  // Pan 2: 408f -> 436f (21.00s -> 21.47s), x: -1920 -> -3840
  const pan2 = easeInOutCubic(clamp01((frame - 408) / (436 - 408)));

  const cameraX = -(pan1 * 1920 + pan2 * 1920);

  // Crisp entrance settle (1.028 -> 1.006) + subtle physical dolly pullback during pans
  // Scale stays >= 1.000 at all frames so edges never expose blank margins.
  const entrySettle = 1 - easeOutExpo(clamp01(frame / 18));
  const panBreath =
    Math.sin(Math.PI * pan1) * 0.008 + Math.sin(Math.PI * pan2) * 0.008;
  const cameraScale = 1.008 + entrySettle * 0.022 - panBreath;

  return (
    <AbsoluteFill
      style={{
        backgroundColor: '#F7F9FC',
        overflow: 'hidden',
      }}
    >
      <div
        style={{
          width: 1920,
          height: 1080,
          transform: `scale(${cameraScale})`,
          transformOrigin: '50% 50%',
          willChange: 'transform',
        }}
      >
        <div
          style={{
            width: 5760,
            height: 1080,
            display: 'flex',
            flexDirection: 'row',
            transform: `translate3d(${cameraX}px, 0, 0)`,
            willChange: 'transform',
          }}
        >
          <MacroZoteroPdf frame={frame} locale={locale} />
          <MacroScholarRadar frame={frame} locale={locale} />
          <MacroLabSop frame={frame} locale={locale} />
        </div>
      </div>
    </AbsoluteFill>
  );
};

export default Act3MacroCanvas;
