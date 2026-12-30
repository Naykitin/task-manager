import { useEffect, useState } from "react";
import type { Client, ClientLink } from "../../shared/types.ts";
import { api } from "../api.ts";
import { Modal } from "./Modal.tsx";
import { ProBadge, useProNote } from "./ProGate.tsx";
import { BrowserOnly } from "./BrowserOnly.tsx";
import { nativeHost } from "../host.ts";

type Options = Pick<ClientLink, "show_money" | "show_people" | "show_descriptions">;

const EXPIRY: { days: number | null; label: string }[] = [
  { days: null, label: "Never" },
  { days: 7, label: "In 7 days" },
  { days: 30, label: "In 30 days" },
  { days: 90, label: "In 90 days" },
];

const inDays = (days: number | null) => (days === null ? null : new Date(Date.now() + days * 86_400_000).toISOString());

/**
 * The owner's window for a client's read-only link: create it with what it shows,
 * copy it, change what it shows, replace it or revoke it. The page itself is
 * share.html; the server keeps money, names and descriptions off unless ticked here.
 */
export function ClientLinkModal(props: { client: Client; hasPro: boolean; onClose: () => void }) {
  if (!nativeHost()) return <LinkModal {...props} />;
  return (
    <Modal title={`Client link: ${props.client.name}`} onClose={props.onClose}>
      <BrowserOnly section="clients" title="Client link" text="A client's public link is created and changed in the browser: Settings, then Clients.">
        {null}
      </BrowserOnly>
    </Modal>
  );
}

