// Phone or not, as Obsidian decides it: a mobile device whose screen's short
// side is under 600 CSS pixels. Tablets keep the larger mobile layout.

export function isPhone(o: { mobile: boolean; width: number; height: number }): boolean {
  return o.mobile && Math.min(o.width, o.height) < 600;
}

/** The window size as the layout sees it. Android's keyboard shrinks the
 * window's height (adjustResize), so while the width stays the same the
 * layout keeps the full height, and a big enough drop means the keyboard is
 * open. A new width (rotation) starts afresh. */
export interface ScreenState {
  width: number;
  height: number;
  fullHeight: number;
  keyboardOpen: boolean;
}

/** Less than this drop in height is a toolbar or a resize, not the keyboard. */
const KEYBOARD_MIN = 150;

export function trackScreen(prev: ScreenState | null, width: number, height: number): ScreenState {
  const fullHeight = prev && prev.width === width ? Math.max(prev.fullHeight, height) : height;
  return { width, height, fullHeight, keyboardOpen: fullHeight - height >= KEYBOARD_MIN };
}
