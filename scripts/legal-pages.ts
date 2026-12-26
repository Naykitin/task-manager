// Builds the legal pages (/legal/terms, /legal/privacy, …) from legal/*.md into
// public/legal/*.html, and their Spanish versions (/legal/es/terms, …) from
// legal/es/*.md, so the static assets serve them at clean URLs. Runs from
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

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

type Lang = "en" | "es";
const PAGES: { file: string; slug: string; title: Record<Lang, string> }[] = [
  { file: "terms.md", slug: "terms", title: { en: "Terms of Service", es: "Condiciones del servicio" } },
  { file: "privacy.md", slug: "privacy", title: { en: "Privacy Policy", es: "Política de privacidad" } },
  { file: "cookies.md", slug: "cookies", title: { en: "Cookie Policy", es: "Política de cookies" } },
  { file: "legal-notice.md", slug: "notice", title: { en: "Legal Notice", es: "Aviso legal" } },
  { file: "dpa.md", slug: "dpa", title: { en: "Data Processing Agreement", es: "Contrato de encargo de tratamiento" } },
];
const PATH: Record<Lang, string> = { en: "/legal/", es: "/legal/es/" };
const WORDS: Record<Lang, { back: string; legal: string; other: string; draft: (n: number) => string }> = {
  en: {
    back: "back to the site",
    legal: "Legal",
    other: "Español",
    draft: (n) =>
      `<strong>Draft — not in effect.</strong> This text is still being prepared and has ${n} open item${n === 1 ? "" : "s"} (highlighted). It does not bind you or us yet.`,
  },
  es: {
    back: "volver al sitio",
    legal: "Textos legales",
    other: "English",
    draft: (n) =>
      `<strong>Borrador, no está en vigor.</strong> Este texto aún se está preparando y tiene ${n} ${n === 1 ? "punto pendiente" : "puntos pendientes"} (resaltados). Todavía no obliga a nadie.`,
  },
};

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

function page(lang: Lang, title: string, slug: string, body: string, draft: number): string {
  const w = WORDS[lang];
  const other: Lang = lang === "en" ? "es" : "en";
  const nav = PAGES.map(
    (p) => `<a href="${PATH[lang]}${p.slug}"${p.slug === slug ? ' aria-current="page"' : ""}>${esc(p.title[lang])}</a>`,
  ).join("");
  const banner = draft ? `<div class="draft" role="note">${w.draft(draft)}</div>` : "";
  return `<!doctype html>
<html lang="${lang}">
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
  <nav class="top__links">
    <a class="back" href="${PATH[other]}${slug}" lang="${other}" hreflang="${other}">${w.other}</a>
    <a class="back" href="/landing/">&larr; ${w.back}</a>
  </nav>
</header>
<main class="doc">
${banner}
${body}
</main>
<footer class="links"><nav aria-label="${w.legal}">${nav}</nav></footer>
</body>
</html>
`;
}

/**
 * The owner's identity (name, NIF, address, courts) is not in git: the repository is
 * public. legal/*.md keep {{OWNER_NAME}}-style placeholders; at build they are filled
 * from private/legal-identity.json (local only, never committed), e.g.
 *   { "OWNER_NAME": "...", "NIF": "...", "ADDRESS": "...", "COURTS_CITY": "...", "EFFECTIVE_DATE": "2027-01-15" }
 * EFFECTIVE_DATE (YYYY-MM-DD, the same as TERMS_VERSION) is written out in each language.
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

function fill(md: string, values: Record<string, string>, lang: Lang): string {
  return md.replace(/\{\{([A-Z0-9_]+)\}\}/g, (m, k: string) => {
    const v = values[k];
    if (v === undefined || k !== "EFFECTIVE_DATE") return v ?? m;
    const day = /^\d{4}-\d{2}-\d{2}$/.test(v) ? new Date(`${v}T00:00:00Z`) : null;
    if (!day || Number.isNaN(day.getTime()) || day.toISOString().slice(0, 10) !== v) return m; // no such date: stays a draft
    return day.toLocaleDateString(lang === "es" ? "es-ES" : "en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
  });
}

/**
 * The landing's contact form must name the controller next to the form (LOPDGDD art. 11.2):
 * "Naykit" in the source, the owner's name in a build that knows it.
 */
export function nameController(html: string, root: string): string {
  const name = identity(root).OWNER_NAME;
  return name ? html.replace(/(<span data-controller>)[^<]*(<\/span>)/, (_, a: string, b: string) => a + esc(name) + b) : html;
}

/** Writes public/legal/<slug>.html and public/legal/es/<slug>.html for every legal text; returns the draft count. */
export function buildLegalPages(root: string): number {
  const values = identity(root);
  const out = join(root, "public", "legal");
  rmSync(out, { recursive: true, force: true });
  mkdirSync(join(out, "es"), { recursive: true });
  let drafts = 0;
  // An open note in one language keeps both versions of that text drafts.
  const notes = (p: { file: string }) =>
    Math.max(...["", "es"].map((sub) => (readFileSync(join(root, "legal", sub, p.file), "utf8").match(/\bVERIFY\b/g) ?? []).length));
  // The two languages say the same: a section or table row in only one of them is a mistake.
  for (const p of PAGES) {
    const [en, es] = ["", "es"].map((sub) => (readFileSync(join(root, "legal", sub, p.file), "utf8").match(/^(#+ |\||\s*- )/gm) ?? []).length);
    if (en !== es) throw new Error(`legal/${p.file} and legal/es/${p.file} differ: ${en} and ${es} headings, rows and list items`);
  }
  for (const lang of ["en", "es"] as const) {
    const sub = lang === "en" ? "" : lang;
    for (const p of PAGES) {
      const md = fill(readFileSync(join(root, "legal", sub, p.file), "utf8"), values, lang);
      const open = (md.match(/\{\{[A-Z0-9_]+\}\}/g) ?? []).length + notes(p);
      if (open) drafts++;
      writeFileSync(join(out, sub, `${p.slug}.html`), page(lang, p.title[lang], p.slug, markdown(md), open));
    }
  }
  return drafts;
}
