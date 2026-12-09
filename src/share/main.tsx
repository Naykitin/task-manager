// The public client page (share.html): no sign-in, no cookie, no service worker, no
// error reporting, nothing from other sites. It reads the link from the URL fragment
// (never sent to a server by the browser) and posts it to /api/share.
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../index.css";
import { applyTheme } from "../theme.ts";
import { SharePage } from "./SharePage.tsx";

// The client's own system setting: this page is not the app, it keeps no preferences.
applyTheme("system");
window.matchMedia("(prefers-color-scheme: light)").addEventListener("change", () => applyTheme("system"));

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <SharePage />
  </StrictMode>,
);
