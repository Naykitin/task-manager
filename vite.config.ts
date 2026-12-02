import { readFileSync } from "node:fs";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { cloudflare } from "@cloudflare/vite-plugin";

const { version } = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8")) as {
  version: string;
};

export default defineConfig({
  plugins: [react(), cloudflare()],
  // App version for error reports (Sentry release), in the client and the Worker.
  define: { __APP_VERSION__: JSON.stringify(version) },
});
