import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";
import { cloudflare } from "@cloudflare/vite-plugin";
import type { Plugin } from "vite";
import { buildLegalPages, nameController } from "./scripts/legal-pages.ts";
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
        if (/[\\/]legal[\\/](es[\\/])?[^\\/]+\.md$/.test(file)) buildLegalPages(root);
      });
    },
  };
}

/** Minifies the landing's hand-written CSS and JS in the build output only (the
    sources in public/landing stay readable) and names the owner under its contact form. */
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
      const index = join(dir, "index.html");
      writeFileSync(index, nameController(readFileSync(index, "utf8"), fileURLToPath(new URL(".", import.meta.url))));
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

/** Dev server: /share is the client page (share.html), as Workers assets serve it in production. */
function sharePage(): Plugin {
  return {
    name: "share-page",
    configureServer(server) {
      server.middlewares.use((req, _res, next) => {
        if (req.url === "/share" || req.url?.startsWith("/share?")) req.url = "/share.html";
        next();
      });
    },
  };
}

const { version } = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8")) as {
  version: string;
};

export default defineConfig(({ mode }) => ({
  plugins: [legalPages(), minifyLanding(), sharePage(), react(), cloudflare()],
  // Two pages: the app, and the public client page (no sign-in, its own small bundle).
  // Client environment only: the Worker build has its own entry.
  environments: {
    client: {
      build: {
        rollupOptions: {
          input: {
            main: fileURLToPath(new URL("./index.html", import.meta.url)),
            share: fileURLToPath(new URL("./share.html", import.meta.url)),
          },
        },
      },
    },
  },
  // The dev server never hands out local-only files (the first line is Vite's own list).
  server: {
    fs: {
      deny: [
        ".env", ".env.*", "*.{crt,pem}", "**/.git/**",
        ".dev.vars", ".dev.vars.*", "*.sql", "**/private/**", "**/.wrangler/**", "**/.claude/**",
      ],
    },
  },
  define: {
    // App version for error reports (Sentry release), in the client and the Worker.
    __APP_VERSION__: JSON.stringify(version),
    // The browser DSN the client is built with, for the Worker's error tunnel
    // (worker/routes/monitoring.ts): it accepts reports for this DSN only. Empty: off.
    __BROWSER_SENTRY_DSN__: JSON.stringify(
      loadEnv(mode, fileURLToPath(new URL(".", import.meta.url)), "VITE_").VITE_SENTRY_DSN ?? "",
    ),
  },
}));
