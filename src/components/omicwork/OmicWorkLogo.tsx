import { useId, type SVGProps } from "react";

export interface OmicWorkLogoProps
  extends Omit<SVGProps<SVGSVGElement>, "width" | "height"> {
  /** Width and height in px (or CSS length). Defaults to 18. */
  size?: number | string;
  /** Additional Tailwind / CSS classes. */
  className?: string;
  /**
   * - "color" (default): Dual cyan-teal / indigo-violet orbital double-helix with emerald check node.
   * - "mono": Single-tone currentColor emblem with emerald accent dot.
   */
  variant?: "color" | "mono";
}

export function OmicWorkLogo({
  size = 18,
  className,
  variant = "color",
  ...rest
}: OmicWorkLogoProps) {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const cyanGradId = `ow-cyan-${uid}`;
  const indigoGradId = `ow-indigo-${uid}`;
  const isMono = variant === "mono";
  const ariaHidden = rest["aria-label"] ? undefined : true;

  const primaryStroke = isMono ? "currentColor" : `url(#${cyanGradId})`;
  const secondaryStroke = isMono ? "currentColor" : `url(#${indigoGradId})`;

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 64 64"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={className}
      aria-hidden={ariaHidden}
      {...rest}
    >
      {!isMono && (
        <defs>
          <linearGradient
            id={cyanGradId}
            x1="10"
            y1="14"
            x2="54"
            y2="50"
            gradientUnits="userSpaceOnUse"
          >
            <stop offset="0%" stopColor="#06B6D4" />
            <stop offset="100%" stopColor="#10B981" />
          </linearGradient>
          <linearGradient
            id={indigoGradId}
            x1="12"
            y1="50"
            x2="52"
            y2="14"
            gradientUnits="userSpaceOnUse"
          >
            <stop offset="0%" stopColor="#6366F1" />
            <stop offset="100%" stopColor="#8B5CF6" />
          </linearGradient>
        </defs>
      )}

      {/* Outer orbital "O" arcs */}
      <path
        d="M15.5 46.5 C8.5 38 9 23.5 18 15.5 C25 9.2 35.2 8.2 43.2 12.2"
        stroke={primaryStroke}
        strokeWidth="4.6"
        strokeLinecap="round"
      />
      <path
        d="M52.5 26.5 C54.8 35.5 51.4 45.2 44 50.6 C36.2 56.3 25.2 55.8 18.2 49.4"
        stroke={secondaryStroke}
        strokeWidth="4.6"
        strokeLinecap="round"
        opacity={isMono ? 0.8 : 1}
      />

      {/* Intertwined double-helix interior strands */}
      <path
        d="M21 21.5 C26.5 21.5 28 32 32 32 C36 32 37.5 42.5 43 42.5"
        stroke={primaryStroke}
        strokeWidth="3.8"
        strokeLinecap="round"
      />
      <path
        d="M21 42.5 C26.5 42.5 28 32 32 32 C36 32 37.5 21.5 43 21.5"
        stroke={secondaryStroke}
        strokeWidth="3.8"
        strokeLinecap="round"
        opacity={isMono ? 0.78 : 1}
      />

      {/* Base-pair connector rungs */}
      <path
        d="M23.5 26.5 H28.5"
        stroke={isMono ? "currentColor" : "#38BDF8"}
        strokeWidth="2.5"
        strokeLinecap="round"
        opacity={isMono ? 0.65 : 1}
      />
      <path
        d="M23.5 37.5 H28.5"
        stroke={isMono ? "currentColor" : "#818CF8"}
        strokeWidth="2.5"
        strokeLinecap="round"
        opacity={isMono ? 0.65 : 1}
      />
      <path
        d="M35.5 26.5 H40.5"
        stroke={isMono ? "currentColor" : "#818CF8"}
        strokeWidth="2.5"
        strokeLinecap="round"
        opacity={isMono ? 0.65 : 1}
      />
      <path
        d="M35.5 37.5 H40.5"
        stroke={isMono ? "currentColor" : "#34D399"}
        strokeWidth="2.5"
        strokeLinecap="round"
        opacity={isMono ? 0.65 : 1}
      />

      {/* Lower-left data origin node */}
      <circle cx="16.5" cy="47.5" r="4.6" fill={isMono ? "currentColor" : "#6366F1"} />
      <circle cx="16.5" cy="47.5" r="1.9" fill="#FFFFFF" />

      {/* Upper-right emerald verification node */}
      <circle cx="48" cy="17.5" r="8.8" fill="#10B981" />
      <path
        d="M44.2 17.7 L46.9 20.4 L52.2 15"
        stroke="#FFFFFF"
        strokeWidth="2.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export default OmicWorkLogo;
