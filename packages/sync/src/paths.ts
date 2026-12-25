// Which files sync, and how (design 8.6).

export type Category = "settings" | "themes" | "images" | "audio" | "video" | "pdf" | "other";

export interface SyncOptions {
  categories: Record<Category, boolean>;
  excludedFolders: string[];
}

export const DEFAULT_SYNC_OPTIONS: SyncOptions = {
  categories: { settings: true, themes: true, images: true, audio: true, video: true, pdf: true, other: true },
  excludedFolders: [],
};

/** Settings files of the config folder that sync. Layout files and
 * community plugins never do. */
export const SYNCED_CONFIG_FILES = new Set([
  "app.json",
  "appearance.json",
  "hotkeys.json",
  "core-plugins.json",
  "bookmarks.json",
  "types.json",
  "daily-notes.json",
  "templates.json",
  "zk-prefixer.json",
  "file-recovery.json",
  "page-preview.json",
]);

const IMAGES = new Set(["png", "jpg", "jpeg", "gif", "bmp", "svg", "webp", "avif", "heic", "ico", "tif", "tiff"]);
const AUDIO = new Set(["mp3", "wav", "m4a", "ogg", "flac", "aac", "3gp", "opus"]);
const VIDEO = new Set(["mp4", "webm", "ogv", "mov", "mkv", "avi"]);
const NOTES = new Set(["md", "canvas", "base"]);

export function extensionOf(path: string): string {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
}

/** The category of a path, "notes" for notes (always synced), or null when
 * the path never syncs. */
export function categoryOf(path: string, configDir: string): Category | "notes" | null {
  const parts = path.split("/");
  if (path.startsWith(configDir + "/")) {
    const rest = path.slice(configDir.length + 1);
    if (rest.startsWith("themes/")) return "themes";
    if (rest.startsWith("snippets/")) return rest.endsWith(".css") ? "themes" : null;
    return SYNCED_CONFIG_FILES.has(rest) ? "settings" : null;
  }
  if (parts.some((p) => p.startsWith("."))) return null;
  const ext = extensionOf(path);
  if (NOTES.has(ext)) return "notes";
  if (IMAGES.has(ext)) return "images";
  if (AUDIO.has(ext)) return "audio";
  if (VIDEO.has(ext)) return "video";
  if (ext === "pdf") return "pdf";
  return "other";
}

export function shouldSync(path: string, kind: "file" | "folder", options: SyncOptions, configDir: string): boolean {
  if (!isSafePath(path)) return false;
  if (options.excludedFolders.some((f) => path === f || path.startsWith(f.replace(/\/+$/, "") + "/"))) return false;
  if (kind === "folder") return !path.split("/").some((p) => p.startsWith("."));
  const cat = categoryOf(path, configDir);
  if (cat === null) return false;
  return cat === "notes" || options.categories[cat];
}

/** Markdown and JSON settings files merge as text; everything else keeps the
 * newer version and a conflict copy. */
export function isMergeable(path: string): boolean {
  const ext = extensionOf(path);
  return ext === "md" || ext === "json" || ext === "canvas";
}

/** A vault-relative path a remote change may write to. */
export function isSafePath(path: string): boolean {
  if (!path || path.length > 1024 || path.startsWith("/") || path.includes("\\") || path.includes("\0")) return false;
  return path.split("/").every((p) => p !== "" && p !== "." && p !== "..");
}

function pad(n: number, w = 2) {
  return String(n).padStart(w, "0");
}

/** `Name (conflicted copy <device> YYYYMMDDHHmm).ext` beside the original. */
export function conflictCopyPath(path: string, device: string, when: Date, taken: (p: string) => boolean): string {
  const slash = path.lastIndexOf("/");
  const dir = slash >= 0 ? path.slice(0, slash + 1) : "";
  const name = path.slice(slash + 1);
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : "";
  const stamp = `${when.getFullYear()}${pad(when.getMonth() + 1)}${pad(when.getDate())}${pad(when.getHours())}${pad(when.getMinutes())}`;
  // The name may come from the server (an email, a device name): no
  // control or bidi characters, which could disguise the file name, and at
  // most 40 characters.
  const cleaned = device.replace(/[\p{Cc}\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/gu, "");
  const short = [...cleaned.replace(/[\\/:*?"<>|#^[\]]/g, "-").trim()].slice(0, 40).join("").trim();
  const safeDevice = short || "device";
  const base = `${dir}${stem} (conflicted copy ${safeDevice} ${stamp})`;
  let candidate = base + ext;
  for (let i = 2; taken(candidate); i++) candidate = `${base} ${i}${ext}`;
  return candidate;
}

/** `name 1.ext`, `name 2.ext`... the first free path. */
export function numberedPath(path: string, taken: (p: string) => boolean): string {
  const slash = path.lastIndexOf("/");
  const dir = slash >= 0 ? path.slice(0, slash + 1) : "";
  const name = path.slice(slash + 1);
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : "";
  let i = 1;
  while (taken(`${dir}${stem} ${i}${ext}`)) i++;
  return `${dir}${stem} ${i}${ext}`;
}

/** The `n`th name for a local copy of a file: `Name (local copy).ext`, then
 * `Name (local copy 2).ext`... beside the original. */
export function localCopyPath(path: string, n = 1): string {
  const slash = path.lastIndexOf("/");
  const dir = slash >= 0 ? path.slice(0, slash + 1) : "";
  const name = path.slice(slash + 1);
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : "";
  return `${dir}${stem} (local copy${n > 1 ? ` ${n}` : ""})${ext}`;
}
