import type { Env } from "../env.ts";
import { HttpError } from "../util.ts";

// Encrypts small secrets (user-supplied API keys) before they reach D1.
// AES-256-GCM; the key is derived from a Worker secret, and the user id is bound as
// additional authenticated data so a ciphertext copied to another user's row will not
// decrypt.
//
// Key rotation: SETTINGS_ENCRYPTION_KEY is the current secret; during a rotation the old
// one goes in SETTINGS_ENCRYPTION_KEY_PREVIOUS. Every value names the key it was made
// with, decryption tries that key, and a value made with the previous key is re-encrypted
// with the current one when it is next used (needsReencrypt). Once every saved value was
// used, or after a while, the previous secret is removed.
//
// Stored formats:
//   v2.<key id>.<iv base64>.<ciphertext base64>   key id = first 8 hex of sha256("kid:" + secret)
//   v1.<iv base64>.<ciphertext base64>            before key ids (tried with every key)

const enc = new TextEncoder();
const dec = new TextDecoder();

function b64(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

function unb64(s: string): Uint8Array {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

const usable = (s: string | undefined): s is string => typeof s === "string" && s.length >= 16;

export function encryptionAvailable(env: Env): boolean {
  return usable(env.SETTINGS_ENCRYPTION_KEY);
}

interface Key {
  id: string;
  key: CryptoKey;
  current: boolean;
}

async function deriveKey(secret: string, current: boolean): Promise<Key> {
  const raw = await crypto.subtle.digest("SHA-256", enc.encode(secret));
  const kid = new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(`kid:${secret}`)));
  return {
    id: [...kid.slice(0, 4)].map((b) => b.toString(16).padStart(2, "0")).join(""),
    key: await crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]),
    current,
  };
}

/** The current key first, then the previous one during a rotation. */
async function keys(env: Env): Promise<Key[]> {
  const out: Key[] = [];
  if (usable(env.SETTINGS_ENCRYPTION_KEY)) out.push(await deriveKey(env.SETTINGS_ENCRYPTION_KEY, true));
  if (usable(env.SETTINGS_ENCRYPTION_KEY_PREVIOUS)) out.push(await deriveKey(env.SETTINGS_ENCRYPTION_KEY_PREVIOUS, false));
  return out;
}

export async function encryptSecret(env: Env, aad: string, plain: string): Promise<string> {
  const current = (await keys(env)).find((k) => k.current);
  if (!current) {
    throw new HttpError(
      503,
      "Saving API keys is not enabled on this server: set the SETTINGS_ENCRYPTION_KEY secret first.",
    );
  }
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: enc.encode(aad) },
    current.key,
    enc.encode(plain),
  );
  return `v2.${current.id}.${b64(iv)}.${b64(new Uint8Array(ct))}`;
}

/**
 * The plain text and whether it should be stored again with the current key (it was made
 * with the previous key, or in the old v1 format). Null if the value is malformed, was
 * encrypted for someone else, or no configured key opens it.
 */
export async function openSecret(
  env: Env,
  aad: string,
  stored: string,
): Promise<{ plain: string; needsReencrypt: boolean } | null> {
  const parts = stored.split(".");
  let candidates: Key[];
  let ivB64: string | undefined;
  let ctB64: string | undefined;
  const all = await keys(env);
  if (parts[0] === "v2" && parts.length === 4) {
    candidates = all.filter((k) => k.id === parts[1]);
    [, , ivB64, ctB64] = parts;
  } else if (parts[0] === "v1" && parts.length === 3) {
    candidates = all;
    [, ivB64, ctB64] = parts;
  } else {
    return null;
  }
  if (!ivB64 || !ctB64) return null;
  for (const k of candidates) {
    try {
      const pt = await crypto.subtle.decrypt(
        { name: "AES-GCM", iv: unb64(ivB64), additionalData: enc.encode(aad) },
        k.key,
        unb64(ctB64),
      );
      return { plain: dec.decode(pt), needsReencrypt: parts[0] === "v1" || !k.current };
    } catch {
      // not this key
    }
  }
  return null;
}

/** Returns null if the value is malformed, was encrypted for someone else, or the secret changed. */
export async function decryptSecret(env: Env, aad: string, stored: string): Promise<string | null> {
  return (await openSecret(env, aad, stored))?.plain ?? null;
}
