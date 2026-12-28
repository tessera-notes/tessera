import { createElement, icons } from "lucide";
// Obsidian's DOM helpers (createEl, createDiv, empty...). Community plugins rely on them, so
// Tessera installs them from day one and uses them in its own views.

export interface DomElementInfo {
  cls?: string | string[];
  text?: string;
  attr?: Record<string, string | number | boolean | null>;
  title?: string;
  href?: string;
  type?: string;
  value?: string;
  placeholder?: string;
  parent?: Node;
  prepend?: boolean;
}

declare global {
  interface Node {
    empty(): void;
    createEl<K extends keyof HTMLElementTagNameMap>(
      tag: K,
      o?: DomElementInfo | string,
      cb?: (el: HTMLElementTagNameMap[K]) => void,
    ): HTMLElementTagNameMap[K];
    createDiv(o?: DomElementInfo | string, cb?: (el: HTMLDivElement) => void): HTMLDivElement;
    createSpan(o?: DomElementInfo | string, cb?: (el: HTMLSpanElement) => void): HTMLSpanElement;
  }
  interface Element {
    setText(text: string): void;
    addClass(...cls: string[]): void;
    removeClass(...cls: string[]): void;
    toggleClass(cls: string | string[], value: boolean): void;
    hasClass(cls: string): boolean;
    setAttr(name: string, value: string | number | boolean | null): void;
  }
}

function apply(el: HTMLElement, o: DomElementInfo | string | undefined) {
  if (!o) return;
  if (typeof o === "string") {
    el.className = o;
    return;
  }
  if (o.cls) el.className = Array.isArray(o.cls) ? o.cls.join(" ") : o.cls;
  if (o.text !== undefined) el.textContent = o.text;
  if (o.title) el.title = o.title;
  if (o.href && el instanceof HTMLAnchorElement) el.href = o.href;
  if (o.type) el.setAttribute("type", o.type);
  if (o.value !== undefined && "value" in el) (el as HTMLInputElement).value = o.value;
  if (o.placeholder) el.setAttribute("placeholder", o.placeholder);
  for (const [k, v] of Object.entries(o.attr ?? {})) {
    if (v === null || v === false) el.removeAttribute(k);
    else el.setAttribute(k, v === true ? "" : String(v));
  }
}

let installed = false;

export function installDomHelpers() {
  if (installed) return;
  installed = true;
  const N = Node.prototype;
  const E = Element.prototype;
  N.empty = function () {
    while (this.firstChild) this.removeChild(this.firstChild);
  };
  N.createEl = function <K extends keyof HTMLElementTagNameMap>(
    this: Node,
    tag: K,
    o?: DomElementInfo | string,
    cb?: (el: HTMLElementTagNameMap[K]) => void,
  ) {
    const el = document.createElement(tag);
    apply(el, o);
    const parent = (typeof o === "object" && o.parent) || this;
    if (typeof o === "object" && o.prepend) parent.insertBefore(el, parent.firstChild);
    else parent.appendChild(el);
    cb?.(el);
    return el;
  } as Node["createEl"];
  N.createDiv = function (o, cb) {
    return this.createEl("div", o, cb);
  };
  N.createSpan = function (o, cb) {
    return this.createEl("span", o, cb);
  };
  E.setText = function (text) {
    this.textContent = text;
  };
  E.addClass = function (...cls) {
    this.classList.add(...cls);
  };
  E.removeClass = function (...cls) {
    this.classList.remove(...cls);
  };
  E.toggleClass = function (cls, value) {
    for (const c of Array.isArray(cls) ? cls : [cls]) this.classList.toggle(c, value);
  };
  E.hasClass = function (cls) {
    return this.classList.contains(cls);
  };
  E.setAttr = function (name, value) {
    if (value === null || value === false) this.removeAttribute(name);
    else this.setAttribute(name, value === true ? "" : String(value));
  };
}

/** Put the lucide icon `name` in `el`, replacing what was there (as Obsidian's setIcon). */
export function setIcon(el: HTMLElement, name: string, size = 16): void {
  el.replaceChildren();
  const pascal = name.replace(/(^|-)([a-z0-9])/g, (_m, _d, c: string) => c.toUpperCase());
  const def = (icons as Record<string, unknown>)[pascal];
  if (!def) return;
  const svg = createElement(def as Parameters<typeof createElement>[0]);
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.classList.add("svg-icon", `lucide-${name}`);
  el.append(svg);
}
