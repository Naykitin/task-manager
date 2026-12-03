import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { cloudflare } from "@cloudflare/vite-plugin";
import type { Plugin } from "vite";
import { buildLegalPages } from "./scripts/legal-pages.ts";
import { transform } from "esbuild";
import { readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** legal/*.md -> public/legal/*.html before the public folder is served or copied. */
function legalPages(): Plugin {
  const root = fileURLToPath(new URL(".", import.meta.url));
  return {
    name: "legal-pages",
    configResolved() {
      buildLegalPages(root);
    },
    configureServer(server) {
      server.watcher.add("legal");
      server.watcher.on("change", (file) => {
        if (/[\\/]legal[\\/][^\\/]+\.md$/.test(file)) buildLegalPages(root);
      });
    },
  };
}

/** Minifies the landing's hand-written CSS and JS in the build output only;
    the sources in public/landing stay readable. */
function minifyLanding(): Plugin {
  let outDir = "";
  return {
    name: "minify-landing",
    apply: "build",
    configResolved(c) {
      outDir = c.environments?.client?.build?.outDir ?? c.build.outDir;
    },
    async closeBundle() {
      const dir = join(outDir, "landing");
      let files: string[];
      try {
        files = readdirSync(dir);
      } catch {
        return; // not the client build
      }
      for (const f of files) {
        const loader = f.endsWith(".css") ? "css" : f.endsWith(".js") ? "js" : null;
        if (!loader) continue;
        const path = join(dir, f);
        const { code } = await transform(readFileSync(path, "utf8"), { loader, minify: true, format: loader === "js" ? "esm" : undefined, target: "es2020" });
        writeFileSync(path, code);
      }
    },
  };
}

const { version } = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8")) as {
  version: string;
};

export default defineConfig({
  plugins: [legalPages(), minifyLanding(), react(), cloudflare()],
  // App version for error reports (Sentry release), in the client and the Worker.
  define: { __APP_VERSION__: JSON.stringify(version) },
});
