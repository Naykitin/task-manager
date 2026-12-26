// The caller's local time: where their days and months begin. An IANA time zone
// ("Europe/Madrid") knows the clock changes, so a July day is right when asked for in
// winter. Apps that send only an offset in minutes get that one offset for every date.

const MINUTE = 60_000;
const DAY = 86_400_000;

export class Zone {
  static readonly UTC = Zone.fixed(0);
  /** Offsets at UTC midnights: a year of entries then needs ~366 Intl calls, not one each. */
  private readonly midnights = new Map<number, number>();

  private constructor(private readonly read: (ms: number) => number) {}

  /** Real offsets lie within -12h..+14h; clamped so a junk value cannot break the date maths. */
  static fixed(offsetMin: unknown): Zone {
    const ms = Math.max(-840, Math.min(840, Number(offsetMin ?? 0) || 0)) * MINUTE;
    return new Zone(() => ms);
  }

  /** Null for anything that is not a known time zone. */
  static named(name: unknown): Zone | null {
    if (typeof name !== "string" || !name || name.length > 64) return null;
    let format: Intl.DateTimeFormat;
    try {
      format = new Intl.DateTimeFormat("en-US", {
        timeZone: name,
        hourCycle: "h23",
        year: "numeric",
        month: "numeric",
        day: "numeric",
        hour: "numeric",
        minute: "numeric",
        second: "numeric",
      });
    } catch {
      return null;
    }
    return new Zone((ms) => {
      const p: Record<string, number> = {};
      for (const { type, value } of format.formatToParts(ms)) p[type] = Number(value);
      return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(ms / 1000) * 1000;
    });
  }

  /** The named zone, or the offset when there is no usable name. */
  static of(name: unknown, offsetMin: unknown): Zone {
    return Zone.named(name) ?? Zone.fixed(offsetMin);
  }

  private atMidnight(ms: number): number {
    let offset = this.midnights.get(ms);
    if (offset === undefined) this.midnights.set(ms, (offset = this.read(ms)));
    return offset;
  }

  /** Local time minus UTC at this moment, in ms. */
  private offset(ms: number): number {
    const day = Math.floor(ms / DAY) * DAY;
    const before = this.atMidnight(day);
    return before === this.atMidnight(day + DAY) ? before : this.read(ms);
  }

  /** Local YYYY-MM-DD of a moment. */
  date(ms: number): string {
    return new Date(ms + this.offset(ms)).toISOString().slice(0, 10);
  }

  /**
   * The moment local clocks reach a wall time, given as if it were UTC (Date.UTC(...)).
   * A wall time the clocks skip gives the moment of the change; one they show twice, the first.
   */
  moment(wall: number): number {
    const a = wall - this.offset(wall - DAY);
    const b = wall - this.offset(wall + DAY);
    if (a === b) return a;
    // A clock change is near: look for the first minute at or after the wall time.
    let low = Math.min(a, b) - MINUTE;
    let high = Math.max(a, b);
    while (high - low > MINUTE) {
      const mid = low + Math.floor((high - low) / 2 / MINUTE) * MINUTE;
      if (mid + this.offset(mid) >= wall) high = mid;
      else low = mid;
    }
    return high;
  }
}
