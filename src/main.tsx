import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { AuthProvider } from "./auth.tsx";
import { App } from "./App.tsx";
import "./index.css";
import { initTheme } from "./theme.ts";
import { initPwaViewport } from "./pwaViewport.ts";

initTheme();
initPwaViewport();

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <AuthProvider>
      <App />
    </AuthProvider>
  </StrictMode>,
);
