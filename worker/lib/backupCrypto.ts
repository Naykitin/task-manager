// Encryption of database backups (AES-256-GCM), shared by the Worker (lib/backup.ts) and
// the decrypt script (scripts/decrypt-backup.ts, plain Node). No Cloudflare-only imports.
//
// File layout: "NKB1" (4 bytes) | key id (4 bytes) | IV (12 bytes) | ciphertext+tag.
// The key is SHA-256 of BACKUP_ENCRYPTION_KEY; the key id (first 4 bytes of
// SHA-256("kid:" + secret)) tells which secret a file needs. Losing the secret means the
// backups cannot be read: keep it in a password manager, apart from the Cloudflare account.

const MAGIC = new TextEncoder().encode("NKB1");
const AAD = new TextEncoder().encode("naykit-d1-backup");
export const MIN_BACKUP_KEY_LENGTH = 32;

async function material(secret: string): Promise<{ key: CryptoKey; kid: Uint8Array }> {
  if (secret.length < MIN_BACKUP_KEY_LENGTH) {
    throw new Error(`BACKUP_ENCRYPTION_KEY must be at least ${MIN_BACKUP_KEY_LENGTH} characters`);
  }
  const enc = new TextEncoder();
  const raw = await crypto.subtle.digest("SHA-256", enc.encode(secret));
  const kid = new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(`kid:${secret}`))).slice(0, 4);
  const key = await crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
  return { key, kid };
}

export async function encryptBackup(secret: string, data: ArrayBuffer): Promise<Uint8Array> {
  const { key, kid } = await material(secret);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: AAD }, key, data));
  const out = new Uint8Array(4 + 4 + 12 + ct.length);
  out.set(MAGIC, 0);
  out.set(kid, 4);
  out.set(iv, 8);
  out.set(ct, 20);
  return out;
}

export async function decryptBackup(secret: string, file: Uint8Array): Promise<ArrayBuffer> {
  if (file.length < 20 + 16 || !MAGIC.every((b, i) => file[i] === b)) {
    throw new Error("Not an encrypted backup (missing NKB1 header)");
  }
  const { key, kid } = await material(secret);
  if (!kid.every((b, i) => file[4 + i] === b)) {
    throw new Error("This backup was encrypted with a different BACKUP_ENCRYPTION_KEY");
  }
  try {
    return await crypto.subtle.decrypt({ name: "AES-GCM", iv: file.slice(8, 20), additionalData: AAD }, key, file.slice(20));
  } catch {
    throw new Error("The backup is damaged or was changed (authentication failed)");
  }
}
