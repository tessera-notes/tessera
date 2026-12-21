// ![[embeds]]: images, media, PDFs and notes (whole, a heading section, or a block).

import type { TFile } from "@tessera-notes/core";
import { parseLinktext } from "@tessera-notes/markdown";
import type { TesseraApp } from "../app.svelte";

const IMAGE = /^(png|jpe?g|gif|bmp|svg|webp|avif)$/;
const AUDIO = /^(mp3|wav|m4a|ogg|flac|3gp|webm)$/;
const VIDEO = /^(mp4|mov|mkv|ogv|webm)$/;
const MAX_DEPTH = 4;

/** Parse "300" or "300x200" image sizes from the alt part. */
export function parseSize(alt: string): { width?: number; height?: number } | null {
  const m = /^(\d+)(?:x(\d+))?$/.exec(alt.trim());
  if (!m) return null;
  return { width: Number(m[1]), height: m[2] ? Number(m[2]) : undefined };
}

/** The part of a note a subpath points to (#Heading or #^block). */
export function sliceSubpath(app: TesseraApp, file: TFile, text: string, subpath: string): string {
  if (!subpath) return text;
  const cache = app.metadataCache.getFileCache(file);
  if (!cache) return text;
  if (subpath.startsWith("#^")) {
    const block = cache.blocks?.[subpath.slice(2)];
    return block ? text.slice(block.position.start.offset, block.position.end.offset) : "";
  }
  const names = subpath.slice(1).split("#").filter(Boolean);
  const headings = cache.headings ?? [];
  let from = 0;
  let to = text.length;
  let level = 0;
  let idx = -1;
  for (const name of names) {
    idx = headings.findIndex(
      (h, i) =>
        i > idx &&
        h.position.start.offset >= from &&
        h.heading.toLowerCase() === name.toLowerCase(),
    );
    if (idx < 0) return "";
    level = headings[idx]!.level;
    from = headings[idx]!.position.start.offset;
  }
  const next = headings.find((h, i) => i > idx && h.level <= level);
  if (next) to = next.position.start.offset;
  return text.slice(from, to).trimEnd();
}

export function renderEmbed(
  app: TesseraApp,
  linktext: string,
  alt: string,
  sourcePath: string,
  depth: number,
  renderNote: (el: HTMLElement, markdown: string, file: TFile, depth: number) => void,
): HTMLElement {
  const { path, subpath } = parseLinktext(linktext);
  const file = path
    ? app.metadataCache.getFirstLinkpathDest(path, sourcePath)
    : app.vault.getFileByPath(sourcePath);
  const wrap = document.createElement("span");
  wrap.className = "internal-embed";
  wrap.setAttribute("src", linktext);
  wrap.setAttribute("alt", alt);
  if (!file) {
    wrap.classList.add("is-unresolved");
    wrap.textContent = linktext;
    wrap.addEventListener("click", () => void app.openLinkText(linktext, sourcePath));
    return wrap;
  }
  wrap.classList.add("is-loaded");
  const ext = file.extension;
  const url = app.platform.resourceUrl(app.vaultPath, file.path);

  if (IMAGE.test(ext)) {
    wrap.classList.add("image-embed", "media-embed");
    const img = wrap.createEl("img", {
      attr: { src: url, alt: parseSize(alt) ? file.basename : alt },
    });
    const size = parseSize(alt);
    if (size?.width) img.width = size.width;
    if (size?.height) img.height = size.height;
    return wrap;
  }
  if (VIDEO.test(ext) && ext !== "webm") {
    wrap.classList.add("video-embed", "media-embed");
    wrap.createEl("video", { attr: { src: url, controls: true } });
    return wrap;
  }
  if (AUDIO.test(ext)) {
    wrap.classList.add("audio-embed", "media-embed");
    wrap.createEl("audio", { attr: { src: url, controls: true } });
    return wrap;
  }
  if (ext === "pdf") {
    wrap.classList.add("pdf-embed");
    const page = /#page=(\d+)/.exec(subpath)?.[1];
    wrap.createEl("iframe", { attr: { src: page ? `${url}#page=${page}` : url, loading: "lazy" } });
    return wrap;
  }
  if (ext === "md") {
    wrap.classList.add("markdown-embed", "inline-embed");
    const title = wrap.createDiv({ cls: "markdown-embed-title" });
    title.setText(file.basename);
    const content = wrap.createDiv({ cls: "markdown-embed-content" });
    const link = wrap.createDiv({ cls: "markdown-embed-link", title: "Open link" });
    link.addEventListener("click", () => void app.openLinkText(linktext, sourcePath));
    if (depth >= MAX_DEPTH) {
      content.setText("Embed is nested too deeply.");
      return wrap;
    }
    void app.vault.cachedRead(file).then((text) => {
      const part = sliceSubpath(app, file, text, subpath);
      renderNote(content, part, file, depth + 1);
    });
    return wrap;
  }
  wrap.classList.add("file-embed", "mod-generic");
  wrap.createDiv({ cls: "file-embed-title", text: file.name });
  wrap.addEventListener("click", () => app.platform.openExternal(url));
  return wrap;
}
