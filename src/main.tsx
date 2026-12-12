import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { AuthProvider } from "./auth.tsx";
import { App } from "./App.tsx";
import "./index.css";
import "./install.ts"; // catch beforeinstallprompt before any menu opens
import { initTheme } from "./theme.ts";
import { initMonitoring } from "./monitoring.ts";

initTheme();
initMonitoring();

// PWA service worker. Registered here, not inline in index.html: the CSP
// (public/_headers) allows no inline scripts.
if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("/sw.js").catch(() => {});
  });
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <AuthProvider>
      <App />
    </AuthProvider>
  </StrictMode>,
);
