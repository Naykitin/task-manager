// Deduplicates overlapping time intervals for parallel task timers.
//
// Rule:
// - Within the SAME client (for the same user_id), overlapping intervals are
//   merged into their union so parallel work on 2-3 tasks for one client is
//   billed/counted once.
// - Across DIFFERENT clients (or different users), intervals are summed
//   independently.
// - Single non-overlapping entries keep their exact stored `duration_seconds`
//   so existing totals never drift by even 1 second due to rounding.
// - Zero-length entries (endMs <= startMs) stay standalone so they never create
//   bogus parallel clusters.

export interface IntervalEntry {
  started_at: string;
  ended_at: string;
  duration_seconds: number;
  rate_minor?: number | null;
  currency?: string | null;
  is_personal?: number | null;
}

export interface IntervalCluster<T extends IntervalEntry> {
  startMs: number;
  endMs: number;
  entries: T[];
  /** Union duration in seconds (exact stored duration when entries.length === 1). */
  seconds: number;
}

function parseBounds(entry: IntervalEntry): { startMs: number; endMs: number } {
  const rawStart = Date.parse(entry.started_at);
  const startMs = Number.isFinite(rawStart) ? rawStart : 0;
  const rawEnd = Date.parse(entry.ended_at);
  const endMs =
    Number.isFinite(rawEnd) && rawEnd >= startMs
      ? rawEnd
      : startMs + Math.max(0, entry.duration_seconds ?? 0) * 1000;
  return { startMs, endMs };
}

/**
 * Merges overlapping [started_at, ended_at] intervals within a single group
 * (e.g. one user + one client) into disjoint clusters sorted by start time.
 */
export function clusterIntervals<T extends IntervalEntry>(entries: readonly T[]): IntervalCluster<T>[] {
  if (entries.length === 0) return [];
  const positive: { entry: T; startMs: number; endMs: number }[] = [];
  const zeros: IntervalCluster<T>[] = [];

  for (const entry of entries) {
    const { startMs, endMs } = parseBounds(entry);
    if (endMs <= startMs) {
      zeros.push({ startMs, endMs: startMs, entries: [entry], seconds: 0 });
    } else {
      positive.push({ entry, startMs, endMs });
    }
  }

  positive.sort((a, b) => a.startMs - b.startMs || b.endMs - a.endMs);

  const clusters: IntervalCluster<T>[] = [];
  if (positive.length > 0) {
    let curStart = positive[0].startMs;
    let curEnd = positive[0].endMs;
    let curEntries: T[] = [positive[0].entry];

    const flush = () => {
      const seconds =
        curEntries.length === 1
          ? (curEntries[0].duration_seconds ?? 0)
          : Math.max(0, Math.round((curEnd - curStart) / 1000));
      clusters.push({ startMs: curStart, endMs: curEnd, entries: curEntries, seconds });
    };

    for (let i = 1; i < positive.length; i++) {
      const p = positive[i];
      if (p.startMs < curEnd) {
        if (p.endMs > curEnd) curEnd = p.endMs;
        curEntries.push(p.entry);
      } else {
        flush();
        curStart = p.startMs;
        curEnd = p.endMs;
        curEntries = [p.entry];
      }
    }
    flush();
  }

  if (zeros.length === 0) return clusters;
  return [...clusters, ...zeros].sort((a, b) => a.startMs - b.startMs);
}

export interface DeduplicatedResult {
  /** Total deduplicated seconds across all groups. */
  seconds: number;
  /** Total billable deduplicated seconds (rate > 0 and not personal). */
  billableSeconds: number;
  /** Sum of raw duration_seconds before deduplication. */
  rawSeconds: number;
  /** Seconds removed by merging overlaps (>= 0). */
  overlapSeconds: number;
  /** Map of currency -> sum(seconds * rate_minor), for exact single-pass rounding. */
  rateSecondsByCurrency: Map<string, number>;
}

/**
 * Adds a single cluster's billable seconds and rate*seconds into the accumulator.
 * Fast path when every entry in the cluster shares the same rate and currency
 * (the common case for one client); otherwise runs an O(N log N) sweep-line.
 */
