// @vitest-environment jsdom
import { EditorSelection } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeAll, describe, expect, test } from "vitest";
import { MarkdownEditor, nullHost, toggleWrap, type EditorHost } from "../src/index";

beforeAll(() => {
  // jsdom has no layout; CodeMirror only needs these to exist.
  const rect = {
    left: 0,
    right: 0,
    top: 0,
    bottom: 0,
    width: 0,
    height: 0,
    x: 0,
    y: 0,
    toJSON() {},
  };
  Range.prototype.getBoundingClientRect = () => rect as DOMRect;
  Range.prototype.getClientRects = () =>
    ({
      length: 0,
      item: () => null,
      [Symbol.iterator]: [][Symbol.iterator],
    }) as unknown as DOMRectList;
});

let editors: MarkdownEditor[] = [];
afterEach(() => {
  editors.forEach((e) => e.destroy());
  editors = [];
});

function make(
  doc: string,
  opts: { live?: boolean; host?: Partial<EditorHost>; cursor?: number } = {},
) {
  const parent = document.createElement("div");
  document.body.append(parent);
  const changes: string[] = [];
  const ed = new MarkdownEditor({
    parent,
    doc,
    host: { ...nullHost, ...opts.host },
    settings: { livePreview: opts.live ?? false },
    onChange: (d) => changes.push(d),
  });
  ed.view.dispatch({ selection: { anchor: opts.cursor ?? doc.length } });
  editors.push(ed);
  return { ed, dom: ed.view.contentDOM, changes };
}

describe("Obsidian classes", () => {
  test("headings, links, tags, formatting", () => {
    const { dom } = make("# Title\n\n**bold** [[Link]] #tag ==hi==\n\n- [ ] task\n> quote\n");
    expect(dom.querySelector(".HyperMD-header.HyperMD-header-1")).not.toBeNull();
    expect(dom.querySelector(".cm-header-1")?.textContent).toContain("Title");
    expect(dom.querySelector(".cm-strong")?.textContent).toContain("bold");
    expect(dom.querySelector(".cm-hmd-internal-link")?.textContent).toBe("Link");
    expect(dom.querySelector(".cm-hashtag-end")?.textContent).toBe("tag");
    expect(dom.querySelector(".cm-highlight")).not.toBeNull();
    expect(dom.querySelector(".HyperMD-task-line")?.getAttribute("data-task")).toBe(" ");
    expect(dom.querySelector(".HyperMD-quote-1")).not.toBeNull();
    expect(dom.querySelector(".HyperMD-list-line-1")).not.toBeNull();
  });

  test("wrapper classes", () => {
    const { ed } = make("x");
    expect(ed.view.dom.classList.contains("markdown-source-view")).toBe(true);
    expect(ed.view.dom.classList.contains("is-readable-line-width")).toBe(true);
  });
});

describe("Live Preview", () => {
  test("hides syntax away from the cursor, shows it on the cursor line", () => {
    const doc = "**bold** text\n\nother";
    const { ed, dom } = make(doc, { live: true, cursor: doc.length });
    expect(dom.textContent).not.toContain("**");
    ed.view.dispatch({ selection: { anchor: 3 } });
    expect(dom.textContent).toContain("**bold**");
  });

  test("wikilink with alias shows only the alias", () => {
    const doc = "see [[Target|Shown]]\n\nend";
    const { dom } = make(doc, { live: true });
    expect(dom.textContent).toContain("see Shown");
    expect(dom.textContent).not.toContain("Target");
    expect(dom.querySelector("[data-tessera-link='Target']")).not.toBeNull();
  });

  test("unresolved links are marked", () => {
    const { dom } = make("[[Nope]]\n\nx", { live: true, host: { linkExists: () => false } });
    expect(dom.querySelector(".is-unresolved")).not.toBeNull();
  });

  test("task checkbox toggles the document", () => {
    const doc = "- [ ] todo\n\nend";
    const { ed, dom } = make(doc, { live: true });
    const box = dom.querySelector<HTMLInputElement>("input.task-list-item-checkbox")!;
    expect(box.checked).toBe(false);
    box.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(ed.getValue()).toBe("- [x] todo\n\nend");
  });

  test("callouts render as a block when the cursor is outside", () => {
    let rendered = "";
    const doc = "> [!note] Hi\n> body\n\nafter";
    const { ed } = make(doc, {
      live: true,
      host: {
        renderMarkdown: (md) => {
          rendered = md;
          const d = document.createElement("div");
          d.className = "callout";
          return d;
        },
      },
    });
    expect(rendered).toBe("> [!note] Hi\n> body");
    expect(ed.view.dom.querySelector(".callout")).not.toBeNull();
  });

  test("clicking a link opens it through the host", () => {
    const opened: [string, boolean][] = [];
    const { dom } = make("go [[Place]]\n\nx", {
      live: true,
      host: { openLink: (l, n) => opened.push([l, n]) },
    });
    const link = dom.querySelector("[data-tessera-link='Place']")!;
    link.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
    expect(opened).toEqual([["Place", false]]);
  });

  test("switching modes keeps the text", () => {
    const { ed, dom } = make("**a**\n\nb", { live: true });
    ed.setSettings({ livePreview: false });
    expect(dom.textContent).toContain("**a**");
    expect(ed.getValue()).toBe("**a**\n\nb");
  });
});

