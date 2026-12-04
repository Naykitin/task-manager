// Saved Anthropic keys survive a rotation of SETTINGS_ENCRYPTION_KEY: values name their key,
// the previous secret still opens them, and they move to the current key when next used.
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { encryptSecret, openSecret } from "../worker/lib/secretbox.ts";
import { resolveAnthropicKey } from "../worker/routes/settings.ts";
import { register } from "./helpers.ts";

const OLD = "old-settings-key-0123456789abcdef";
const NEW = "new-settings-key-fedcba9876543210";
const withKeys = (current?: string, previous?: string) =>
  ({ ...env, SETTINGS_ENCRYPTION_KEY: current, SETTINGS_ENCRYPTION_KEY_PREVIOUS: previous }) as never;

/** The v1 format written before key ids existed. */
async function legacyV1(secret: string, aad: string, plain: string): Promise<string> {
  const raw = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret));
  const key = await crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt"]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: new TextEncoder().encode(aad) }, key, new TextEncoder().encode(plain)));
  const b64 = (b: Uint8Array) => btoa(String.fromCharCode(...b));
  return `v1.${b64(iv)}.${b64(ct)}`;
}

describe("secretbox", () => {
  it("round-trips with the current key and needs nothing more", async () => {
    const stored = await encryptSecret(withKeys(NEW), "u1", "secret");
    expect(stored.startsWith("v2.")).toBe(true);
    expect(await openSecret(withKeys(NEW), "u1", stored)).toEqual({ plain: "secret", needsReencrypt: false });
    expect(await openSecret(withKeys(NEW), "someone-else", stored)).toBeNull();
  });

  it("opens a value of the previous key during a rotation, and asks to re-encrypt it", async () => {
    const stored = await encryptSecret(withKeys(OLD), "u1", "secret");
    expect(await openSecret(withKeys(NEW, OLD), "u1", stored)).toEqual({ plain: "secret", needsReencrypt: true });
    expect(await openSecret(withKeys(NEW), "u1", stored)).toBeNull(); // previous key removed too early
  });

  it("still opens the old v1 format, and asks to re-encrypt it", async () => {
    const stored = await legacyV1(OLD, "u1", "secret");
    expect(await openSecret(withKeys(OLD), "u1", stored)).toEqual({ plain: "secret", needsReencrypt: true });
    expect(await openSecret(withKeys(NEW, OLD), "u1", stored)).toEqual({ plain: "secret", needsReencrypt: true });
  });

  it("moves a saved Anthropic key to the current secret when it is used", async () => {
    const me = await register("secretbox-rotate@example.test");
    const stored = await encryptSecret(withKeys(OLD), me.id, "sk-ant-test-rotation-0000");
    await env.DB.prepare("INSERT INTO user_settings (user_id, anthropic_key_enc, anthropic_key_last4) VALUES (?, ?, '0000') ON CONFLICT(user_id) DO UPDATE SET anthropic_key_enc = excluded.anthropic_key_enc")
      .bind(me.id, stored)
      .run();

    const during = withKeys(NEW, OLD);
    expect((await resolveAnthropicKey(during, me.id))?.key).toBe("sk-ant-test-rotation-0000");
    const row = await env.DB.prepare("SELECT anthropic_key_enc FROM user_settings WHERE user_id = ?").bind(me.id).first<{ anthropic_key_enc: string }>();
    expect(row!.anthropic_key_enc).not.toBe(stored);
    // After the rotation the previous secret can go: the key opens with the new one alone.
    expect((await resolveAnthropicKey(withKeys(NEW), me.id))?.key).toBe("sk-ant-test-rotation-0000");
  });
});
