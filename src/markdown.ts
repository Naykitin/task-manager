// A small Markdown subset for task descriptions, parsed into a plain tree (no
// HTML strings anywhere; src/Markdown.tsx turns the tree into React elements).
// Supported: # headings, paragraphs, - / * / 1. lists, - [ ] / - [x] task
// items, > quotes, ``` code blocks, --- rules; inline **bold**, *italic*,
// _italic_, ~~strike~~, `code`, [text](url) and bare http(s) links. Links are
// kept only for http(s) and mailto (CLAUDE.md); anything else stays text.

export type Inline =
  | { t: "text"; v: string }
  | { t: "code"; v: string }
  | { t: "strong" | "em" | "del"; c: Inline[] }
  | { t: "link"; href: string; c: Inline[] };

export type Block =
  | { t: "h"; level: 1 | 2 | 3; c: Inline[] }
  | { t: "p"; lines: Inline[][] }
  | { t: "ul" | "ol"; items: { check?: boolean; c: Inline[] }[] }
  | { t: "quote"; c: Block[] }
  | { t: "pre"; v: string }
  | { t: "hr" };

/** A link target we render as a link, or null (then the text stays plain). */
export function safeHref(url: string): string | null {
  const u = url.trim();
  if (/^https?:\/\/[^\s<>"]+$/i.test(u)) return u;
  if (/^mailto:[^\s<>"]+$/i.test(u)) return u;
  return null;
}

const BULLET = /^\s*[-*+]\s+(.*)$/;
const NUMBER = /^\s*\d{1,3}[.)]\s+(.*)$/;
const CHECK = /^\[( |x|X)\]\s+(.*)$/;

/**
 * Limits that keep any description cheap to render (it may come from another member, an
 * agent or an import): quotes nest at most MAX_QUOTE_DEPTH levels (deeper `>` stay text,
 * no recursion), and only the first MAX_INLINE_CHARS of a line get inline markup (the
 * rest is plain text), so the inline scan cannot go quadratic on a 20,000-character line.
 */
const MAX_QUOTE_DEPTH = 8;
const MAX_INLINE_CHARS = 2000;

export function parseMarkdown(src: string, depth = 0): Block[] {
  const lines = src.replace(/\r\n?/g, "\n").split("\n");
  const out: Block[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i++;
      continue;
    }
    // ``` code block (to the closing fence or the end)
    if (/^\s*```/.test(line)) {
      const body: string[] = [];
      i++;
      while (i < lines.length && !/^\s*```/.test(lines[i])) body.push(lines[i++]);
      i++; // closing fence
      out.push({ t: "pre", v: body.join("\n") });
      continue;
    }
    const h = /^(#{1,3})\s+(.*)$/.exec(line);
    if (h) {
      out.push({ t: "h", level: h[1].length as 1 | 2 | 3, c: parseInline(h[2].trim()) });
      i++;
      continue;
    }
    if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
      out.push({ t: "hr" });
      i++;
      continue;
    }
    if (/^\s*>/.test(line) && depth < MAX_QUOTE_DEPTH) {
      const body: string[] = [];
      while (i < lines.length && /^\s*>/.test(lines[i])) body.push(lines[i++].replace(/^\s*>\s?/, ""));
      out.push({ t: "quote", c: parseMarkdown(body.join("\n"), depth + 1) });
      continue;
    }
    const kind = BULLET.test(line) ? "ul" : NUMBER.test(line) ? "ol" : null;
    if (kind) {
      const re = kind === "ul" ? BULLET : NUMBER;
      const items: { check?: boolean; c: Inline[] }[] = [];
      while (i < lines.length && re.test(lines[i])) {
        const text = re.exec(lines[i])![1];
        const check = kind === "ul" ? CHECK.exec(text) : null;
        items.push(check ? { check: check[1] !== " ", c: parseInline(check[2]) } : { c: parseInline(text) });
        i++;
      }
      out.push({ t: kind, items });
      continue;
    }
    // Paragraph: consecutive plain lines, each kept as its own line.
    // The first line is always taken: a line that looks like a heading here but was not one
    // above (U+2028 inside: `.` does not match it) would otherwise repeat for ever.
    const para: Inline[][] = [parseInline(line)];
    i++;
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^\s*```/.test(lines[i]) &&
      !/^#{1,3}\s/.test(lines[i]) &&
      !(/^\s*>/.test(lines[i]) && depth < MAX_QUOTE_DEPTH) &&
      !BULLET.test(lines[i]) &&
      !NUMBER.test(lines[i]) &&
      !/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(lines[i])
    ) {
      para.push(parseInline(lines[i]));
      i++;
    }
    out.push({ t: "p", lines: para });
  }
  return out;
}

/** Inline markup. Unmatched markers stay as text, so nothing is ever lost. */
export function parseInline(full: string): Inline[] {
  // Markup only in the first MAX_INLINE_CHARS; the rest stays plain text (appended below).
  const s = full.slice(0, MAX_INLINE_CHARS);
  const out: Inline[] = [];
  let text = "";
  const flush = () => {
    if (text) out.push({ t: "text", v: text });
    text = "";
  };
  let i = 0;
  while (i < s.length) {
    const rest = s.slice(i);
    let m: RegExpExecArray | null;
    if ((m = /^`([^`]+)`/.exec(rest))) {
      flush();
      out.push({ t: "code", v: m[1] });
      i += m[0].length;
    } else if ((m = /^\[([^\]]+)\]\(([^)\s]+)\)/.exec(rest))) {
      const href = safeHref(m[2]);
      if (href) {
        flush();
        out.push({ t: "link", href, c: parseInline(m[1]) });
      } else text += m[1]; // unsafe target: keep the words, drop the link
      i += m[0].length;
    } else if ((m = /^https?:\/\/[^\s<>()"]+[^\s<>()".,;:!?'"]/i.exec(rest)) && !/[\w/]$/.test(text)) {
      flush();
      out.push({ t: "link", href: m[0], c: [{ t: "text", v: m[0] }] });
      i += m[0].length;
    } else if ((m = /^\*\*(?=\S)([\s\S]*?\S)\*\*/.exec(rest)) || (m = /^__(?=\S)([\s\S]*?\S)__/.exec(rest))) {
      flush();
      out.push({ t: "strong", c: parseInline(m[1]) });
      i += m[0].length;
    } else if ((m = /^~~(?=\S)([\s\S]*?\S)~~/.exec(rest))) {
      flush();
      out.push({ t: "del", c: parseInline(m[1]) });
      i += m[0].length;
    } else if (
      ((m = /^\*(?=\S)([^*]*?\S)\*/.exec(rest)) || (m = /^_(?=\S)([^_]*?\S)_(?![\w])/.exec(rest))) &&
      !/\w$/.test(text)
    ) {
      flush();
      out.push({ t: "em", c: parseInline(m[1]) });
      i += m[0].length;
    } else {
      text += s[i];
      i++;
    }
  }
  text += full.slice(MAX_INLINE_CHARS);
  flush();
  return out;
}

function inlineText(c: Inline[]): string {
  return c.map((n) => (n.t === "text" || n.t === "code" ? n.v : inlineText(n.c))).join("");
}

/** Plain text for the card preview: markup removed, one line per block. */
export function stripMarkdown(src: string): string {
  const blocks = parseMarkdown(src);
  const lines: string[] = [];
  const walk = (bs: Block[]) => {
    for (const b of bs) {
      if (b.t === "h") lines.push(inlineText(b.c));
      else if (b.t === "p") lines.push(b.lines.map(inlineText).join(" "));
      else if (b.t === "ul" || b.t === "ol")
        for (const it of b.items) lines.push(`${it.check === undefined ? "•" : it.check ? "☑" : "☐"} ${inlineText(it.c)}`);
      else if (b.t === "quote") walk(b.c);
      else if (b.t === "pre") lines.push(b.v);
    }
  };
  walk(blocks);
  return lines.join("\n");
}
