// The Markdown subset of task descriptions (src/markdown.ts): structure, and
// that only http(s) / mailto ever become links.
import { describe, expect, it } from "vitest";
import { parseInline, parseMarkdown, safeHref, stripMarkdown } from "../src/markdown.ts";

describe("links", () => {
  it.each([
    "javascript:alert(1)",
    "JAVASCRIPT:alert(1)",
    " javascript:alert(1)",
    "data:text/html,<script>alert(1)</script>",
    "vbscript:x",
    "//evil.example",
    "/relative",
    'https://x.example/"onmouseover="x',
  ])("refuses %s", (url) => {
    expect(safeHref(url)).toBeNull();
    const nodes = parseInline(`[click](${url})`);
    expect(nodes.some((n) => n.t === "link")).toBe(false);
  });

  it("keeps http(s) and mailto", () => {
    expect(parseInline("[site](https://naykit.com/a?b=1)")).toEqual([
      { t: "link", href: "https://naykit.com/a?b=1", c: [{ t: "text", v: "site" }] },
    ]);
    expect(safeHref("mailto:hi@example.com")).toBe("mailto:hi@example.com");
  });

  it("links bare URLs without the trailing punctuation", () => {
    const nodes = parseInline("see https://example.com/x.");
    expect(nodes).toEqual([
      { t: "text", v: "see " },
      { t: "link", href: "https://example.com/x", c: [{ t: "text", v: "https://example.com/x" }] },
      { t: "text", v: "." },
    ]);
  });
});

describe("blocks and inline", () => {
  it("parses headings, lists, task items, quotes and code", () => {
    const md = "# Title\n\nSome **bold** and *it*\nnext line\n\n- a\n- [x] done\n- [ ] open\n\n1. one\n2. two\n\n> quoted\n\n```\ncode <b>\n```\n---";
    const b = parseMarkdown(md);
    expect(b.map((x) => x.t)).toEqual(["h", "p", "ul", "ol", "quote", "pre", "hr"]);
    expect(b[1]).toMatchObject({ t: "p", lines: [[{ t: "text" }, { t: "strong" }, { t: "text" }, { t: "em" }], [{ t: "text" }]] });
    expect(b[2]).toMatchObject({ items: [{ c: [{ v: "a" }] }, { check: true }, { check: false }] });
    expect(b[5]).toEqual({ t: "pre", v: "code <b>" });
  });

  it("leaves unmatched markers and snake_case alone", () => {
    expect(parseInline("2 * 3 = 6 and my_var_name")).toEqual([{ t: "text", v: "2 * 3 = 6 and my_var_name" }]);
    expect(parseInline("**open")).toEqual([{ t: "text", v: "**open" }]);
  });

  it("strips markup for the card preview", () => {
    expect(stripMarkdown("## Plan\n**Fix** the [login](https://x.example)\n- [ ] test")).toBe("Plan\nFix the login\n☐ test");
  });
});

describe("hostile descriptions stay cheap and never throw", () => {
  it("deep quote nesting is text past a few levels, not recursion", () => {
    const deep = ">".repeat(5000) + " x";
    expect(() => parseMarkdown(deep)).not.toThrow();
    expect(() => stripMarkdown(deep)).not.toThrow();
  });

  it("a long line of brackets parses quickly", () => {
    for (const s of ["[".repeat(20000), "[a".repeat(10000), "*".repeat(20000), "`".repeat(20000)]) {
      const t0 = performance.now();
      const out = parseInline(s);
      expect(performance.now() - t0).toBeLessThan(500);
      // The tail past the markup limit is kept as plain text.
      const flat = (ns: unknown[]): string =>
        (ns as { v?: string; c?: unknown[] }[]).map((n) => n.v ?? (n.c ? flat(n.c) : "")).join("");
      expect(flat(out).endsWith(s.slice(-1000))).toBe(true);
    }
  });
});

describe("line separators inside a line", () => {
  it.each(["# a b", "- a b", "1. a b", "> # a b", "--- ", "# ", "text\n## a b\n## ok"])(
    "%j ends and keeps its words",
    (src) => {
      const flat = JSON.stringify(parseMarkdown(src));
      for (const w of src.match(/[a-z]+/g) ?? []) expect(flat).toContain(w);
      stripMarkdown(src);
    },
  );
});
