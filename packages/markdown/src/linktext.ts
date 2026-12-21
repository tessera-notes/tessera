// Helpers for link text such as "Folder/Note#Heading" or "Note#^block".

export interface Linktext {
  /** File part, may be empty for same-file links like "#Heading". */
  path: string;
  /** Subpath including the leading "#", or "" when absent. */
  subpath: string;
}

/** Split link text into path and subpath, as Obsidian's parseLinktext does. */
export function parseLinktext(linktext: string): Linktext {
  const hash = linktext.indexOf("#");
  if (hash < 0) return { path: linktext, subpath: "" };
  return { path: linktext.slice(0, hash), subpath: linktext.slice(hash) };
}

/** Just the path part of link text. */
export function getLinkpath(linktext: string): string {
  return parseLinktext(linktext).path;
}

/** Display text for a wikilink without alias: "Note#A#B" shows as "Note > A > B". */
export function defaultDisplayText(link: string): string {
  const parts = link.split("#").filter((p, i) => i === 0 || p !== "");
  if (parts[0] === "") parts.shift();
  return parts.join(" > ");
}

/** True if a Markdown link URL points outside the vault (has a URI scheme). */
export function isExternalUrl(url: string): boolean {
  return /^[a-z][a-z0-9+.-]*:/i.test(url);
}

/** Decode a Markdown link destination into vault link text. */
export function markdownUrlToLinktext(url: string): string {
  let u = url.trim();
  if (u.startsWith("<") && u.endsWith(">")) u = u.slice(1, -1);
  try {
    return decodeURI(u);
  } catch {
    return u;
  }
}
