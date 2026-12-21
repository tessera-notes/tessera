// TeX via KaTeX (trust off, so TeX cannot produce links or scripts). Mermaid is loaded on demand.

import katex from "katex";

export function renderMath(tex: string, display: boolean): HTMLElement {
  const el = document.createElement(display ? "div" : "span");
  el.className = `math ${display ? "math-block" : "math-inline"} is-loaded`;
  try {
    el.innerHTML = katex.renderToString(tex, {
      displayMode: display,
      throwOnError: false,
      trust: false,
    });
  } catch {
    el.textContent = tex;
  }
  return el;
}

let mermaidPromise: Promise<typeof import("mermaid").default> | null = null;
let mermaidId = 0;

export async function renderMermaidIn(root: HTMLElement, dark: boolean) {
  const blocks = [...root.querySelectorAll<HTMLElement>("pre.mermaid:not([data-rendered])")];
  if (!blocks.length) return;
  mermaidPromise ??= import("mermaid").then((m) => m.default);
  const mermaid = await mermaidPromise;
  mermaid.initialize({
    startOnLoad: false,
    securityLevel: "strict",
    theme: dark ? "dark" : "default",
  });
  for (const pre of blocks) {
    pre.dataset["rendered"] = "1";
    try {
      const { svg } = await mermaid.render(`tessera-mermaid-${++mermaidId}`, pre.textContent ?? "");
      pre.innerHTML = svg;
    } catch (e) {
      pre.textContent = `Mermaid error: ${(e as Error).message}`;
    }
  }
}
