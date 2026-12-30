import { useCallback, useEffect, useRef, useState } from "react";
import { canSwitch, PEOPLE_LIMIT, PLAN_CHOICES, type Interval, type PlanChoice } from "../../shared/plans.ts";
import { api, ApiError, PERMISSIONS_EVENT, type Billing } from "../api.ts";
import { useAuth } from "../auth.tsx";
import { useLive } from "../live.ts";
import { justPaid } from "../paidReturn.ts";
import { useSiteLinks } from "../siteLinks.ts";
import { BrowserOnly } from "./BrowserOnly.tsx";
import { ProBadge } from "./ProGate.tsx";
import { Segmented } from "./Segmented.tsx";

/** How long to wait for Paddle's message after a payment, and when to ask Paddle ourselves. */
const POLL_MS = 2000;
const POLLS = 30;
const ASK_AT = new Set([4, 12, 24]);

let waitOnce = justPaid;

function price(cents: number, currency: string): string {
  return new Intl.NumberFormat("en-IE", { style: "currency", currency, minimumFractionDigits: cents % 100 ? 2 : 0 }).format(cents / 100);
}
const day = (iso: string) => new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric" });

const isLive = (b: Billing) => b.subscription !== null && b.subscription.status !== "canceled";

const NAME = { free: "Free", pro: "Pro", team: "Team" } as const;
const sameChoice = (a: PlanChoice, b: PlanChoice) => a.plan === b.plan && a.interval === b.interval;
const per = (i: Interval) => (i === "year" ? "a year" : "a month");
const room = (c: PlanChoice) =>
  c.plan === "pro" ? `you and up to ${PEOPLE_LIMIT.pro - 1} more people` : `up to ${PEOPLE_LIMIT.team} people`;

/** Radio cards, one per plan and period. */
function Choices({
  options,
  value,
  onChange,
  prices,
  label,
}: {
  options: PlanChoice[];
  value: PlanChoice | null;
  onChange: (c: PlanChoice) => void;
  prices: Billing["prices"];
  label: string;
}) {
  return (
    <div className="plan-options" role="radiogroup" aria-label={label}>
      {options.map((c) => {
        const on = value !== null && sameChoice(c, value);
        const cents = prices[c.plan][c.interval];
        return (
          <label key={c.plan + c.interval} className={on ? "plan-option on" : "plan-option"}>
            <input type="radio" name="plan" checked={on} onChange={() => onChange(c)} />
            <span>
              <ProBadge plan={c.plan} />{" "}
              <strong>
                {price(cents, prices.currency)} {per(c.interval)}
              </strong>
              <small>{room(c)}</small>
              {c.interval === "year" && <small>{price(Math.round(cents / 12), prices.currency)} a month, paid once a year</small>}
            </span>
          </label>
        );
      })}
    </div>
  );
}

/** Settings → Plan (the owner): what the account has, buying or changing a plan, and Paddle's portal. */
export function PlanSettings() {
  return (
    <BrowserOnly section="plan" title="Plan" text="The plan of this account is managed in the browser.">
      <Plan />
    </BrowserOnly>
  );
}

