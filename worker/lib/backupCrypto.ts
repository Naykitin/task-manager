// Encryption of database backups (AES-256-GCM), shared by the Worker (lib/backup.ts) and
// the decrypt script (scripts/decrypt-backup.ts, plain Node). No Cloudflare-only imports.
//
// File layout: "NKB1" (4 bytes) | key id (4 bytes) | IV (12 bytes) | ciphertext+tag.
// The AES key and the key id come from BACKUP_ENCRYPTION_KEY through HKDF-SHA-256 with
// their own `info` labels (never the same key as another feature, even if the operator
// reused a secret); the key id tells which secret a file needs. The 20-byte header is the
// additional authenticated data, so a changed header fails like a changed body. Losing the secret means the
// backups cannot be read: keep it in a password manager, apart from the Cloudflare account.

const MAGIC = new TextEncoder().encode("NKB1");
export const MIN_BACKUP_KEY_LENGTH = 32;

async function material(secret: string): Promise<{ key: CryptoKey; kid: Uint8Array }> {
  if (secret.length < MIN_BACKUP_KEY_LENGTH) {
    throw new Error(`BACKUP_ENCRYPTION_KEY must be at least ${MIN_BACKUP_KEY_LENGTH} characters`);
  }
  const enc = new TextEncoder();
  const ikm = await crypto.subtle.importKey("raw", enc.encode(secret), "HKDF", false, ["deriveKey", "deriveBits"]);
  const hkdf = (info: string) => ({ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(32), info: enc.encode(info) });
  const key = await crypto.subtle.deriveKey(hkdf("naykit-d1-backup-v1 key"), ikm, { name: "AES-GCM", length: 256 }, false, [
    "encrypt",
    "decrypt",
  ]);
  const kid = new Uint8Array(await crypto.subtle.deriveBits(hkdf("naykit-d1-backup-v1 key id"), ikm, 32));
  return { key, kid };
}

export async function encryptBackup(secret: string, data: ArrayBuffer): Promise<Uint8Array> {
  const { key, kid } = await material(secret);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const header = new Uint8Array(20);
  header.set(MAGIC, 0);
  header.set(kid, 4);
  header.set(iv, 8);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: header }, key, data));
  const out = new Uint8Array(20 + ct.length);
  out.set(header, 0);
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
    return await crypto.subtle.decrypt({ name: "AES-GCM", iv: file.slice(8, 20), additionalData: file.slice(0, 20) }, key, file.slice(20));
  } catch {
    throw new Error("The backup is damaged or was changed (authentication failed)");
  }
}