describe("editing", () => {
  test("toggleWrap bolds and unbolds a word", () => {
    const { ed } = make("hello world", { cursor: 2 });
    toggleWrap("**")(ed.view);
    expect(ed.getValue()).toBe("**hello** world");
    toggleWrap("**")(ed.view);
    expect(ed.getValue()).toBe("hello world");
  });

  test("typing a marker over a selection wraps it", () => {
    const { ed } = make("abc");
    ed.view.dispatch({ selection: EditorSelection.range(0, 3) });
    const handlers = ed.view.state.facet(EditorView.inputHandler);
    const handled = handlers.some((h) => h(ed.view, 0, 3, "=", () => ed.view.state.update({})));
    expect(handled).toBe(true);
    expect(ed.getValue()).toBe("=abc=");
  });

  test("applyExternal changes only the differing part and keeps the cursor", () => {
    const { ed, changes } = make("line one\nline two\nline three", { cursor: 3 });
    ed.applyExternal("line one\nline TWO\nline three");
    expect(ed.getValue()).toBe("line one\nline TWO\nline three");
    expect(ed.view.state.selection.main.head).toBe(3);
    expect(changes).toEqual([]);
  });

  test("onChange fires for user edits only", () => {
    const { ed, changes } = make("a");
    ed.view.dispatch({ changes: { from: 1, insert: "b" } });
    ed.setValue("new file");
    expect(changes).toEqual(["ab"]);
    expect(ed.getValue()).toBe("new file");
  });

  test("setValue keeps Live Preview working", () => {
    const { ed, dom } = make("x", { live: true });
    ed.setValue("**b**\n\nz");
    ed.view.dispatch({ selection: { anchor: 8 } });
    expect(dom.textContent).not.toContain("**");
  });
});

describe("attachments", () => {
  test("pasting an image saves it and inserts the link", async () => {
    const saved: string[] = [];
    const { ed } = make("Note: ", {
      host: {
        saveAttachment: async (name) => {
          saved.push(name);
          return `![[${name}]]`;
        },
      },
    });
    const file = new File([new Uint8Array([1, 2, 3])], "image.png", { type: "image/png" });
    const ev = new Event("paste", { bubbles: true, cancelable: true }) as Event & {
      clipboardData: { files: File[] };
    };
    Object.defineProperty(ev, "clipboardData", { value: { files: [file] } });
    ed.view.contentDOM.dispatchEvent(ev);
    await new Promise((r) => setTimeout(r, 20));
    expect(saved[0]).toMatch(/^Pasted image \d{14}\.png$/);
    expect(ed.getValue()).toBe(`Note: ![[${saved[0]}]]`);
  });

  test("pasting plain text is left to CodeMirror", () => {
    const { ed } = make("x");
    const ev = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(ev, "clipboardData", { value: { files: [], getData: () => "" } });
    ed.view.contentDOM.dispatchEvent(ev);
    expect(ed.getValue()).toBe("x");
  });
});

