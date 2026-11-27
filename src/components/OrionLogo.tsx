import type { SVGProps } from "react";

export interface OrionLogoProps
  extends Omit<SVGProps<SVGSVGElement>, "width" | "height"> {
  /** Width and height of the rendered SVG in px (or CSS length). Defaults to 28. */
  size?: number | string;
  /** Additional CSS / Tailwind classes. */
  className?: string;
  /**
   * Visual variant (strictly monochrome black & white):
   * - "tile" (default): pure-white squircle (#FFFFFF, #D4D4D4 border) with matte-black (#0A0A0A) Orion emblem (matches app icon & favicon)
   * - "mark": bare Orion emblem using `currentColor` (tightly cropped for monochrome containers)
   * - "inverted": matte-black squircle (#0A0A0A, #343434 border) with crisp white (#FFFFFF) Orion emblem
   */
  variant?: "tile" | "mark" | "inverted";
}

const SQUIRCLE_PATH =
  "M32 3C60.86 3 61 3.14 61 32C61 60.86 60.86 61 32 61C3.14 61 3 60.86 3 32C3 3.14 3.14 3 32 3Z";

const ARC_UPPER_LEFT = "M14.30 33.86A17.80 17.80 0 0 1 39.80 16.00";
const ARC_LOWER_RIGHT = "M49.70 30.14A17.80 17.80 0 0 1 24.20 48.00";
const CENTER_STAR_PATH =
  "M32.00 26.20A5.80 5.80 0 0 0 37.80 32.00A5.80 5.80 0 0 0 32.00 37.80A5.80 5.80 0 0 0 26.20 32.00A5.80 5.80 0 0 0 32.00 26.20Z";

export function OrionLogo({
  size = 28,
  className,
  variant = "tile",
  ...rest
}: OrionLogoProps) {
  const isMark = variant === "mark";
  const isInverted = variant === "inverted";
  const foreground = isMark ? "currentColor" : isInverted ? "#FFFFFF" : "#0A0A0A";
  const ariaHidden = rest["aria-label"] ? undefined : true;

  return (
    <svg
      width={size}
      height={size}
      viewBox={isMark ? "10 10 44 44" : "0 0 64 64"}
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={className}
      aria-hidden={ariaHidden}
      {...rest}
    >
      {!isMark && (
        <path
          d={SQUIRCLE_PATH}
          fill={isInverted ? "#0A0A0A" : "#FFFFFF"}
          stroke={isInverted ? "#343434" : "#D4D4D4"}
          strokeWidth="1.2"
        />
      )}
      <path
        d={ARC_UPPER_LEFT}
        stroke={foreground}
        strokeWidth="2.90"
        strokeLinecap="round"
      />
      <path
        d={ARC_LOWER_RIGHT}
        stroke={foreground}
        strokeWidth="2.90"
        strokeLinecap="round"
      />
      <path d={CENTER_STAR_PATH} fill={foreground} />
      <circle cx="23.32" cy="38.08" r="2.40" fill={foreground} />
      <circle cx="40.68" cy="25.92" r="2.40" fill={foreground} />
    </svg>
  );
}

export default OrionLogo;
