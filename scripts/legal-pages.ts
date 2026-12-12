// Builds the legal pages (/legal/terms, /legal/privacy, …) from legal/*.md into
// public/legal/*.html, so the static assets serve them at clean URLs. Runs from
// the Vite config on every dev start and build; the output is gitignored.
//
// A page is a DRAFT while its text still has a {{PLACEHOLDER}} or a VERIFY note:
// it then carries a visible "not in effect" banner and is kept out of search
// engines. Fill the placeholders and resolve the notes (legal/README.md) and the
// banner goes away by itself, so a draft can never be published as final.
//
// The converter covers only what the texts use: headings, paragraphs, lists,
// tables, block quotes, links, bold, italics and inline code. Everything is
// escaped; links are limited to http(s), mailto and site-relative paths.

import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const PAGES: { file: string; slug: string; title: string }[] = [
  { file: "terms.md", slug: "terms", title: "Terms of Service" },
  { file: "privacy.md", slug: "privacy", title: "Privacy Policy" },
  { file: "cookies.md", slug: "cookies", title: "Cookie Policy" },
  { file: "legal-notice.md", slug: "notice", title: "Legal Notice" },
  { file: "dpa.md", slug: "dpa", title: "Data Processing Agreement" },
];

const esc = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

function safeHref(url: string): string | null {
  const u = url.trim();
  if (/^(https?:|mailto:)/i.test(u) || /^\/(?!\/)/.test(u) || u.startsWith("#")) return u;
  return null;
}

function inline(src: string): string {
  // Code spans and placeholders are set aside first, kept out of the other rules.
  const codes: string[] = [];
  let s = src.replace(/`([^`]+)`/g, (_, c: string) => {
    codes.push(`<code>${esc(c)}</code>`);
    return `\u0000${codes.length - 1}\u0000`;
  });
  s = esc(s);
  // Placeholders next, so the underscores in their names do not read as italics.
  s = s.replace(/\{\{([A-Z0-9_]+)\}\}/g, (_, name: string) => {
    codes.push(`<mark class="ph">${name}</mark>`);
    return `\u0000${codes.length - 1}\u0000`;
  });
  s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, text: string, url: string) => {
    const href = safeHref(url.replace(/&amp;/g, "&"));
    return href ? `<a href="${esc(href)}">${text}</a>` : text;
  });
  s = s.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  s = s.replace(/(^|[^\w*])_([^_]+)_(?!\w)/g, "$1<em>$2</em>");
  s = s.replace(/\bVERIFY\b/g, '<mark class="verify">VERIFY</mark>');
  return s.replace(/\u0000(\d+)\u0000/g, (_, i: string) => codes[Number(i)]);
}

function markdown(md: string): string {
  const lines = md.replace(/\r\n/g, "\n").split("\n");
  const out: string[] = [];
  let i = 0;
  const isBlank = (l: string) => l.trim() === "";
  while (i < lines.length) {
    const line = lines[i];
    if (isBlank(line)) {
      i++;
      continue;
    }
    const h = /^(#{1,4})\s+(.*)$/.exec(line);
    if (h) {
      const n = h[1].length;
      out.push(`<h${n}>${inline(h[2])}</h${n}>`);
      i++;
      continue;
    }
    if (line.startsWith("|")) {
      const rows: string[] = [];
      while (i < lines.length && lines[i].startsWith("|")) rows.push(lines[i++]);
      const cells = (r: string) => r.replace(/^\||\|$/g, "").split("|").map((c) => c.trim());
      const [head, , ...body] = rows;
      out.push(
        `<div class="table"><table><thead><tr>${cells(head).map((c) => `<th>${inline(c)}</th>`).join("")}</tr></thead><tbody>${body
          .map((r) => `<tr>${cells(r).map((c) => `<td>${inline(c)}</td>`).join("")}</tr>`)
          .join("")}</tbody></table></div>`,
      );
      continue;
    }
    if (line.startsWith(">")) {
      const buf: string[] = [];
      while (i < lines.length && lines[i].startsWith(">")) buf.push(lines[i++].replace(/^>\s?/, ""));
      const text = buf.join(" ");
      const cls = /\bVERIFY\b/.test(text) ? ' class="note"' : "";
      out.push(`<blockquote${cls}><p>${inline(text)}</p></blockquote>`);
      continue;
    }
    const li = /^(\s*)([-*]|\d+\.)\s+(.*)$/.exec(line);
    if (li) {
      const ordered = /\d/.test(li[2]);
      const items: string[] = [];
      while (i < lines.length && !isBlank(lines[i])) {
        const m = /^(\s*)([-*]|\d+\.)\s+(.*)$/.exec(lines[i]);
        if (m) items.push(m[3]);
        else items[items.length - 1] += " " + lines[i].trim(); // continuation line
        i++;
      }
      const tag = ordered ? "ol" : "ul";
      out.push(`<${tag}>${items.map((t) => `<li>${inline(t)}</li>`).join("")}</${tag}>`);
      continue;
    }
    const buf: string[] = [];
    while (
      i < lines.length &&
      !isBlank(lines[i]) &&
      !/^(#{1,4}\s|\||>|\s*([-*]|\d+\.)\s)/.test(lines[i])
    ) {
      buf.push(lines[i++].trim());
    }
    out.push(`<p>${inline(buf.join(" "))}</p>`);
  }
  return out.join("\n");
}

function page(title: string, slug: string, body: string, draft: number): string {
  const nav = PAGES.map(
    (p) => `<a href="/legal/${p.slug}"${p.slug === slug ? ' aria-current="page"' : ""}>${esc(p.title)}</a>`,
  ).join("");
  const banner = draft
    ? `<div class="draft" role="note"><strong>Draft — not in effect.</strong> This text is still being prepared and has ${draft} open item${draft === 1 ? "" : "s"} (highlighted). It does not bind you or us yet.</div>`
    : "";
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
<title>${esc(title)} — Naykit</title>
${draft ? '<meta name="robots" content="noindex, nofollow" />\n' : ""}<link rel="icon" type="image/svg+xml" href="/favicon.svg" />
<link rel="stylesheet" href="/landing/legal.css" />
</head>
<body>
<header class="top">
  <a class="brand" href="/landing/"><img src="/favicon.svg" alt="" width="26" height="26" /><span>NAYKIT</span></a>
  <a class="back" href="/landing/">&larr; back to the site</a>
</header>
<main class="doc">
${banner}
${body}
</main>
<footer class="links"><nav aria-label="Legal">${nav}</nav></footer>
</body>
</html>
`;
}

