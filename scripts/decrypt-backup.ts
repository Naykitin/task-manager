// Decrypts a backup downloaded from R2 (d1/<date>.sql.gz.enc) into a .sql.gz file:
//   BACKUP_ENCRYPTION_KEY=... npm run backup:decrypt -- restore.sql.gz.enc restore.sql.gz
// The key comes from the environment, never from the command line (shell history).
import { readFileSync, writeFileSync } from "node:fs";
import { decryptBackup } from "../worker/lib/backupCrypto.ts";

const [input, output] = process.argv.slice(2);
const secret = process.env.BACKUP_ENCRYPTION_KEY;
if (!input || !output) {
  console.error("Usage: npm run backup:decrypt -- <in.sql.gz.enc> <out.sql.gz>  (BACKUP_ENCRYPTION_KEY in the environment)");
  process.exit(2);
}
if (!secret) {
  console.error("Set BACKUP_ENCRYPTION_KEY in the environment first.");
  process.exit(2);
}
try {
  const plain = await decryptBackup(secret, new Uint8Array(readFileSync(input)));
  // Owner-only, and never over an existing file: it is a plain-text dump of the database.
  writeFileSync(output, new Uint8Array(plain), { mode: 0o600, flag: "wx" });
  console.log(`Decrypted to ${output}; next: gzip -d ${output}`);
} catch (e) {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
}
