import { useCallback, useEffect, useState, type FormEvent } from "react";
import type { Client } from "../../shared/types.ts";
import { api, editConflictOf, type EditConflict } from "../api.ts";
import { useLive } from "../live.ts";
import { formatMoney, minorToInput, parseMoneyToMinor } from "../format.ts";
import { ConfirmModal } from "./ConfirmModal.tsx";
import { BudgetFields, budgetOf, draftOf, type BudgetDraft } from "./BudgetFields.tsx";
import { FREE_CLIENT_LIMIT, usePerms } from "../permissions.ts";
import { ProBadge, useProNote } from "./ProGate.tsx";
import { ClientLinkModal } from "./ClientLinkModal.tsx";
import { useAuth } from "../auth.tsx";

const CURRENCIES = ["USD", "EUR", "GBP", "RUB", "UAH", "KZT", "BYN", "PLN", "CZK", "CHF", "CAD", "AUD", "TRY", "AED", "CNY", "JPY"];
const PALETTE = ["#6366f1", "#10b981", "#f59e0b", "#ef4444", "#06b6d4", "#a855f7", "#ec4899", "#84cc16"];

interface Draft {
  name: string;
  rate: string;
  currency: string;
  personal: boolean;
  color: string;
  budget: BudgetDraft;
}

/** What the edit form started from: sent as `base` so a change made meanwhile is caught. */
const formBase = (c: Client) => ({
  name: c.name,
  color: c.color,
  is_personal: c.is_personal,
  rate_minor: c.rate_minor,
  currency: c.currency,
  budget: c.budget ?? null,
});

const FIELD_LABEL: Record<string, string> = {
  name: "name",
  color: "color",
  is_personal: "own project",
  rate_minor: "rate",
  currency: "currency",
  budget: "budget",
};

const emptyDraft = (): Draft => ({
  name: "",
  rate: "",
  currency: "USD",
  personal: false,
  color: PALETTE[0],
  budget: { kind: "", amount: "", period: "total" },
});

const OTHER = "__other__";

function budgetLabel(b: NonNullable<Client["budget"]>, currency: string | undefined): string {
  const amount = b.kind === "hours" ? `${b.hours} h` : b.amount_minor != null ? formatMoney(b.amount_minor, currency) : "money";
  return `${amount}${b.period === "month" ? " / month" : ""}`;
}

function currencyLabel(code: string): string {
  try {
    const name = new Intl.DisplayNames(undefined, { type: "currency" }).of(code);
    return name && name !== code ? `${code} — ${name}` : code;
  } catch {
    return code;
  }
}

