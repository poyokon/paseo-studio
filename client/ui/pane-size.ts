import { createContext, useContext } from "react";
import { ui } from "./tokens";

const regular = {
  caption: 12,
  body: 14,
  title: 16,
  icon: 15,
  line: 22,
  captionLine: 18,
  header: ui.header,
  target: ui.target,
  pad: ui.md,
  section: ui.lg,
  gap: ui.sm,
};
const spacious = {
  caption: 14,
  body: 16,
  title: 20,
  icon: 20,
  line: 28,
  captionLine: 22,
  header: ui.header + ui.md,
  target: ui.target + ui.md,
  pad: ui.lg,
  section: ui.xl,
  gap: ui.md,
};

export function paneSize(width: number, height: number) {
  return width >= ui.roomyWidth && height >= ui.roomyHeight ? spacious : regular;
}
export const PaneSize = createContext<ReturnType<typeof paneSize>>(regular);
export function usePaneSize() {
  return useContext(PaneSize);
}
