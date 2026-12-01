import { useEffect, useId, useRef, useState } from "react";
import {
  formatPeriod,
  monthRange,
  parseYmd,
  shiftPeriod,
  weekRange,
} from "../format.ts";
import { useShell } from "../useMedia.ts";
import { BottomSheet } from "./BottomSheet.tsx";
import { IconCheck, IconChevron, IconChevronLeft, IconChevronRight } from "./Icons.tsx";
import { Popover } from "./Popover.tsx";

interface Props {
  start: string;
  end: string;
  onChange: (start: string, end: string) => void;
}

type Preset = "week" | "month" | "last-month" | "custom";

/** Custom dates are loaded this long after the last keystroke (see Timesheet). */
const CUSTOM_DEBOUNCE_MS = 400;
const MIN_YMD = "2000-01-01";
const MAX_YMD = "2100-12-31";

/** A usable custom range: both real dates, inside the supported years, From <= To. */
function rangeError(from: string, to: string): string | null {
  const f = parseYmd(from);
  const t = parseYmd(to);
  if (!f || !t) return "Enter both dates";
  if (from < MIN_YMD || to > MAX_YMD) return "Dates must be between 2000 and 2100";
  if (from > to) return "“From” must not be after “To”";
  return null;
}

/**
 * [‹] [ December 2026 ▾ ] [›]: three joined controls. The label opens the
 * presets (popover, or a bottom sheet on phones); ‹ › step by the period's
 * own length. There is no Apply: every change is reported straight away.
 */
export function PeriodNav({ start, end, onChange }: Props) {
  const [open, setOpen] = useState(false);
  const [showCustom, setShowCustom] = useState(false);
  const [from, setFrom] = useState(start);
  const [to, setTo] = useState(end);
  const ref = useRef<HTMLButtonElement>(null);
  const panelId = useId();
  const isPhone = useShell() === "phone";

  const now = new Date();
  const thisWeek = weekRange(now);
  const thisMonth = monthRange(now);
  const lastMonth = monthRange(new Date(now.getFullYear(), now.getMonth() - 1, 1));
  const current: Preset =
    start === thisWeek.start && end === thisWeek.end
      ? "week"
      : start === thisMonth.start && end === thisMonth.end
        ? "month"
        : start === lastMonth.start && end === lastMonth.end
          ? "last-month"
          : "custom";

  const close = () => setOpen(false);

  // Sheet and popover are different surfaces: close cleanly when the layout flips.
  const wasPhone = useRef(isPhone);
  const openRef = useRef(open);
  openRef.current = open;
  useEffect(() => {
    if (wasPhone.current === isPhone) return;
    wasPhone.current = isPhone;
    if (!openRef.current) return;
    ref.current?.focus();
    setOpen(false);
  }, [isPhone]);

  function openPanel() {
    if (open) return close();
    setFrom(start);
    setTo(end);
    setShowCustom(current === "custom");
    setOpen(true);
  }

  function pick(p: Exclude<Preset, "custom">) {
    const r = p === "week" ? thisWeek : p === "month" ? thisMonth : lastMonth;
    close();
    ref.current?.focus();
    if (r.start !== start || r.end !== end) onChange(r.start, r.end);
  }

  // Custom range: apply once both dates are valid, after a pause. A native date
  // field fires `change` for every intermediate year while typing (0002, 0020,
  // 0202, 2026), so applying immediately would send a request per keystroke;
  // waiting for blur is no good either, the popover may never blur.
  const err = showCustom ? rangeError(from, to) : null;
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  // The period changed from outside the fields (‹ ›, a preset): the draft follows it.
  useEffect(() => {
    setFrom(start);
    setTo(end);
  }, [start, end]);
  useEffect(() => {
    // Not tied to `open`: a range typed just before the popover closes still applies.
    if (!showCustom || err) return;
    if (from === start && to === end) return;
    const t = setTimeout(() => onChangeRef.current(from, to), CUSTOM_DEBOUNCE_MS);
    return () => clearTimeout(t);
  }, [showCustom, err, from, to, start, end]);

  const step = (delta: 1 | -1) => {
    const r = shiftPeriod(start, end, delta);
    onChange(r.start, r.end);
  };

  const row = (p: Preset, label: string, onClick: () => void) => (
    <button
      type="button"
      role="radio"
      aria-checked={current === p}
      aria-current={current === p ? "true" : undefined}
      className={current === p ? "menu-item period-option current" : "menu-item period-option"}
      onClick={onClick}
    >
      <span className="ellipsis">{label}</span>
      {current === p && <IconCheck />}
    </button>
  );

  const panel = (
    <div id={panelId}>
      <div role="radiogroup" aria-label="Period">
        {row("week", "This week", () => pick("week"))}
        {row("month", "This month", () => pick("month"))}
        {row("last-month", "Last month", () => pick("last-month"))}
        {row("custom", "Custom", () => setShowCustom(true))}
      </div>
      {showCustom && (
        <div className="period-custom">
          <label>
            <span>From</span>
            <input
              type="date"
              value={from}
              max={to && !rangeError(to, to) ? to : undefined}
              aria-invalid={err ? true : undefined}
              className={err ? "invalid" : undefined}
              onChange={(e) => setFrom(e.target.value)}
            />
          </label>
          <label>
            <span>To</span>
            <input
              type="date"
              value={to}
              min={from && !rangeError(from, from) ? from : undefined}
              max={MAX_YMD}
              aria-invalid={err ? true : undefined}
              className={err ? "invalid" : undefined}
              onChange={(e) => setTo(e.target.value)}
            />
          </label>
          {err && (
            <div className="period-error" role="alert">
              {err}
            </div>
          )}
        </div>
      )}
    </div>
  );

  return (
    <div className="period-nav" role="group" aria-label="Period">
      <button type="button" className="btn ghost" aria-label="Previous period" onClick={() => step(-1)}>
        <IconChevronLeft />
      </button>
      <button
        ref={ref}
        type="button"
        className="btn ghost period-label"
        aria-haspopup={isPhone ? "dialog" : "true"}
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        onClick={openPanel}
      >
        <span className="ellipsis">{formatPeriod(start, end)}</span>
        <IconChevron />
      </button>
      <button type="button" className="btn ghost" aria-label="Next period" onClick={() => step(1)}>
        <IconChevronRight />
      </button>
      {open &&
        (isPhone ? (
          <BottomSheet title="Period" onClose={close} returnFocusRef={ref}>
            {panel}
          </BottomSheet>
        ) : (
          <Popover anchorRef={ref} onClose={close} align="start" role="dialog" label="Period" className="period-popover">
            {panel}
          </Popover>
        ))}
    </div>
  );
}
