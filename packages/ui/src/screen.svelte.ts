// The window's size, kept current (rotation, resize), and whether the phone
// layout applies.

import { isPhone } from "./device";

export const viewport = $state({
  width: typeof window === "undefined" ? 0 : window.innerWidth,
  height: typeof window === "undefined" ? 0 : window.innerHeight,
});

if (typeof window !== "undefined") {
  window.addEventListener("resize", () => {
    viewport.width = window.innerWidth;
    viewport.height = window.innerHeight;
  });
}

/** The phone layout applies (a mobile platform on a phone-sized screen). */
export function phoneLayout(mobile: boolean): boolean {
  return isPhone({ mobile, width: viewport.width, height: viewport.height });
}
