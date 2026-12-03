export const VIDEO_FPS = 60;
export const VIDEO_WIDTH = 1920;
export const VIDEO_HEIGHT = 1080;
export const TOTAL_FRAMES = 1980;

export const TIMELINE = {
  act1: { start: 0, duration: 726 },
  act2: { start: 726, duration: 126 },
  act3: { start: 852, duration: 516 },
  act4: { start: 1368, duration: 444 },
  act5: { start: 1782, duration: 198 },
} as const;

export const COLORS = {
  canvasWarm: '#F2F3EC',
  canvasLight: '#F5F7FA',
  surface: '#FFFFFF',
  surfaceSubtle: '#F8FAFC',
  borderSubtle: 'rgba(15, 23, 42, 0.08)',
  borderStrong: '#D0D7E2',
  inkPrimary: '#111418',
  inkSecondary: '#5A6577',
  inkMuted: '#8A94A6',
  cobalt: '#2F81F7',
  cobaltSoft: 'rgba(47, 129, 247, 0.12)',
  cobaltBorder: 'rgba(47, 129, 247, 0.38)',
  emerald: '#16A34A',
  emeraldSoft: '#DCFCE7',
  amber: '#D97706',
  amberSoft: '#FEF3C7',
  purple: '#7C3AED',
  purpleSoft: '#F3E8FF',
  danger: '#DC2626',
  dangerSoft: '#FEE2E2',
  darkBg: '#0C0E12',
  darkSurface: '#13161C',
  zoteroYellow: '#FFD400',
  zoteroRed: '#FF6666',
  zoteroGreen: '#5FB236',
  zoteroBlue: '#2EA8E5',
  zoteroPurple: '#A28AE5',
} as const;

export const FONTS = {
  sans: '"Noto Sans SC", "Microsoft YaHei UI", "Segoe UI", system-ui, sans-serif',
  serif: '"Noto Serif SC", Georgia, "Times New Roman", serif',
  mono: '"Cascadia Mono", "Cascadia Code", Consolas, ui-monospace, monospace',
} as const;

export const SHADOWS = {
  card: '0 22px 60px rgba(15, 23, 42, 0.08), 0 4px 16px rgba(15, 23, 42, 0.04)',
  floating: '0 28px 72px rgba(15, 23, 42, 0.14), 0 8px 24px rgba(15, 23, 42, 0.06)',
  pill: '0 10px 30px rgba(15, 23, 42, 0.08), 0 2px 8px rgba(15, 23, 42, 0.04)',
} as const;
