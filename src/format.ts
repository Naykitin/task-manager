/** "1h 23m 45s", "23m 45s", "45s", or "0s". Compact human duration. */
export function formatDuration(totalSeconds: number): string {
  const s = Math.max(0, Math.floor(totalSeconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const parts: string[] = [];
  if (h) parts.push(`${h}h`);
  if (m || h) parts.push(`${m}m`);
  parts.push(`${sec}s`);
  return parts.join(" ");
}

/** "01:23:45" clock style, always HH:MM:SS. */
export function formatClock(totalSeconds: number): string {
  const s = Math.max(0, Math.floor(totalSeconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  return [h, m, sec].map((n) => String(n).padStart(2, "0")).join(":");
}

/** Decimal hours, e.g. 1.75 */
export function formatHours(totalSeconds: number): string {
  return (totalSeconds / 3600).toFixed(2);
}

export function formatDateTime(iso: string): string {
  return new Date(iso).toLocaleString(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  });
}

export function formatDate(iso: string): string {
  return new Date(iso).toLocaleDateString(undefined, {
    weekday: "short",
    month: "short",
    day: "numeric",
  });
}

/** ISO timestamp -> value for an <input type="datetime-local">, in local time. */
export function toDatetimeLocal(iso: string): string {
  const d = new Date(iso);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** <input type="datetime-local"> value (local time) -> ISO UTC timestamp. */
export function fromDatetimeLocal(value: string): string {
  return new Date(value).toISOString();
}

/** Elapsed seconds since an ISO timestamp (never negative). */
export function elapsedSince(iso: string): number {
  return Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 1000));
}

/** YYYY-MM-DD in local time. */
export function toYmd(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

/** First and last day of the month containing `d`, as YYYY-MM-DD. */
export function monthRange(d: Date): { start: string; end: string } {
  const start = new Date(d.getFullYear(), d.getMonth(), 1);
  const end = new Date(d.getFullYear(), d.getMonth() + 1, 0);
  return { start: toYmd(start), end: toYmd(end) };
}

/** Number of decimal places the currency uses (2 for USD, 0 for JPY). */
export function currencyDigits(currency: string): number {
  try {
    return (
      new Intl.NumberFormat(undefined, { style: "currency", currency }).resolvedOptions()
        .maximumFractionDigits ?? 2
    );
  } catch {
    return 2;
  }
}

/** Minor units (cents) -> "$1,234.50". Falls back to "1234.50 XYZ" for unknown codes. */
export function formatMoney(minor: number | null | undefined, currency: string | null | undefined): string {
  // Money can be absent (hidden from this role): never print "undefined" or NaN.
  if (minor == null || !Number.isFinite(minor) || !currency) return "";
  const d = currencyDigits(currency);
  try {
    return new Intl.NumberFormat(undefined, { style: "currency", currency }).format(minor / 10 ** d);
  } catch {
    return `${(minor / 10 ** d).toFixed(d)} ${currency}`;
  }
}

/** "12.5" typed by the user -> minor units for the currency; null if empty/invalid. */
export function parseMoneyToMinor(text: string, currency: string): number | null {
  const t = text.trim().replace(",", ".");
  if (!t) return null;
  const n = Number(t);
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.round(n * 10 ** currencyDigits(currency));
}

/** Minor units -> editable text such as "50" or "12.50". */
export function minorToInput(minor: number | null | undefined, currency: string | undefined): string {
  if (minor == null || !currency) return "";
  const d = currencyDigits(currency);
  return (minor / 10 ** d).toFixed(d);
}

/** "$100.00 + €50.00", or "" when there is no money. */
export function formatAmounts(amounts: { currency: string; amount_minor: number }[] | undefined): string {
  return (amounts ?? [])
    .map((a) => formatMoney(a.amount_minor, a.currency))
    .filter(Boolean)
    .join(" + ");
}

// ---- Timesheet periods (all YYYY-MM-DD, local calendar days) ----

/** YYYY-MM-DD -> Date at local midnight. Returns null for anything that is not a real date. */
export function parseYmd(s: string): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const date = new Date(y, mo - 1, d);
  if (y < 1000 || date.getFullYear() !== y || date.getMonth() !== mo - 1 || date.getDate() !== d) {
    return null;
  }
  return date;
}

/** Shift a YYYY-MM-DD by whole days (DST-safe: works on the calendar, not on ms). */
export function addDaysYmd(s: string, days: number): string {
  const d = parseYmd(s)!;
  return toYmd(new Date(d.getFullYear(), d.getMonth(), d.getDate() + days));
}

/** Whole days from a to b (inclusive count is this + 1). */
export function diffDaysYmd(a: string, b: string): number {
  const x = parseYmd(a)!;
  const y = parseYmd(b)!;
  return Math.round(
    (Date.UTC(y.getFullYear(), y.getMonth(), y.getDate()) -
      Date.UTC(x.getFullYear(), x.getMonth(), x.getDate())) /
      86_400_000,
  );
}

/** Monday..Sunday week containing `d`. Weeks start on Monday (ISO). */
export function weekRange(d: Date): { start: string; end: string } {
  const back = (d.getDay() + 6) % 7; // Mon=0 ... Sun=6
  const start = new Date(d.getFullYear(), d.getMonth(), d.getDate() - back);
  const end = new Date(start.getFullYear(), start.getMonth(), start.getDate() + 6);
  return { start: toYmd(start), end: toYmd(end) };
}

export type PeriodKind = "month" | "week" | "custom";

export function periodKind(start: string, end: string): PeriodKind {
  const s = parseYmd(start);
  const e = parseYmd(end);
  if (!s || !e) return "custom";
  const m = monthRange(s);
  if (m.start === start && m.end === end) return "month";
  const w = weekRange(s);
  if (w.start === start && w.end === end) return "week";
  return "custom";
}

/** The neighbouring period of the same kind: a month, a week, or the same number of days. */
export function shiftPeriod(start: string, end: string, delta: 1 | -1): { start: string; end: string } {
  const kind = periodKind(start, end);
  if (kind === "month") {
    const s = parseYmd(start)!;
    return monthRange(new Date(s.getFullYear(), s.getMonth() + delta, 1));
  }
  const len = diffDaysYmd(start, end) + 1; // 7 for a week
  return { start: addDaysYmd(start, delta * len), end: addDaysYmd(end, delta * len) };
}

/** "December 2026", "Dec 1 – 7, 2026", "Dec 3, 2026 – Jan 12, 2027" (browser locale). */
export function formatPeriod(start: string, end: string): string {
  const s = parseYmd(start);
  const e = parseYmd(end);
  if (!s || !e) return "Select period";
  if (periodKind(start, end) === "month") {
    return new Intl.DateTimeFormat(undefined, { month: "long", year: "numeric" }).format(s);
  }
  // formatRange collapses what the two dates share (month, year) and adds the
  // year to both dates when the range crosses a year boundary.
  return new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
  }).formatRange(s, e);
}

/** Board-group label for a client: "Acme", or "Side project · personal"; no "Personal · personal". */
export function clientGroupLabel(c: { name: string; is_personal?: boolean | number | null }): string {
  return c.is_personal && c.name.trim().toLowerCase() !== "personal" ? `${c.name} · personal` : c.name;
}
