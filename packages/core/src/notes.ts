// Templates, daily notes and unique notes, following Obsidian's core plugins and their settings files.

import { formatDate, parseDate } from "./dates";
import { joinPath, normalizePath } from "./path";
import { TFile, type Vault } from "./vault";

export interface TemplateSettings {
  folder: string;
  dateFormat: string;
  timeFormat: string;
}

export interface DailyNoteSettings {
  format: string;
  folder: string;
  template: string;
}

export interface UniqueNoteSettings {
  format: string;
  folder: string;
  template: string;
}

export const TEMPLATE_DEFAULTS: TemplateSettings = {
  folder: "",
  dateFormat: "YYYY-MM-DD",
  timeFormat: "HH:mm",
};
export const DAILY_DEFAULTS: DailyNoteSettings = { format: "YYYY-MM-DD", folder: "", template: "" };
export const UNIQUE_DEFAULTS: UniqueNoteSettings = {
  format: "YYYYMMDDHHmm",
  folder: "",
  template: "",
};

/**
 * Fill in {{title}}, {{date}}, {{time}}, {{date:FORMAT}} and {{time:FORMAT}}, as Obsidian's
 * Templates plugin does.
 */
export function applyTemplate(
  text: string,
  vars: { title: string; date: Date },
  settings: Pick<TemplateSettings, "dateFormat" | "timeFormat"> = TEMPLATE_DEFAULTS,
): string {
  return text.replace(
    /\{\{\s*(title|date|time)\s*(?::([^}]*))?\}\}/gi,
    (_m, name: string, fmt?: string) => {
      const key = name.toLowerCase();
      if (key === "title") return vars.title;
      const format = fmt?.trim() || (key === "date" ? settings.dateFormat : settings.timeFormat);
      return formatDate(vars.date, format);
    },
  );
}

/** Find the template file a setting points to ("Templates/Daily" or "Templates/Daily.md"). */
export function findTemplate(vault: Vault, path: string): TFile | null {
  if (!path.trim()) return null;
  const p = normalizePath(path.trim());
  return vault.getFileByPath(p) ?? vault.getFileByPath(`${p}.md`);
}

/** Templates available for insertion: Markdown files in the templates folder (and subfolders). */
export function listTemplates(vault: Vault, folder: string): TFile[] {
  const f = normalizePath(folder || "/");
  return vault
    .getMarkdownFiles()
    .filter((file) => f !== "/" && file.path.startsWith(f + "/"))
    .sort((a, b) => a.path.localeCompare(b.path));
}

export function dailyNotePath(date: Date, s: DailyNoteSettings): string {
  const name = formatDate(date, s.format || DAILY_DEFAULTS.format);
  const folder = normalizePath(s.folder || "/");
  return joinPath(folder, `${name}.md`);
}

/** Open or create the daily note for a date. Returns the file and whether it was created. */
export async function getOrCreateDailyNote(
  vault: Vault,
  date: Date,
  s: DailyNoteSettings,
  t: TemplateSettings,
): Promise<{ file: TFile; created: boolean }> {
  const path = dailyNotePath(date, s);
  const existing = vault.getFileByPath(path);
  if (existing) return { file: existing, created: false };
  const tpl = findTemplate(vault, s.template);
  const title = path.split("/").pop()!.replace(/\.md$/, "");
  const content = tpl ? applyTemplate(await vault.read(tpl), { title, date }, t) : "";
  return { file: await vault.create(path, content), created: true };
}

/** Daily notes in the configured folder, oldest first, with their dates. */
export function listDailyNotes(vault: Vault, s: DailyNoteSettings): { file: TFile; date: Date }[] {
  const folder = normalizePath(s.folder || "/");
  const format = s.format || DAILY_DEFAULTS.format;
  const out: { file: TFile; date: Date }[] = [];
  for (const f of vault.getMarkdownFiles()) {
    // Formats may contain folders ("YYYY/MM/YYYY-MM-DD"), so compare the path under the folder.
    const rel =
      folder === "/"
        ? f.path
        : f.path.startsWith(folder + "/")
          ? f.path.slice(folder.length + 1)
          : null;
    if (rel === null) continue;
    const date = parseDate(rel.replace(/\.md$/, ""), format);
    if (date) out.push({ file: f, date });
  }
  return out.sort((a, b) => a.date.getTime() - b.date.getTime());
}

export function uniqueNotePath(vault: Vault, date: Date, s: UniqueNoteSettings): string {
  const base = formatDate(date, s.format || UNIQUE_DEFAULTS.format);
  const folder = normalizePath(s.folder || "/");
  let path = joinPath(folder, `${base}.md`);
  // Same minute twice: add a counter, like Obsidian.
  for (let i = 1; vault.getAbstractFileByPath(path); i++)
    path = joinPath(folder, `${base} ${i}.md`);
  return path;
}

export function randomNote(vault: Vault, exclude: TFile | null, rand = Math.random): TFile | null {
  const files = vault.getMarkdownFiles().filter((f) => f !== exclude);
  if (!files.length) return null;
  return files[Math.floor(rand() * files.length)]!;
}

export { TFile };
