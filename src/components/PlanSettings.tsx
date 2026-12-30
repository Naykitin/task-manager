import { useCallback, useEffect, useRef, useState } from "react";
import { api, PERMISSIONS_EVENT, type Billing } from "../api.ts";
import { useAuth } from "../auth.tsx";
import { useLive } from "../live.ts";
import { justPaid } from "../paidReturn.ts";
import { useSiteLinks } from "../siteLinks.ts";
import { BrowserOnly } from "./BrowserOnly.tsx";
import { ProBadge } from "./ProGate.tsx";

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

/** Settings → Plan (the owner): what the account has, buying Pro, and Paddle's portal. */
export function PlanSettings() {
  return (
    <BrowserOnly title="Plan" text="The plan of this account is managed in the browser.">
      <Plan />
    </BrowserOnly>
  );
}

function Plan() {
  const { user } = useAuth();
  const support = useSiteLinks()?.support?.replace("mailto:", "");
  const [billing, setBilling] = useState<Billing | null>(null);
  const [interval, setInterval] = useState<"month" | "year">("year");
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
            window.dispatchEvent(new Event(PERMISSIONS_EVENT)); // the whole app gets Pro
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
  const pro = user?.plan !== "free";
  const month = price(prices.month, prices.currency);
  const year = price(prices.year, prices.currency);

  return (
    <div className="settings-card">
      <h3>Plan</h3>
      {waiting && !live && (
        <div className="settings-note" role="status">
          Payment received. Switching on Pro, this usually takes a few seconds…
        </div>
      )}
      {justPaid && !waiting && !live && (
        <div className="settings-note" role="status">
          Your payment is still being processed. Pro switches on by itself as soon as it is confirmed; you do not need to pay again.
        </div>
      )}

      {live && sub ? (
        <>
          <p>
            <ProBadge /> <strong>{sub.interval === "year" ? `${year} a year` : `${month} a month`}</strong>, tax included
          </p>
          {sub.status === "past_due" ? (
            <div className="settings-note" role="status">
              The last payment did not go through. Paddle tries again on its own for a while; please check your card so that Pro does not end.
            </div>
          ) : sub.status === "paused" ? (
            <p className="muted">Your subscription is paused.</p>
          ) : sub.cancel_at ? (
            <p className="muted">Cancelled. Pro stays on until {day(sub.cancel_at)}, then the account goes back to Free. Nothing is deleted.</p>
          ) : (
            sub.period_ends_at && <p className="muted">Renews on {day(sub.period_ends_at)}.</p>
          )}
          {sub.portal ? (
            <>
              <div className="settings-actions">
                <button className="btn" disabled={busy} onClick={openPortal}>
                  {busy ? "Opening…" : sub.cancel_at ? "Manage subscription" : "Manage or cancel"}
                </button>
              </div>
              <p className="muted small">
                Opens Paddle, our reseller, in a new tab: change the card, download invoices,{" "}
                {sub.cancel_at ? "or keep the subscription." : "cancel, or withdraw within 14 days of your first payment."}
                {/* Paddle's portal has no withdrawal link once a cancellation is scheduled (seen 2026-12-30). */}
                {sub.cancel_at && support && (
                  <>
                    {" "}
                    To withdraw within 14 days of your first payment and get it back, write to <a href={`mailto:${support}`}>{support}</a>.
                  </>
                )}
              </p>
            </>
          ) : (
            <p className="muted small">To change the card, cancel or withdraw, use the link in Paddle&apos;s receipt email.</p>
          )}
        </>
      ) : (
        <>
          <p>
            You have <strong>{user?.plan === "team" ? "Team" : pro ? "Pro" : "Free"}</strong>
            {pro ? ", as a gift: there is nothing to pay." : ": one board, one client and everything you need to track and bill."}
          </p>
          {sub?.status === "canceled" && <p className="muted">Your subscription has ended. Nothing was deleted.</p>}
          {!pro && billing.open && !waiting && (
            <div className="settings-form settings-wide">
              <h4>
                Get <ProBadge />
              </h4>
              <p className="muted">
                More boards and clients, members and viewers, reports, budgets{user?.client_links ? ", client links" : ""} and links between tasks.
              </p>
              <div className="plan-options" role="radiogroup" aria-label="How to pay">
                {(["year", "month"] as const).map((i) => (
                  <label key={i} className={interval === i ? "plan-option on" : "plan-option"}>
                    <input type="radio" name="interval" checked={interval === i} onChange={() => setInterval(i)} />
                    <span>
                      <strong>{i === "year" ? `${year} a year` : `${month} a month`}</strong>
                      <small>
                        {i === "year"
                          ? `${price(Math.round(prices.year / 12), prices.currency)} a month, paid once a year`
                          : "paid every month"}
                      </small>
                    </span>
                  </label>
                ))}
              </div>
              <button className="btn primary" disabled={busy} onClick={() => open(() => api.buyPro(interval))}>
                {busy ? "Opening…" : `Continue to payment`}
              </button>
              <p className="muted small">
                Tax included. Renews automatically until you cancel, which you can do here at any time. Paddle, our reseller, takes the payment and sends the
                invoice.
              </p>
            </div>
          )}
          {!pro && !billing.open && <p className="muted">Pro is not on sale right now.</p>}
        </>
      )}
      {error && <div className="auth-error">{error}</div>}
    </div>
  );
}