function CurrencyInput({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  // A code outside the list (set earlier, or typed via "Other") keeps its own text field.
  const [custom, setCustom] = useState(!CURRENCIES.includes(value));
  return (
    <>
      <select
        aria-label="Currency"
        value={custom ? OTHER : value}
        onChange={(e) => {
          if (e.target.value === OTHER) {
            setCustom(true);
          } else {
            setCustom(false);
            onChange(e.target.value);
          }
        }}
        style={{ width: "auto" }}
      >
        {CURRENCIES.map((c) => (
          <option key={c} value={c}>
            {currencyLabel(c)}
          </option>
        ))}
        <option value={OTHER}>Other…</option>
      </select>
      {custom && (
        <input
          value={value}
          maxLength={3}
          placeholder="XXX"
          onChange={(e) => onChange(e.target.value.toUpperCase())}
          aria-label="Currency code"
          style={{ width: 64 }}
        />
      )}
    </>
  );
}

function ClientForm({
  draft,
  setDraft,
  onSubmit,
  submitLabel,
  busy,
  onCancel,
  withBudget = false,
}: {
  draft: Draft;
  setDraft: (d: Draft) => void;
  onSubmit: () => void;
  submitLabel: string;
  busy: boolean;
  onCancel?: () => void;
  /** Show the budget fields (when editing an existing client). */
  withBudget?: boolean;
}) {
  const budgetInvalid = withBudget && budgetOf(draft.budget, draft.currency) === undefined;
  const set = (patch: Partial<Draft>) => setDraft({ ...draft, ...patch });
  return (
    <form
      className="client-form"
      onSubmit={(e: FormEvent) => {
        e.preventDefault();
        onSubmit();
      }}
    >
      <input
        placeholder="Client name"
        value={draft.name}
        maxLength={100}
        onChange={(e) => set({ name: e.target.value })}
        aria-label="Client name"
      />
      <label className="client-rate">
        Rate / hour
        <input
          inputMode="decimal"
          placeholder="0"
          value={draft.rate}
          disabled={draft.personal}
          onChange={(e) => set({ rate: e.target.value })}
        />
        <CurrencyInput value={draft.currency} onChange={(currency) => set({ currency })} />
      </label>
      <label className="client-check">
        <input
          type="checkbox"
          checked={draft.personal}
          onChange={(e) => set({ personal: e.target.checked })}
        />
        My own project (not billed)
      </label>
      <div className="client-colors" role="radiogroup" aria-label="Color">
        {PALETTE.map((c) => (
          <button
            key={c}
            type="button"
            role="radio"
            aria-checked={draft.color === c}
            className={draft.color === c ? "swatch active" : "swatch"}
            style={{ background: c }}
            onClick={() => set({ color: c })}
          />
        ))}
      </div>
      {withBudget && (
        <label className="client-budget">
          Budget
          <BudgetFields
            value={draft.budget}
            currency={draft.currency.trim().toUpperCase() || undefined}
            onChange={(budget) => set({ budget })}
          />
        </label>
      )}
      <div className="client-form-actions">
        <button className="btn primary sm" disabled={busy || !draft.name.trim() || budgetInvalid}>
          {submitLabel}
        </button>
        {onCancel && (
          <button type="button" className="btn ghost sm" onClick={onCancel}>
            Cancel
          </button>
        )}
      </div>
    </form>
  );
}

export function Clients() {
  const { canManageClients, canSeeMoney, hasPro, isOwner } = usePerms();
  const proNote = useProNote();
  const { user } = useAuth();
  // The read-only client link: owner, switched on on this server. Without Pro the
  // window only lets the owner revoke a link made earlier.
  const canShare = isOwner && user?.client_links === true;
  const [linkFor, setLinkFor] = useState<Client | null>(null);
  const [clients, setClients] = useState<Client[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [draft, setDraft] = useState<Draft>(emptyDraft);
  const [editId, setEditId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState<Draft>(emptyDraft);
  const [editBase, setEditBase] = useState<Client | null>(null);
  const [editConflict, setEditConflict] = useState<EditConflict | null>(null);
  const [toDelete, setToDelete] = useState<Client | null>(null);

  const load = useCallback(async () => {
    try {
      setClients((await api.listClients()).clients);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to load clients");
    }
  }, []);
  useEffect(() => void load(), [load]);
  useLive(() => void load(), ["account"]);

  async function run(fn: () => Promise<unknown>) {
    setBusy(true);
    setError(null);
    try {
      await fn();
      await load();
      return true;
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed");
      return false;
    } finally {
      setBusy(false);
    }
  }

  function toBody(d: Draft) {
    const currency = d.currency.trim().toUpperCase();
    return {
      name: d.name.trim(),
      color: d.color,
      is_personal: d.personal,
      currency,
      rate_minor: d.personal ? null : parseMoneyToMinor(d.rate, currency),
    };
  }

  /** Saves the edit form; a change made meanwhile to the same field shows the choice. */
  async function saveEdit(c: Client, force: boolean) {
    setBusy(true);
    setError(null);
    setEditConflict(null);
    try {
      await api.updateClient(c.id, {
        ...toBody(editDraft),
        budget: budgetOf(editDraft.budget, editDraft.currency.trim().toUpperCase()) ?? null,
        base: formBase(editBase ?? c),
        ...(force ? { force: true } : {}),
      });
      await load();
      setEditId(null);
    } catch (e) {
      const conflict = editConflictOf(e);
      if (conflict) setEditConflict(conflict);
      else setError(e instanceof Error ? e.message : "Failed");
    } finally {
      setBusy(false);
    }
  }

  function startEdit(c: Client) {
    setEditBase(c);
    setEditConflict(null);
    setEditId(c.id);
    setEditDraft({
      name: c.name,
      rate: minorToInput(c.rate_minor, c.currency),
      currency: c.currency ?? "USD",
      personal: c.is_personal,
      color: c.color ?? PALETTE[0],
      budget: draftOf(c.budget, c.currency),
    });
  }

  return (
    <div className="settings-card">
      <h3>Clients</h3>
      <p className="muted">
        {canManageClients
          ? "Group boards by customer to track time and earnings separately. Assign a board to a client from the board toolbar. Your own project can be marked as not billed. Changing a rate only affects time you track afterwards."
          : "Boards are grouped by client. Only the account owner can add, change or remove clients."}
      </p>

      {error && <div className="auth-error">{error}</div>}

      {clients === null ? (
        <div className="spinner" />
      ) : clients.length === 0 ? (
        <div className="muted">No clients yet.</div>
      ) : (
        <ul className="client-list">
          {clients.map((c) =>
            canManageClients && editId === c.id ? (
              <li key={c.id} className="client-item editing">
                <ClientForm
                  draft={editDraft}
                  setDraft={setEditDraft}
                  busy={busy}
                  submitLabel="Save"
                  withBudget
                  onCancel={() => setEditId(null)}
                  onSubmit={() => void saveEdit(c, false)}
                />
                {editConflict && (
                  <div className="edit-conflict" role="alert">
                    <p>
                      {editConflict.fields.length > 0
                        ? `This client was changed elsewhere while you were editing it (${editConflict.fields
                            .map((f) => FIELD_LABEL[f] ?? f)
                            .join(", ")}). Saving now would overwrite that change.`
                        : "This client is being changed elsewhere. Try again."}
                    </p>
                    <div className="edit-conflict-actions">
                      <button
                        type="button"
                        className="btn ghost sm"
                        disabled={busy}
                        onClick={() => (editConflict.client ? startEdit(editConflict.client) : setEditConflict(null))}
                      >
                        Load the latest version
                      </button>
                      {editConflict.fields.length > 0 && (
                        <button type="button" className="btn sm" disabled={busy} onClick={() => void saveEdit(c, true)}>
                          Save mine anyway
                        </button>
                      )}
                    </div>
                  </div>
                )}
              </li>
            ) : (
              <li key={c.id} className={c.archived_at ? "client-item archived" : "client-item"}>
                <span className="client-dot" style={{ background: c.color ?? "var(--border)" }} />
                <div className="client-main">
                  <strong>{c.name}</strong>
                  <span className="muted small">
                    {c.is_personal
                      ? "Own project"
                      : !canSeeMoney
                        ? ""
                        : c.rate_minor != null
                          ? `${formatMoney(c.rate_minor, c.currency)} / h`
                          : "No rate"}
                    {(c.is_personal || canSeeMoney) && " · "}
                    {c.board_count ?? 0} {c.board_count === 1 ? "board" : "boards"}
                    {c.archived_at ? " · archived" : ""}
                    {c.budget ? ` · budget ${budgetLabel(c.budget, c.currency)}` : ""}
                  </span>
                </div>
                {canManageClients && (
                <div className="client-actions">
                  <button className="btn ghost sm" onClick={() => startEdit(c)}>
                    Edit
                  </button>
                  {canShare && (
                    <button className="btn ghost sm" onClick={() => setLinkFor(c)}>
                      Client link
                    </button>
                  )}
                  <button
                    className="btn ghost sm"
                    disabled={busy}
                    onClick={() => void run(() => api.updateClient(c.id, { archived: !c.archived_at }))}
                  >
                    {c.archived_at ? "Restore" : "Archive"}
                  </button>
                  <button className="btn danger sm" disabled={busy} onClick={() => setToDelete(c)}>
                    Delete
                  </button>
                </div>
                )}
              </li>
            ),
          )}
        </ul>
      )}

      {canManageClients && !hasPro && (clients?.length ?? 0) >= FREE_CLIENT_LIMIT && (
        <p className="muted small">
          Free includes one client. More clients are <ProBadge />. {proNote}
        </p>
      )}
      {canManageClients && (hasPro || (clients?.length ?? 0) < FREE_CLIENT_LIMIT) && (
      <div className="settings-form">
        <h4>Add client</h4>
        <ClientForm
          draft={draft}
          setDraft={setDraft}
          busy={busy}
          submitLabel="Add client"
          onSubmit={() =>
            void run(() => api.createClient(toBody(draft))).then((ok) => ok && setDraft(emptyDraft()))
          }
        />
      </div>
      )}

      {linkFor && <ClientLinkModal client={linkFor} hasPro={hasPro} onClose={() => setLinkFor(null)} />}
      {toDelete && (
        <ConfirmModal
          title="Delete client"
          message={`Delete client "${toDelete.name}"? Its boards and tracked time stay, they just no longer belong to a client. Archive it instead to hide it from the picker.`}
          onCancel={() => setToDelete(null)}
          onConfirm={() => {
            const c = toDelete;
            setToDelete(null);
            void run(() => api.deleteClient(c.id));
          }}
        />
      )}
    </div>
  );
}
