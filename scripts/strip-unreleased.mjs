// Run by `npm run deploy` (production) between the build and the upload:
// drops what is not public yet from the built static files. The landing and
// the legal drafts stay on staging and in local preview until the launch on
// naykit.com; then delete this script and its call in package.json.
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";

const out = join(import.meta.dirname, "..", "dist", "client");
if (!existsSync(out)) {
  console.error("strip-unreleased: dist/client not found; run vite build first");
  process.exit(1);
}
for (const dir of ["landing", "legal"]) {
  rmSync(join(out, dir), { recursive: true, force: true });
  console.log(`strip-unreleased: removed dist/client/${dir}`);
}
// The client link page, while CLIENT_LINKS is off in production (legal register item 12):
// remove this line when the flag goes on there.
rmSync(join(out, "share.html"), { force: true });
console.log("strip-unreleased: removed dist/client/share.html");
