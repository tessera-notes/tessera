// Callout icons by type, following the list in Obsidian's public help
// (lucide icon names).

const GROUPS: [string, string[]][] = [
  ["pencil", ["note"]],
  ["clipboard-list", ["abstract", "summary", "tldr"]],
  ["info", ["info"]],
  ["circle-check", ["todo"]],
  ["flame", ["tip", "hint", "important"]],
  ["check", ["success", "check", "done"]],
  ["circle-help", ["question", "help", "faq"]],
  ["triangle-alert", ["warning", "caution", "attention"]],
  ["x", ["failure", "fail", "missing"]],
  ["zap", ["danger", "error"]],
  ["bug", ["bug"]],
  ["list", ["example"]],
  ["quote", ["quote", "cite"]],
];

const BY_TYPE = new Map(GROUPS.flatMap(([icon, types]) => types.map((t) => [t, icon] as const)));

/** The lucide icon for a callout type; unknown types get the note icon. */
export function calloutIcon(type: string): string {
  return BY_TYPE.get(type.toLowerCase()) ?? "pencil";
}
