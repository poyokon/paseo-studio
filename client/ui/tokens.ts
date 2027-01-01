export const ui = {
  xs: 4,
  sm: 8,
  md: 12,
  lg: 16,
  xl: 24,
  small: 6,
  medium: 8,
  large: 12,
  stroke: 1,
  target: 44,
  header: 54,
  rail: 276,
  split: 740,
  threePanes: 944,
  chatRail: 228,
  inspector: 280,
  reading: 760,
  railMax: 380,
  inspectorMax: 488,
  railFraction: 0.17,
  inspectorFraction: 0.22,
  minChatHeight: 440,
  roomyWidth: 1480,
  roomyHeight: 850,
  compactTranscript: 300,
  embeddedTranscript: 464,
} as const;

export type Palette = Record<
  | "surface0"
  | "surface1"
  | "surface2"
  | "foreground"
  | "foregroundMuted"
  | "accent"
  | "accentForeground"
  | "border",
  string
>;
