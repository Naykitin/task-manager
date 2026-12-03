import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { cloudflare } from "@cloudflare/vite-plugin";
import type { Plugin } from "vite";
import { buildLegalPages } from "./scripts/legal-pages.ts";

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

const { version } = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8")) as {
  version: string;
};

export default defineConfig({
  plugins: [legalPages(), react(), cloudflare()],
  // App version for error reports (Sentry release), in the client and the Worker.
  define: { __APP_VERSION__: JSON.stringify(version) },
});