function Plan() {
  const { user } = useAuth();
  const support = useSiteLinks()?.support?.replace("mailto:", "");
  const [billing, setBilling] = useState<Billing | null>(null);
  const [choice, setChoice] = useState<PlanChoice>({ plan: "pro", interval: "year" });
  const [changing, setChanging] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [waiting, setWaiting] = useState(waitOnce);
  const mounted = useRef(true);

  const load = useCallback(async () => {
    const b = await api.billing();
    if (mounted.current) setBilling(b);
    return b;
  }, []);
  useEffect(() => {
    mounted.current = true;
    load().catch((e) => setError(e instanceof Error ? e.message : "Failed"));
    return () => {
      mounted.current = false;
    };
  }, [load]);
  useLive(() => void load().catch(() => undefined), ["account"]);

  // Back from the pay page: Pro appears when Paddle's message arrives, usually in seconds.
  useEffect(() => {
    if (!waiting) return;
    waitOnce = false;
    let stop = false;
    void (async () => {
      for (let i = 1; i <= POLLS && !stop; i++) {
        try {
          if (ASK_AT.has(i)) await api.refreshBilling();
          if (isLive(await load())) {
            window.dispatchEvent(new Event(PERMISSIONS_EVENT)); // the whole app gets the plan
            break;
          }
        } catch {
          /* the next round asks again */
        }
        await new Promise((r) => setTimeout(r, POLL_MS));
      }
      if (!stop) setWaiting(false);
    })();
    return () => {
      stop = true;
    };
  }, [waiting, load]);

  async function open(get: () => Promise<{ url: string }>) {
    setBusy(true);
    setError(null);
    try {
      location.assign((await get()).url);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed");
      setBusy(false);
    }
  }

  /**
   * Paddle's portal has no way back to us, so it opens in a tab of its own. The tab is
   * opened inside the click (later the browser would block it) and sent on when the link is
   * there. No tab (blocked, some installed apps): this page goes there instead.
   */
  async function openPortal() {
    const tab = window.open("about:blank", "_blank");
    if (tab) tab.opener = null;
    setBusy(true);
    setError(null);
    try {
      const { url } = await api.billingPortal();
      if (tab && !tab.closed) tab.location.replace(url);
      else location.assign(url);
    } catch (e) {
      tab?.close();
      setError(e instanceof Error ? e.message : "Failed");
    } finally {
      setBusy(false);
    }
  }

  if (!billing) return <div className="settings-card">{error ? <div className="auth-error">{error}</div> : <p className="muted">Loading…</p>}</div>;

  const { subscription: sub, prices } = billing;
  const live = isLive(billing);
  const canChange =
    billing.open && sub?.status === "active" && !sub.cancel_at && PLAN_CHOICES.some((c) => canSwitch(sub, c));
  const pro = user?.plan !== "free";

  return (
    <div className="settings-card">
      <h3>Plan</h3>
      {waiting && !live && (
        <div className="settings-note" role="status">
          Payment received. Switching on your plan, this usually takes a few seconds…
        </div>
      )}
      {justPaid && !waiting && !live && (
        <div className="settings-note" role="status">
          Your payment is still being processed. The plan switches on by itself as soon as it is confirmed; you do not need to pay again.
        </div>
      )}

      {live && sub ? (
        <>
          <p>
            <ProBadge plan={sub.plan} />{" "}
            <strong>
              {price(prices[sub.plan][sub.interval], prices.currency)} {per(sub.interval)}
            </strong>
            , tax included; {room(sub)}
          </p>
          {sub.status === "past_due" ? (
            <div className="settings-note" role="status">
              The last payment did not go through. Paddle tries again on its own for a while; please check your card so that {NAME[sub.plan]} does not end.
            </div>
          ) : sub.status === "paused" ? (
            <p className="muted">Your subscription is paused.</p>
          ) : sub.cancel_at ? (
            <p className="muted">Cancelled. {NAME[sub.plan]} stays on until {day(sub.cancel_at)}, then the account goes back to Free. Nothing is deleted.</p>
          ) : (
            sub.period_ends_at && <p className="muted">Renews on {day(sub.period_ends_at)}.</p>
          )}
          {(canChange || sub.portal) && (
            <div className="settings-actions">
              {canChange && (
                <button className="btn" aria-expanded={changing} onClick={() => setChanging((v) => !v)}>
                  {sub.plan === "team" ? "Pay yearly" : "Change plan"}
                </button>
              )}
              {sub.portal && (
                <button className="btn" disabled={busy} onClick={openPortal}>
                  {busy ? "Opening…" : sub.cancel_at ? "Manage subscription" : "Manage or cancel"}
                </button>
              )}
            </div>
          )}
          {sub.portal ? (
            <p className="muted small">
              {canChange ? "“Manage or cancel” opens" : "Opens"} Paddle, our reseller, in a new tab: change the card, download invoices,{" "}
              {sub.cancel_at ? "or keep the subscription." : "cancel, or withdraw within 14 days of your first payment."}
              {/* Paddle's portal has no withdrawal link once a cancellation is scheduled (seen 2026-12-30). */}
              {sub.cancel_at && support && (
                <>
                  {" "}
                  To withdraw within 14 days of your first payment and get it back, write to <a href={`mailto:${support}`}>{support}</a>.
                </>
              )}
            </p>
          ) : (
            <p className="muted small">To change the card, cancel or withdraw, use the link in Paddle&apos;s receipt email.</p>
          )}
          {canChange && changing && <ChangePlan from={sub} prices={prices} onChanged={load} onClose={() => setChanging(false)} />}
        </>
      ) : (
        <>
          <p>
            You have <strong>{NAME[user?.plan ?? "free"]}</strong>
            {pro ? ", as a gift: there is nothing to pay." : ": one board, one client and everything you need to track and bill."}
          </p>
          {sub?.status === "canceled" && <p className="muted">Your subscription has ended. Nothing was deleted.</p>}
          {!pro && billing.open && !waiting && (
            <div className="settings-form settings-wide">
              <h4>Get more room</h4>
              <p className="muted">
                Pro and Team have the same features: more boards and clients, reports, budgets{user?.client_links ? ", client links" : ""}, links
                between tasks, and people working with you. Viewers are free on both.
              </p>
              <Segmented
                label="How often to pay"
                value={choice.interval}
                options={[
                  { id: "year", label: "Yearly" },
                  { id: "month", label: "Monthly" },
                ]}
                onChange={(interval) => setChoice((c) => ({ ...c, interval }))}
              />
              <Choices
                label="Plan"
                options={PLAN_CHOICES.filter((c) => c.interval === choice.interval)}
                value={choice}
                onChange={setChoice}
                prices={prices}
              />
              <button className="btn primary" disabled={busy} onClick={() => open(() => api.buyPlan(choice))}>
                {busy ? "Opening…" : "Continue to payment"}
              </button>
              <p className="muted small">
                Tax included. Renews automatically until you cancel, which you can do here at any time. Paddle, our reseller, takes the payment and sends the
                invoice.
                {support && (
                  <>
                    {" "}
                    More than {PEOPLE_LIMIT.team} people? Write to <a href={`mailto:${support}`}>{support}</a>.
                  </>
                )}
              </p>
            </div>
          )}
          {!pro && !billing.open && <p className="muted">Paid plans are not on sale right now.</p>}
        </>
      )}
      {error && <div className="auth-error">{error}</div>}
    </div>
  );
}

