// Swiping sideways on the note opens a drawer on phones, as in Obsidian: from
// anywhere, not only the screen edge (Android's back gesture owns the edges).

/** How far a swipe must travel sideways. */
const DISTANCE = 48;

/** Which drawer a swipe opens, or null. `scrollable`: the swipe started
 * inside something that scrolls sideways (a table, a code block). */
export function drawerSwipe(
  start: { x: number; y: number; scrollable: boolean },
  now: { x: number; y: number },
): "left" | "right" | null {
  if (start.scrollable) return null;
  const dx = now.x - start.x;
  const dy = now.y - start.y;
  if (Math.abs(dx) < DISTANCE || Math.abs(dx) < Math.abs(dy) * 2) return null;
  return dx > 0 ? "left" : "right";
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