function LinkModal({ client, hasPro, onClose }: { client: Client; hasPro: boolean; onClose: () => void }) {
  const proNote = useProNote();
  const [link, setLink] = useState<ClientLink | null | undefined>(undefined);
  const [draft, setDraft] = useState<Options>({ show_money: false, show_people: false, show_descriptions: false });
  const [expiryDays, setExpiryDays] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [confirm, setConfirm] = useState<"rotate" | "revoke" | null>(null);

  useEffect(() => {
    api
      .clientLink(client.id)
      .then((r) => setLink(r.link))
      .catch((e) => setError(e instanceof Error ? e.message : "Failed to load the link"));
  }, [client.id]);

  async function run(fn: () => Promise<ClientLink | null>) {
    setBusy(true);
    setError(null);
    try {
      setLink(await fn());
      setConfirm(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed");
    } finally {
      setBusy(false);
    }
  }

  async function copy(url: string) {
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      setError("Could not copy: select the link and copy it by hand.");
    }
  }

  const options: Options = link ?? draft;
  const toggle = (key: keyof Options, value: boolean) =>
    link ? void run(async () => (await api.saveClientLink(client.id, { [key]: value })).link) : setDraft({ ...draft, [key]: value });

  const checks: { key: keyof Options; label: string; hint: string }[] = [
    { key: "show_money", label: "Amounts", hint: "Hours × rate, and a money budget." },
    { key: "show_people", label: "Who does each task", hint: "Display names only, never emails." },
    { key: "show_descriptions", label: "Task descriptions", hint: "Check them for internal notes first." },
  ];

  return (
    <Modal title={`Client link · ${client.name}`} onClose={onClose}>
      <div className="client-link">
        <p className="muted small">
          Anyone with this link sees this client&apos;s boards (not private ones), their tasks, steps and tracked hours,
          without signing in. You decide what it shows and can revoke it at any time. Share it only with the client.
        </p>

        {!hasPro && (
          <p className="muted small">
            Client links are <ProBadge />. {link ? "The link below is off; you can still revoke it." : proNote}
          </p>
        )}
        {client.archived_at && <p className="muted small">This client is archived: its link is off until you restore it.</p>}

        {error && <div className="auth-error">{error}</div>}

        {link === undefined ? (
          <div className="spinner" />
        ) : (
          <>
            {link &&
              (link.url ? (
                <div className="client-link-url">
                  <input readOnly value={link.url} aria-label="Client link" onFocus={(e) => e.currentTarget.select()} />
                  <button type="button" className="btn sm" onClick={() => void copy(link.url!)}>
                    {copied ? "Copied" : "Copy"}
                  </button>
                  <a className="btn ghost sm" href={link.url} target="_blank" rel="noopener noreferrer">
                    Open
                  </a>
                </div>
              ) : (
                <p className="muted small">This link can no longer be shown. Make a new link to copy it.</p>
              ))}

            {(hasPro || link) && (
            <fieldset className="client-link-options" disabled={busy || !hasPro}>
              <legend>Also show</legend>
              {checks.map((c) => (
                <label key={c.key} className="switch-row">
                  <input type="checkbox" checked={options[c.key]} onChange={(e) => toggle(c.key, e.target.checked)} />
                  <span>
                    <strong>{c.label}</strong>
                    <small>{c.hint}</small>
                  </span>
                </label>
              ))}
              <label className="client-link-expiry">
                <span>Expires</span>
                {link ? (
                  <select
                    value=""
                    onChange={(e) => {
                      const v = e.target.value;
                      if (v === "") return;
                      void run(async () => (await api.saveClientLink(client.id, { expires_at: inDays(v === "never" ? null : Number(v)) })).link);
                    }}
                  >
                    <option value="">{link.expires_at ? new Date(link.expires_at).toLocaleDateString() : "Never"}</option>
                    {EXPIRY.map((x) => (
                      <option key={x.label} value={x.days === null ? "never" : String(x.days)}>
                        {x.label}
                      </option>
                    ))}
                  </select>
                ) : (
                  <select value={expiryDays === null ? "never" : String(expiryDays)} onChange={(e) => setExpiryDays(e.target.value === "never" ? null : Number(e.target.value))}>
                    {EXPIRY.map((x) => (
                      <option key={x.label} value={x.days === null ? "never" : String(x.days)}>
                        {x.label}
                      </option>
                    ))}
                  </select>
                )}
              </label>
            </fieldset>
            )}

            {confirm && (
              <div className="edit-conflict" role="alert">
                <p>
                  {confirm === "rotate"
                    ? "Make a new link? The current one stops working at once; send the new one to your client."
                    : "Revoke the link? It stops working at once."}
                </p>
                <div className="edit-conflict-actions">
                  <button type="button" className="btn ghost sm" disabled={busy} onClick={() => setConfirm(null)}>
                    Cancel
                  </button>
                  <button
                    type="button"
                    className={confirm === "revoke" ? "btn danger sm" : "btn sm"}
                    disabled={busy}
                    onClick={() =>
                      void run(async () =>
                        confirm === "rotate"
                          ? (await api.rotateClientLink(client.id)).link
                          : (await api.revokeClientLink(client.id), null),
                      )
                    }
                  >
                    {confirm === "rotate" ? "Make a new link" : "Revoke"}
                  </button>
                </div>
              </div>
            )}

            <div className="modal-actions">
              {link ? (
                <>
                  <button type="button" className="btn danger" disabled={busy} onClick={() => setConfirm("revoke")}>
                    Revoke
                  </button>
                  {hasPro && (
                    <button type="button" className="btn ghost" disabled={busy} onClick={() => setConfirm("rotate")}>
                      New link
                    </button>
                  )}
                  <button type="button" className="btn" onClick={onClose}>
                    Done
                  </button>
                </>
              ) : (
                <>
                  <button type="button" className="btn ghost" onClick={onClose}>
                    Cancel
                  </button>
                  {hasPro && (
                    <button
                      type="button"
                      className="btn"
                      disabled={busy}
                      onClick={() => void run(async () => (await api.saveClientLink(client.id, { ...draft, expires_at: inDays(expiryDays) })).link)}
                    >
                      Create link
                    </button>
                  )}
                </>
              )}
            </div>
          </>
        )}
      </div>
    </Modal>
  );
}
