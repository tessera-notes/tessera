// Phone or not, as Obsidian decides it: a mobile device whose screen's short
// side is under 600 CSS pixels. Tablets keep the larger mobile layout.

export function isPhone(o: { mobile: boolean; width: number; height: number }): boolean {
  return o.mobile && Math.min(o.width, o.height) < 600;
}
