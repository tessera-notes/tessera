// @vitest-environment jsdom
import { describe, expect, test } from "vitest";
import { createSanitizer, renderToHtml } from "../src/index";

const r = (t: string, opts = {}) => renderToHtml(t, opts);
const sanitize = createSanitizer(window as unknown as Window & typeof globalThis);
const safe = (t: string) => sanitize(renderToHtml(t));

describe("blocks", () => {
  test("headings and paragraphs", () => {
    expect(r("# Hello *you*\n\nText")).toBe(
      '<h1 data-heading="Hello *you*" dir="auto">Hello <em>you</em></h1><p>Text</p>',
    );
  });

  test("soft breaks become <br> unless strict", () => {
    expect(r("a\nb")).toBe("<p>a<br>\nb</p>");
    expect(r("a\nb", { strictLineBreaks: true })).toBe("<p>a\nb</p>");
  });

  test("lists, tasks with custom status", () => {
    expect(r("- a\n- [x] b\n- [?] c")).toBe(
      '<ul><li dir="auto">a</li>' +
        '<li dir="auto" data-task="x" class="task-list-item is-checked"><input data-task="x" type="checkbox" class="task-list-item-checkbox" checked>b</li>' +
        '<li dir="auto" data-task="?" class="task-list-item is-checked"><input data-task="?" type="checkbox" class="task-list-item-checkbox" checked>c</li></ul>',
    );
    expect(r("3. a\n4. b")).toBe('<ol start="3"><li dir="auto">a</li><li dir="auto">b</li></ol>');
  });

  test("fenced code keeps content and language", () => {
    expect(r("```js\nlet a = 1 < 2;\n\nx\n```")).toBe(
      '<pre class="language-js"><code class="language-js">let a = 1 &lt; 2;\n\nx</code></pre>',
    );
    expect(r("```mermaid\ngraph TD\n```")).toBe('<pre class="mermaid">graph TD</pre>');
  });

  test("tables with alignment", () => {
    expect(r("| a | b |\n|:-|-:|\n| [[x]] | 2 |")).toContain(
      '<th align="left">a</th><th align="right">b</th>',
    );
  });

  test("blockquote", () => {
    expect(r("> one\n> two")).toBe("<blockquote><p>one<br>\ntwo</p></blockquote>");
  });

  test("callouts with title, fold and content", () => {
    const html = r("> [!tip]- My **title**\n> body [[L]]\n>\n> more");
    expect(html).toContain('data-callout="tip"');
    expect(html).toContain('class="callout is-collapsible is-collapsed"');
    expect(html).toContain('<div class="callout-title-inner">My <strong>title</strong></div>');
    expect(html).toContain('<p>body <a data-href="L"');
    expect(html).toContain("<p>more</p>");
    expect(r("> [!NOTE]\n> x")).toContain('<div class="callout-title-inner">Note</div>');
  });

  test("comments, frontmatter and block ids are hidden", () => {
    expect(r("---\na: 1\n---\nA %%hidden%% B ^id\n\n%%\nblock\n%%")).toBe("<p>A  B </p>");
  });

  test("math", () => {
    expect(r("$x^2$")).toBe('<p><span class="math math-inline" data-tex="x^2">x^2</span></p>');
    expect(r("$$\n\\frac{a}{b}\n$$")).toBe(
      '<div class="math math-block" data-tex="\\frac{a}{b}">\\frac{a}{b}</div>',
    );
  });
});

describe("links and embeds", () => {
  test("wikilinks resolved and unresolved", () => {
    const html = r("[[A]] [[B|bee]] [[C#H]]", { linkExists: (l: string) => l === "A" });
    expect(html).toContain(
      '<a data-href="A" href="A" class="internal-link" target="_blank" rel="noopener nofollow">A</a>',
    );
    expect(html).toContain(
      'class="internal-link is-unresolved" target="_blank" rel="noopener nofollow">bee</a>',
    );
    expect(html).toContain(">C &gt; H</a>");
  });

  test("markdown links internal and external", () => {
    expect(r("[a](My%20Note.md) [b](https://x.org)")).toBe(
      '<p><a data-href="My Note.md" href="My Note.md" class="internal-link" target="_blank" rel="noopener nofollow">a</a> ' +
        '<a href="https://x.org" class="external-link" target="_blank" rel="noopener nofollow">b</a></p>',
    );
  });

  test("embeds become placeholders for the UI to fill", () => {
    expect(r("![[pic.png|300]]")).toBe(
      '<p><span alt="300" src="pic.png" class="internal-embed" tabindex="-1"></span></p>',
    );
  });

  test("tags and highlights", () => {
    expect(r("==hi== #t/x")).toBe(
      '<p><mark>hi</mark> <a href="#t/x" class="tag" target="_blank" rel="noopener nofollow">#t/x</a></p>',
    );
  });
});

describe("footnotes", () => {
  test("numbered in order of reference, inline ones included", () => {
    const html = r("A[^n] B^[inline]\n\n[^n]: Def text");
    expect(html).toContain('<a href="#fn-1-n" class="footnote-link">1</a>');
    expect(html).toContain('<a href="#fn-2-inline-0" class="footnote-link">2</a>');
    expect(html).toContain("<p>Def text <a");
    expect(html).toContain("<p>inline <a");
  });
});

describe("sanitizing", () => {
  test("scripts and handlers are removed", () => {
    const html = safe('<img src=x onerror="alert(1)">\n\n<script>alert(1)</script>\n\nok');
    expect(html).not.toContain("onerror");
    expect(html).not.toContain("<script");
    expect(html).toContain("<p>ok</p>");
  });

  test("javascript: links are removed", () => {
    expect(safe("[x](javascript:alert(1))")).not.toContain("javascript:");
    expect(safe("[[javascript:alert(1)]]")).not.toMatch(/ href="javascript/);
  });

  test("https iframes are sandboxed, others removed", () => {
    const html = safe(
      '<iframe src="https://www.youtube.com/embed/x"></iframe>\n\n<iframe src="file:///etc/passwd"></iframe>',
    );
    expect(html).toContain(
      'sandbox="allow-scripts allow-same-origin allow-popups allow-presentation"',
    );
    expect(html).not.toContain("file:");
  });

  test("inline styles from user HTML are kept (Obsidian allows them)", () => {
    expect(safe('<span style="color: red">x</span>')).toContain('style="color: red"');
  });

  test("our attributes survive", () => {
    const html = safe("[[A]] ![[B]] > x\n\n- [x] t");
    expect(html).toContain('data-href="A"');
    expect(html).toContain('src="B"');
    expect(html).toContain('data-task="x"');
  });
});
