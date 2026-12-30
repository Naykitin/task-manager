// Run by `npm run deploy` (production) between the build and the upload:
// drops what is not public yet from the built static files. The landing and
// the legal drafts stay on staging and in local preview until they go public
// on naykit.com: that is the deploy that sets SITE_HOST in wrangler.jsonc vars
// (worker/hosts.ts), and from then on this script keeps them. Without SITE_HOST
// the Worker never serves them on a public host anyway.
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

const dist = join(import.meta.dirname, "..", "dist");
const out = join(dist, "client");
if (!existsSync(out)) {
  console.error("strip-unreleased: dist/client not found; run vite build first");
  process.exit(1);
}
// The Vite plugin writes the resolved Worker config (vars of the built
// environment, no comments) next to the Worker bundle.
const configFile = join(dist, "task_manager", "wrangler.json");
if (!existsSync(configFile)) {
  console.error(`strip-unreleased: ${configFile} not found; run vite build first`);
  process.exit(1);
}
const vars = JSON.parse(readFileSync(configFile, "utf8")).vars ?? {};
const sitePublic = typeof vars.SITE_HOST === "string" && vars.SITE_HOST.trim() !== "" &&
  typeof vars.APP_HOST === "string" && vars.APP_HOST.trim() !== "";
if (sitePublic) {
  // Publishing the legal texts is gated by private/legal-review-register.md (a lawyer
  // or gestor verifies them first, or the owner decides to publish). The least this script
  // can check, in both languages: no {{placeholder}} and no open VERIFY note left
  // (scripts/legal-pages.ts marks them with class="ph" and class="verify").
  const legal = join(out, "legal");
  const pages = ["terms", "privacy", "cookies", "notice", "dpa"].flatMap((p) => [`${p}.html`, `es/${p}.html`]);
  const unfinished = pages.filter((f) => !existsSync(join(legal, f)) || /class="(ph|verify|draft)"/.test(readFileSync(join(legal, f), "utf8")));
  if (unfinished.length) {
    console.error(`strip-unreleased: SITE_HOST is set but the legal pages are not final: ${unfinished.join(", ")}`);
    console.error("strip-unreleased: fill legal/*.md and get them verified (legal register) before publishing the site");
    process.exit(1);
  }
  console.log(`strip-unreleased: SITE_HOST=${vars.SITE_HOST}, keeping the landing and legal pages`);
} else {
  for (const dir of ["landing", "legal"]) {
    rmSync(join(out, dir), { recursive: true, force: true });
    console.log(`strip-unreleased: removed dist/client/${dir}`);
  }
}
// The pay page, until Paddle is set up in production (legal register item 3). Not tied to
// BILLING: with sales closed, existing subscribers still pay overdue invoices there.
if (!vars.PADDLE_ENV) {
  rmSync(join(out, "pay.html"), { force: true });
  console.log("strip-unreleased: removed dist/client/pay.html");
}
// The client link page, while CLIENT_LINKS is off in production (legal register item 12):
// remove this line when the flag goes on there.
rmSync(join(out, "share.html"), { force: true });
console.log("strip-unreleased: removed dist/client/share.html");
