// HTML sanitising for the privileged renderer. Nothing from a note may execute.

import createDOMPurify from "dompurify";

export type Sanitizer = (html: string) => string;

/** Create a sanitizer bound to a window (the app window, or a test DOM). */
export function createSanitizer(win: Window & typeof globalThis): Sanitizer {
  const purify = createDOMPurify(win);
  // DOMPurify returns input unchanged when it cannot run. Never allow that silently.
  if (!purify.isSupported) throw new Error("HTML sanitizer is not supported in this environment");
  // Links from notes open outside the app; never allow them to target the app window.
  purify.addHook("afterSanitizeAttributes", (node) => {
    if (node.tagName === "A" && node.getAttribute("target") === "_blank") {
      node.setAttribute("rel", "noopener nofollow");
    }
    // Remote embeds (for example videos) are allowed, but only over https and always sandboxed.
    if (node.tagName === "IFRAME") {
      const src = node.getAttribute("src") ?? "";
      if (!/^https:\/\//i.test(src)) {
        node.remove();
        return;
      }
      node.removeAttribute("srcdoc");
      node.setAttribute(
        "sandbox",
        "allow-scripts allow-same-origin allow-popups allow-presentation",
      );
    }
  });
  return (html: string) =>
    purify.sanitize(html, {
      ADD_ATTR: [
        "target",
        "data-href",
        "data-heading",
        "data-callout",
        "data-callout-fold",
        "data-callout-metadata",
        "data-task",
        "data-tex",
        "data-footnote-id",
        "src",
        "alt",
        "tabindex",
      ],
      ADD_TAGS: ["iframe"],
      FORBID_TAGS: ["style", "script", "object", "embed", "form", "base", "meta", "link"],
      FORBID_ATTR: ["srcdoc"],
      ALLOW_UNKNOWN_PROTOCOLS: false,
    }) as string;
}
