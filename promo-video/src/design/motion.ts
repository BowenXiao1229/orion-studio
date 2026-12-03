export const clamp01 = (v: number): number => {
  if (v <= 0) return 0;
  if (v >= 1) return 1;
  return v;
};

export const easeOutExpo = (t: number): number => {
  const x = clamp01(t);
  return x === 1 ? 1 : 1 - Math.pow(2, -10 * x);
};

export const easeInOutCubic = (t: number): number => {
  const x = clamp01(t);
  return x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2;
};

export const SPRING_SNAPPY = {
  damping: 24,
  stiffness: 260,
  mass: 0.78,
} as const;

export const SPRING_GENTLE = {
  damping: 26,
  stiffness: 130,
  mass: 1.0,
} as const;

export const SPRING_POP = {
  damping: 14,
  stiffness: 280,
  mass: 0.7,
} as const;
