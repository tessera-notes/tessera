// Reading view rendering, shared by the reading mode, embeds and Live Preview widgets.

import type { TFile } from "@tessera-notes/core";
import { createSanitizer, renderToHtml, type Sanitizer } from "@tessera-notes/markdown";
import type { TesseraApp } from "../app.svelte";
import { renderEmbed } from "./embeds";
import { renderMath, renderMermaidIn } from "./math";

let sanitizer: Sanitizer | null = null;
const sanitize = (html: string) =>
  (sanitizer ??= createSanitizer(window as unknown as Window & typeof globalThis))(html);

export interface ReadingOptions {
  /** Called when a task checkbox is toggled, with its index among the note's tasks. */
  onToggleTask?: (index: number, checked: boolean) => void;
  depth?: number;
}

export function renderMarkdownInto(
  app: TesseraApp,
  el: HTMLElement,
  markdown: string,
  sourcePath: string,
  opts: ReadingOptions = {},
) {
  const strict = app.config.app().strictLineBreaks;
  const html = renderToHtml(markdown, {
    strictLineBreaks: strict,
    linkExists: (l) => app.linkExists(l, sourcePath),
  });
  el.innerHTML = sanitize(html);
  postProcess(app, el, sourcePath, opts);
}

function postProcess(app: TesseraApp, el: HTMLElement, sourcePath: string, opts: ReadingOptions) {
  const depth = opts.depth ?? 0;

  for (const span of el.querySelectorAll<HTMLElement>(".math[data-tex]")) {
    const display = span.classList.contains("math-block");
    span.replaceWith(renderMath(span.dataset["tex"] ?? "", display));
  }

  for (const span of el.querySelectorAll<HTMLElement>("span.internal-embed")) {
    const embed = renderEmbed(
      app,
      span.getAttribute("src") ?? "",
      span.getAttribute("alt") ?? "",
      sourcePath,
      depth,
      (target, md, file: TFile, d) => renderMarkdownInto(app, target, md, file.path, { depth: d }),
    );
    span.replaceWith(embed);
  }

  el.querySelectorAll<HTMLInputElement>("input.task-list-item-checkbox").forEach((box, i) => {
    if (!opts.onToggleTask) {
      box.disabled = true;
      return;
    }
    box.addEventListener("click", () => opts.onToggleTask!(i, box.checked));
  });

  for (const fold of el.querySelectorAll<HTMLElement>(".callout.is-collapsible .callout-title")) {
    fold.addEventListener("click", () => {
      const callout = fold.parentElement!;
      callout.classList.toggle("is-collapsed");
      fold.querySelector(".callout-fold")?.classList.toggle("is-collapsed");
    });
  }

  // The element may be reused for other notes, so the handler reads the current source path.
  el.dataset["sourcePath"] = sourcePath;
  if (!el.dataset["tesseraClicks"]) {
    el.dataset["tesseraClicks"] = "1";
    el.addEventListener("click", (e) => onLinkClick(app, el, e));
  }

  const dark = document.body.classList.contains("theme-dark");
  void renderMermaidIn(el, dark);
}

function onLinkClick(app: TesseraApp, el: HTMLElement, e: MouseEvent) {
  {
    const sourcePath = el.dataset["sourcePath"] ?? "";
    const a = (e.target as HTMLElement).closest("a");
    if (!a || !el.contains(a)) return;
    // Links inside a nested embed are handled by the embed's own element.
    if (a.closest("[data-tessera-clicks]") !== el) return;
    e.preventDefault();
    if (a.classList.contains("internal-link")) {
      void app.openLinkText(a.dataset["href"] ?? "", sourcePath, e.ctrlKey || e.metaKey);
    } else if (a.classList.contains("external-link")) {
      app.platform.openExternal(a.getAttribute("href") ?? "");
    } else if (a.classList.contains("footnote-link")) {
      const id = a.getAttribute("href")?.slice(1);
      if (id) el.querySelector(`[id="${CSS.escape(id)}"]`)?.scrollIntoView({ block: "center" });
    }
  }
}