/**
 * The owner's identity (name, NIF, address, courts) is not in git: the repository is
 * public. legal/*.md keep {{OWNER_NAME}}-style placeholders; at build they are filled
 * from private/legal-identity.json (local only, never committed), e.g.
 *   { "OWNER_NAME": "...", "NIF": "...", "ADDRESS": "...", "COURTS_CITY": "..." }
 * Without the file (or a key) the placeholder stays and the page is a draft. Only
 * plain text values (no markup characters) are used.
 */
function identity(root: string): Record<string, string> {
  const file = join(root, "private", "legal-identity.json");
  if (!existsSync(file)) return {};
  const raw = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (/^[A-Z0-9_]+$/.test(k) && typeof v === "string" && v.trim() && !/[<>{}[\]*_`|#]/.test(v)) out[k] = v.trim();
  }
  return out;
}

function fill(md: string, values: Record<string, string>): string {
  return md.replace(/\{\{([A-Z0-9_]+)\}\}/g, (m, k: string) => values[k] ?? m);
}

/** Writes public/legal/<slug>.html for every legal text; returns the draft count. */
export function buildLegalPages(root: string): number {
  const values = identity(root);
  const out = join(root, "public", "legal");
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  let drafts = 0;
  const sources = new Set(readdirSync(join(root, "legal")));
  for (const p of PAGES) {
    if (!sources.has(p.file)) continue;
    const md = fill(readFileSync(join(root, "legal", p.file), "utf8"), values);
    const open = (md.match(/\{\{[A-Z0-9_]+\}\}|\bVERIFY\b/g) ?? []).length;
    if (open) drafts++;
    writeFileSync(join(out, `${p.slug}.html`), page(p.title, p.slug, markdown(md), open));
  }
  return drafts;
}