/** Moving a live subscription up: the exact cost first, then one click that charges the card. */
function ChangePlan({
  from,
  prices,
  onChanged,
  onClose,
}: {
  from: PlanChoice;
  prices: Billing["prices"];
  onChanged: () => Promise<Billing>;
  onClose: () => void;
}) {
  const options = PLAN_CHOICES.filter((c) => canSwitch(from, c));
  const [to, setTo] = useState<PlanChoice | null>(options.length === 1 ? options[0] : null);
  const [cost, setCost] = useState<{ amount: number; next_at: string | null } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function ask(c: PlanChoice) {
    setBusy(true);
    setError(null);
    setCost(null);
    try {
      setCost(await api.previewPlan(c));
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed");
    } finally {
      setBusy(false);
    }
  }

  async function pay() {
    if (!to || !cost) return;
    setBusy(true);
    setError(null);
    try {
      await api.changePlan(to, cost.amount);
      window.dispatchEvent(new Event(PERMISSIONS_EVENT));
      await onChanged();
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed");
      // The price moved, or it is not known whether the card was charged: look again first.
      if (e instanceof ApiError) setCost(null);
      setBusy(false);
    }
  }

  return (
    <div className="settings-form settings-wide">
      <h4>Change plan</h4>
      <Choices
        label="New plan"
        options={options}
        value={to}
        onChange={(c) => {
          if (busy) return;
          setTo(c);
          setCost(null);
          setError(null);
        }}
        prices={prices}
      />
      {to && cost ? (
        <>
          <p>
            You pay <strong>{price(cost.amount, prices.currency)} now</strong>: the new price less what is left of the time you already paid.
            {cost.next_at && ` Then ${price(prices[to.plan][to.interval], prices.currency)} ${per(to.interval)} from ${day(cost.next_at)}, until you cancel.`}{" "}
            Tax included.
          </p>
          <div className="settings-actions">
            <button className="btn primary" disabled={busy} onClick={pay}>
              {busy ? "Paying…" : `Pay ${price(cost.amount, prices.currency)} and switch to ${NAME[to.plan]}`}
            </button>
            <button className="btn" disabled={busy} onClick={onClose}>
              Not now
            </button>
          </div>
        </>
      ) : (
        <div className="settings-actions">
          <button className="btn primary" disabled={busy || !to} onClick={() => to && ask(to)}>
            {busy ? "Checking…" : "See what it costs now"}
          </button>
          <button className="btn" disabled={busy} onClick={onClose}>
            Not now
          </button>
        </div>
      )}
      <p className="muted small">For a smaller plan, cancel and choose it when the paid time ends.</p>
      {error && <div className="auth-error">{error}</div>}
    </div>
  );
}
