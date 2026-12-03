import React from 'react';
import { clamp01, easeOutExpo } from '../design/motion';
import { COLORS } from '../design/tokens';

export type CursorKind = 'arrow' | 'pointer' | 'crosshair';

export interface CursorProps {
  x: number;
  y: number;
  kind?: CursorKind;
  clicking?: boolean;
  clickProgress?: number;
  opacity?: number;
  scale?: number;
}

export const Cursor: React.FC<CursorProps> = ({
  x,
  y,
  kind = 'arrow',
  clicking = false,
  clickProgress,
  opacity = 1,
  scale = 1,
}) => {
  if (opacity <= 0.001) {
    return null;
  }

  const hasProgress = typeof clickProgress === 'number';
  const progress = hasProgress ? clamp01(clickProgress) : clicking ? 0.35 : 0;

  // Tactile press compression at the onset of a click
  const pressDepth = hasProgress
    ? progress < 0.35
      ? Math.sin((progress / 0.35) * Math.PI)
      : 0
    : clicking
      ? 1
      : 0;
  const effectiveScale = scale * (1 - 0.12 * pressDepth);

  // Outward cobalt click ripple centered directly at cursor hotspot (0, 0)
  const showRipple = hasProgress ? progress > 0.01 && progress < 0.99 : clicking;
  const rippleEase = easeOutExpo(progress);
  const rippleRadius = 8 + rippleEase * 28;
  const rippleOpacity = hasProgress ? (1 - progress) * 0.65 : 0.45;

  return (
    <div
      style={{
        position: 'absolute',
        left: x,
        top: y,
        width: 0,
        height: 0,
        opacity,
        pointerEvents: 'none',
        zIndex: 999,
      }}
    >
      {showRipple && (
        <svg
          width={88}
          height={88}
          viewBox="-44 -44 88 88"
          style={{
            position: 'absolute',
            left: -44,
            top: -44,
            overflow: 'visible',
          }}
        >
          <circle
            cx={0}
            cy={0}
            r={rippleRadius}
            fill={COLORS.cobaltSoft}
            fillOpacity={rippleOpacity * 0.6}
            stroke={COLORS.cobalt}
            strokeOpacity={rippleOpacity}
            strokeWidth={2.2}
          />
        </svg>
      )}

      <div
        style={{
          position: 'absolute',
          left: 0,
          top: 0,
          transform: `scale(${effectiveScale})`,
          transformOrigin: '0 0',
          filter: 'drop-shadow(0 6px 12px rgba(15, 23, 42, 0.24))',
        }}
      >
        {kind === 'arrow' && (
          <svg
            width={40}
            height={40}
            viewBox="0 0 40 40"
            fill="none"
            style={{ transform: 'translate(-5px, -4px)', display: 'block' }}
          >
            <path
              d="M6 4.5L31.5 22.8L20.4 24.4L25.8 35.2L20.8 37.6L15.4 26.8L8.2 33.4L6 4.5Z"
              fill="#111418"
              stroke="#FFFFFF"
              strokeWidth="2.4"
              strokeLinejoin="round"
            />
          </svg>
        )}

        {kind === 'pointer' && (
          <svg
            width={42}
            height={42}
            viewBox="0 0 42 42"
            fill="none"
            style={{ transform: 'translate(-14px, -4px)', display: 'block' }}
          >
            <path
              d="M14.5 5.5C14.5 4.1 15.6 3 17 3C18.4 3 19.5 4.1 19.5 5.5V16.8C20.2 16.2 21.1 15.8 22.1 15.8C23.5 15.8 24.7 16.6 25.2 17.8C25.9 17.2 26.8 16.8 27.8 16.8C29.2 16.8 30.4 17.7 30.9 19C31.5 18.6 32.2 18.4 33 18.4C34.9 18.4 36.4 19.9 36.4 21.8V28.4C36.4 34.4 31.8 39 25.8 39H20.6C16.2 39 12.6 36.3 10.6 32.4L6.8 25.1C6.1 23.7 6.6 22 8 21.3C9.4 20.6 11.1 21.1 11.8 22.4L14.5 26.2V5.5Z"
              fill="#FFFFFF"
              stroke="#111418"
              strokeWidth="2.2"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
            <path
              d="M19.5 17V23.5M25.2 18V23.5M30.8 19.5V24"
              stroke="#111418"
              strokeWidth="1.8"
              strokeLinecap="round"
            />
          </svg>
        )}

        {kind === 'crosshair' && (
          <svg
            width={42}
            height={42}
            viewBox="0 0 42 42"
            fill="none"
            style={{ transform: 'translate(-21px, -21px)', display: 'block' }}
          >
            <path
              d="M21 4V16M21 26V38M4 21H16M26 21H38"
              stroke="#FFFFFF"
              strokeWidth="4.6"
              strokeLinecap="round"
            />
            <path
              d="M21 4V16M21 26V38M4 21H16M26 21H38"
              stroke="#111418"
              strokeWidth="2.2"
              strokeLinecap="round"
            />
            <circle
              cx="21"
              cy="21"
              r="3.2"
              fill={COLORS.cobalt}
              stroke="#FFFFFF"
              strokeWidth="1.6"
            />
          </svg>
        )}
      </div>
    </div>
  );
};

export default Cursor;
