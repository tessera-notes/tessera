// The window's size, kept current (rotation, resize), whether the phone
// layout applies, and whether Android's keyboard is open.

import { isPhone, type ScreenState, trackScreen } from "./device";

const initial: ScreenState =
  typeof window === "undefined"
    ? { width: 0, height: 0, fullHeight: 0, keyboardOpen: false }
    : trackScreen(null, window.innerWidth, window.innerHeight);

export const viewport = $state<ScreenState>(initial);

if (typeof window !== "undefined") {
  window.addEventListener("resize", () => {
    Object.assign(viewport, trackScreen({ ...viewport }, window.innerWidth, window.innerHeight));
  });
}

/** The phone layout applies (a mobile platform on a phone-sized screen). The
 * keyboard does not count: it only shrinks the window's height. */
export function phoneLayout(mobile: boolean): boolean {
  return isPhone({ mobile, width: viewport.width, height: viewport.fullHeight });
}

/** Android's on-screen keyboard is open (the window shrank for it). */
export function keyboardOpen(mobile: boolean): boolean {
  return mobile && viewport.keyboardOpen;
}
