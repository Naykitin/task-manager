// The operator CLI (scripts/admin) runs under plain Node and reuses Worker code
// (routes/members.ts, routes/accountData.ts). The tests run inside workerd, so they
// cannot see a module that only loads there ("cloudflare:workers"): this check can.
try {
  await import("./admin/queries.ts");
  console.log("admin CLI modules load under Node");
} catch (e) {
  console.error("admin CLI modules do not load under Node:", e.code ?? "", e.message);
  process.exit(1);
}