function accumulateClusterMoney<T extends IntervalEntry>(
  cluster: IntervalCluster<T>,
  billableCheck: (e: T) => boolean,
  rateSecondsByCurrency: Map<string, number>,
): number {
  const entries = cluster.entries;
  if (entries.length === 1) {
    const e = entries[0];
    if (!billableCheck(e)) return 0;
    const secs = cluster.seconds;
    if (e.rate_minor != null && e.currency) {
      rateSecondsByCurrency.set(e.currency, (rateSecondsByCurrency.get(e.currency) ?? 0) + secs * e.rate_minor);
    }
    return secs;
  }

  // Fast path: all entries in this cluster share the same billing tuple.
  const first = entries[0];
  const firstBillable = billableCheck(first);
  const uniform = entries.every(
    (e) =>
      billableCheck(e) === firstBillable &&
      (e.rate_minor ?? null) === (first.rate_minor ?? null) &&
      (e.currency ?? null) === (first.currency ?? null),
  );
  if (uniform) {
    if (!firstBillable) return 0;
    const secs = cluster.seconds;
    if (first.rate_minor != null && first.currency) {
      rateSecondsByCurrency.set(first.currency, (rateSecondsByCurrency.get(first.currency) ?? 0) + secs * first.rate_minor);
    }
    return secs;
  }

  // Mixed rates inside one overlapping cluster: O(N log N) sweep-line over billable spans.
  type Event = { t: number; delta: 1 | -1; entry: T };
  const events: Event[] = [];
  for (const e of entries) {
    if (!billableCheck(e)) continue;
    const { startMs, endMs } = parseBounds(e);
    if (endMs <= startMs) continue;
    events.push({ t: startMs, delta: 1, entry: e }, { t: endMs, delta: -1, entry: e });
  }
  if (events.length === 0) return 0;
  events.sort((a, b) => a.t - b.t || b.delta - a.delta);

  const active = new Set<T>();
  let billableMs = 0;
  let i = 0;
  while (i < events.length) {
    const t = events[i].t;
    while (i < events.length && events[i].t === t) {
      if (events[i].delta === 1) active.add(events[i].entry);
      else active.delete(events[i].entry);
      i++;
    }
    if (i < events.length && active.size > 0) {
      const segMs = events[i].t - t;
      if (segMs > 0) {
        billableMs += segMs;
        let best: T | null = null;
        for (const e of active) {
          if (!best || (e.rate_minor ?? 0) > (best.rate_minor ?? 0)) best = e;
        }
        if (best && best.rate_minor != null && best.currency) {
          rateSecondsByCurrency.set(
            best.currency,
            (rateSecondsByCurrency.get(best.currency) ?? 0) + (segMs / 1000) * best.rate_minor,
          );
        }
      }
    }
  }
  return Math.round(billableMs / 1000);
}

const DEFAULT_BILLABLE = (e: IntervalEntry) => (e.rate_minor ?? 0) > 0 && e.is_personal !== 1;

/**
 * Groups entries by `keyFn` (for example `${e.user_id}\0${e.client_id ?? ""}`),
 * merges overlapping intervals within each group, and sums the deduplicated
 * durations and money across groups.
 */
export function deduplicateEntries<T extends IntervalEntry>(
  entries: readonly T[],
  keyFn: (e: T) => string,
  billableCheck: (e: T) => boolean = DEFAULT_BILLABLE,
): DeduplicatedResult {
  const groups = new Map<string, T[]>();
  let rawSeconds = 0;
  for (const e of entries) {
    rawSeconds += e.duration_seconds ?? 0;
    const k = keyFn(e);
    let list = groups.get(k);
    if (!list) {
      list = [];
      groups.set(k, list);
    }
    list.push(e);
  }

  let seconds = 0;
  let billableSeconds = 0;
  const rateSecondsByCurrency = new Map<string, number>();

  for (const list of groups.values()) {
    for (const cluster of clusterIntervals(list)) {
      seconds += cluster.seconds;
      billableSeconds += accumulateClusterMoney(cluster, billableCheck, rateSecondsByCurrency);
    }
  }

  return {
    seconds,
    billableSeconds,
    rawSeconds,
    overlapSeconds: Math.max(0, rawSeconds - seconds),
    rateSecondsByCurrency,
  };
}

/**
 * Deduplicates currently running timers (ended_at = now) per (user_id, client_id).
 * For each (user, client) with >=1 running timer, the union up to `nowMs` is
 * simply `nowMs - min(started_at)` because all running intervals share the right endpoint `nowMs`.
 */
export function deduplicatedRunningSeconds(
  running: readonly { user_id: string; client_id: string | null; started_at: string }[],
  nowMs = Date.now(),
): number {
  const earliest = new Map<string, number>();
  for (const r of running) {
    const k = `${r.user_id}\0${r.client_id ?? ""}`;
    const s = Date.parse(r.started_at);
    if (!Number.isFinite(s)) continue;
    const prev = earliest.get(k);
    if (prev === undefined || s < prev) earliest.set(k, s);
  }
  let total = 0;
  for (const s of earliest.values()) {
    total += Math.max(0, Math.round((nowMs - s) / 1000));
  }
  return total;
}
