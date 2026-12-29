// Swiping in from a screen edge opens a drawer on phones, as in Obsidian.

/** How close to an edge a swipe must start, and how far it must travel. */
const EDGE = 24;
const DISTANCE = 48;

/** Which drawer a swipe opens, or null. `scrollable`: the swipe started
 * inside something that scrolls sideways (a table, a code block). */
export function edgeSwipe(
  start: { x: number; y: number; scrollable: boolean },
  now: { x: number; y: number },
  screenWidth: number,
): "left" | "right" | null {
  if (start.scrollable) return null;
  const dx = now.x - start.x;
  const dy = now.y - start.y;
  if (Math.abs(dx) < DISTANCE || Math.abs(dx) < Math.abs(dy) * 2) return null;
  if (start.x <= EDGE && dx > 0) return "left";
  if (start.x >= screenWidth - EDGE && dx < 0) return "right";
  return null;
}

/** Whether an element (or an ancestor) scrolls sideways. */
export function inSideScroller(el: Element | null): boolean {
  for (let e = el; e && e !== document.body; e = e.parentElement) {
    if (e.scrollWidth > e.clientWidth + 1) {
      const o = getComputedStyle(e).overflowX;
      if (o === "auto" || o === "scroll") return true;
    }
  }
  return false;
}