describe("editor commands", () => {
  test("toggle checklist cycles list items", async () => {
    const { toggleChecklist } = await import("../src/index");
    const { ed } = make("- item\nplain", { cursor: 0 });
    ed.view.dispatch({ selection: EditorSelection.range(0, 12) });
    toggleChecklist(ed.view);
    expect(ed.getValue()).toBe("- [ ] item\n- [ ] plain");
    ed.view.dispatch({ selection: EditorSelection.cursor(0) });
    toggleChecklist(ed.view);
    expect(ed.getValue()).toBe("- [x] item\n- [ ] plain");
  });

  test("insert wikilink wraps the selection", async () => {
    const { insertWikilink } = await import("../src/index");
    const { ed } = make("go Home now");
    ed.view.dispatch({ selection: EditorSelection.range(3, 7) });
    insertWikilink(ed.view);
    expect(ed.getValue()).toBe("go [[Home]] now");
  });
});

describe("wrapper classes", () => {
  test("survive focus and other attribute updates", () => {
    const { ed } = make("x", { live: true });
    ed.addClass("custom-class");
    ed.view.contentDOM.dispatchEvent(new FocusEvent("focus"));
    ed.view.dispatch({ changes: { from: 0, insert: "y" } });
    for (const c of ["markdown-source-view", "cm-s-obsidian", "is-live-preview", "custom-class"]) {
      expect(ed.view.dom.classList.contains(c)).toBe(true);
    }
  });
});

describe("vim mode", () => {
  test("can be switched on and off", async () => {
    const { getCM } = await import("@replit/codemirror-vim");
    const { ed } = make("hello");
    expect(getCM(ed.view)).toBeNull();
    ed.setSettings({ vimMode: true });
    expect(getCM(ed.view)).not.toBeNull();
    ed.setSettings({ vimMode: false });
    expect(getCM(ed.view)).toBeNull();
  });
});

describe("list commands", () => {
  test("toggle bullet and numbered lists", async () => {
    const { toggleListMarker } = await import("../src/commands");
    const { ed } = make("one\ntwo");
    ed.view.dispatch({ selection: EditorSelection.range(0, 7) });
    toggleListMarker(false)(ed.view);
    expect(ed.getValue()).toBe("- one\n- two");
    ed.view.dispatch({ selection: EditorSelection.range(0, ed.getValue().length) });
    toggleListMarker(true)(ed.view);
    expect(ed.getValue()).toBe("1. one\n2. two");
    ed.view.dispatch({ selection: EditorSelection.range(0, ed.getValue().length) });
    toggleListMarker(true)(ed.view);
    expect(ed.getValue()).toBe("one\ntwo");
  });
});

describe("read-only", () => {
  test("blocks typing and commands, but not changes from disk", () => {
    const { ed, changes } = make("hello");
    ed.setReadOnly(true);
    expect(ed.isReadOnly).toBe(true);
    expect(ed.view.state.readOnly).toBe(true);
    expect(ed.view.contentDOM.getAttribute("contenteditable")).toBe("false");
    // A user edit dispatched by a command or widget changes nothing.
    ed.view.dispatch({ changes: { from: 0, insert: "typed " }, userEvent: "input.type" });
    toggleWrap("**")(ed.view);
    expect(ed.getValue()).toBe("hello");
    expect(changes).toEqual([]);
    // Remote updates still arrive.
    ed.applyExternal("hello from disk");
    expect(ed.getValue()).toBe("hello from disk");
  });

  test("survives opening another file and can be lifted", () => {
    const { ed } = make("one");
    ed.setReadOnly(true);
    ed.setValue("two");
    expect(ed.view.state.readOnly).toBe(true);
    expect(ed.view.contentDOM.getAttribute("contenteditable")).toBe("false");
    ed.setReadOnly(false);
    expect(ed.view.contentDOM.getAttribute("contenteditable")).toBe("true");
    ed.view.dispatch({ changes: { from: 3, insert: "!" } });
    expect(ed.getValue()).toBe("two!");
  });

  test("can start read-only", () => {
    const parent = document.createElement("div");
    document.body.append(parent);
    const ed = new MarkdownEditor({ parent, doc: "x", host: nullHost, readOnly: true });
    editors.push(ed);
    expect(ed.view.state.readOnly).toBe(true);
    ed.view.dispatch({ changes: { from: 0, insert: "y" } });
    expect(ed.getValue()).toBe("x");
  });
});
