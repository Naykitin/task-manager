// The pay page comes back to /settings/plan?paid=1. App.tsx cleans the address bar on
// load, and Settings is a lazy chunk, so the flag is read here first (App imports this).
export const justPaid = location.pathname.startsWith("/settings/plan") && new URLSearchParams(location.search).get("paid") === "1";
