import { useEffect, useState } from "react";
import type { SharedTask, SharedView } from "../../shared/types.ts";
import { formatAmounts, formatDateTime, formatMoney } from "../format.ts";
import { localZone } from "../zone.ts";

/** "3h 30m", "45m", "0h": hours and minutes, the way a client reads them. */
function formatHours(totalSeconds: number): string {
  const m = Math.round(Math.max(0, totalSeconds) / 60);
  const h = Math.floor(m / 60);
  if (h === 0) return m === 0 ? "0h" : `${m}m`;
  return m % 60 ? `${h}h ${m % 60}m` : `${h}h`;
}
import { Markdown } from "../components/Markdown.tsx";

type State = { kind: "loading" } | { kind: "gone" } | { kind: "error" } | { kind: "ok"; view: SharedView };

/** The link is the URL fragment: the browser never sends it to a server or in a Referer. */
function tokenFromUrl(): string {
  return window.location.hash.replace(/^#/, "").trim();
}

async function load(token: string): Promise<State> {
  if (!token) return { kind: "gone" };
  try {
    const res = await fetch("/api/share", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token, ...localZone() }),
      credentials: "omit",
      cache: "no-store",
      referrerPolicy: "no-referrer",
    });
    if (res.status === 404) return { kind: "gone" };
    if (!res.ok) return { kind: "error" };
    return { kind: "ok", view: (await res.json()) as SharedView };
  } catch {
    return { kind: "error" };
  }
}

/**
 * The public page a client opens from their link: the boards of their projects,
 * with tasks, steps and hours, read-only. What else it shows (money, names,
 * descriptions) is decided by the server from the owner's choice.
 */
export function SharePage() {
  const [state, setState] = useState<State>({ kind: "loading" });

  useEffect(() => {
    const go = () => void load(tokenFromUrl()).then(setState);
    go();
    window.addEventListener("hashchange", go);
    return () => window.removeEventListener("hashchange", go);
  }, []);

  useEffect(() => {
    if (state.kind === "ok") document.title = `${state.view.client.name} · Project status`;
  }, [state]);

  return (
    <div className="share-page">
      <header className="share-head">
        <img src="/icons/raccoon-head.svg" alt="" width="24" height="24" />
        <span className="share-brand">Naykit</span>
        <span className="share-ro">Read-only</span>
      </header>
      <main className="share-main">
        {state.kind === "loading" && <div className="spinner" />}
        {state.kind === "gone" && (
          <div className="share-empty">
            <h1>This link is not available</h1>
            <p className="muted">It may have been revoked or may have expired. Ask the person who sent it for a new one.</p>
          </div>
        )}
        {state.kind === "error" && (
          <div className="share-empty">
            <h1>Something went wrong</h1>
            <p className="muted">The page could not be loaded. Try again in a moment.</p>
            <button type="button" className="btn" onClick={() => void load(tokenFromUrl()).then(setState)}>
              Try again
            </button>
          </div>
        )}
        {state.kind === "ok" && <View view={state.view} />}
      </main>
      <footer className="share-foot muted small">
        Shared with you through Naykit. Read-only. ·{" "}
        <a href="/legal/privacy" rel="noreferrer">
          Privacy
        </a>
      </footer>
    </div>
  );
}

function View({ view }: { view: SharedView }) {
  const { client, totals, budget, boards } = view;
  const tasks = boards.flatMap((b) => b.columns.flatMap((c) => c.tasks));
  const steps = tasks.reduce((n, t) => n + t.steps_total, 0);
  const stepsDone = tasks.reduce((n, t) => n + t.steps_done, 0);
  return (
    <>
      <div className="share-title">
        <span className="client-dot" style={{ background: client.color ?? "var(--border)" }} />
        <h1>{client.name}</h1>
      </div>
      <p className="muted small">Updated {formatDateTime(view.generated_at)}</p>

      <section className="report-tiles" aria-label="Summary">
        <div className="report-tile">
          <span className="report-tile-label">This month</span>
          <strong>{formatHours(totals.month_seconds)}</strong>
          {totals.month_amounts && totals.month_amounts.length > 0 && <span className="muted small">{formatAmounts(totals.month_amounts)}</span>}
        </div>
        <div className="report-tile">
          <span className="report-tile-label">All time</span>
          <strong>{formatHours(totals.seconds)}</strong>
          {totals.amounts && totals.amounts.length > 0 && <span className="muted small">{formatAmounts(totals.amounts)}</span>}
        </div>
        <div className="report-tile">
          <span className="report-tile-label">Tasks</span>
          <strong>{tasks.length}</strong>
          {steps > 0 && (
            <span className="muted small">
              {stepsDone} of {steps} steps done
            </span>
          )}
        </div>
      </section>

      {budget && <Budget budget={budget} />}

      {boards.length === 0 && <p className="muted">Nothing to show yet.</p>}
      {boards.map((b, i) => (
        <section key={i} className="share-board">
          {boards.length > 1 && <h2>{b.name}</h2>}
          <div className="share-columns">
            {b.columns.map((c, j) => (
              <div key={j} className="share-column">
                <h3>
                  {c.name} <span className="muted">{c.tasks.length}</span>
                </h3>
                {c.tasks.length === 0 ? (
                  <p className="muted small">No tasks</p>
                ) : (
                  <ul>
                    {c.tasks.map((t, k) => (
                      <TaskItem key={k} task={t} />
                    ))}
                  </ul>
                )}
              </div>
            ))}
          </div>
        </section>
      ))}
      {view.truncated && <p className="muted small">Only the first 1,000 tasks are listed.</p>}
    </>
  );
}

function TaskItem({ task }: { task: SharedTask }) {
  return (
    <li className="share-task">
      <strong>{task.title}</strong>
      {task.description && <Markdown source={task.description} className="share-task-desc" />}
      <div className="share-task-meta muted small">
        <span>{task.seconds > 0 ? formatHours(task.seconds) : "No time yet"}</span>
        {task.steps_total > 0 && (
          <span>
            {task.steps_done}/{task.steps_total} steps
          </span>
        )}
        {task.assignee && <span>{task.assignee}</span>}
      </div>
    </li>
  );
}

function Budget({ budget }: { budget: NonNullable<SharedView["budget"]> }) {
  const ratio = budget.spent / budget.limit;
  const pct = Math.round(ratio * 100);
  const state = ratio >= 1 ? "over" : ratio >= 0.8 ? "warn" : "ok";
  const fmt = (v: number) => (budget.kind === "hours" ? formatHours(v) : formatMoney(v, budget.currency));
  return (
    <section className={`budget-row share-budget ${state}`} aria-label="Budget">
      <div className="budget-row-head">
        <strong>Budget</strong>
        <span className="muted small">{budget.period === "month" ? "this month" : "in total"}</span>
        <span className="budget-pct">{pct}%</span>
      </div>
      <div className="budget-bar" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.min(pct, 100)} aria-label="Budget used">
        <span style={{ width: `${Math.min(pct, 100)}%` }} />
      </div>
      <div className="muted small">
        {fmt(budget.spent)} of {fmt(budget.limit)}
      </div>
    </section>
  );
}
