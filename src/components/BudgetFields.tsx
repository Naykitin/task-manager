import type { BudgetSetting } from "../../shared/types.ts";
import { minorToInput, parseMoneyToMinor } from "../format.ts";

/** The editable form of a budget: kind "" = none; amount as typed (hours, or money in the currency). */
export interface BudgetDraft {
  kind: "" | "hours" | "money";
  amount: string;
  period: "total" | "month";
}

export function draftOf(b: BudgetSetting | null | undefined, currency: string | undefined): BudgetDraft {
  if (!b) return { kind: "", amount: "", period: "total" };
  return {
    kind: b.kind,
    amount: b.kind === "hours" ? String(b.hours ?? "") : minorToInput(b.amount_minor, currency),
    period: b.period,
  };
}

/** null = remove the budget; undefined = the amount does not parse (keep Save disabled). */
export function budgetOf(d: BudgetDraft, currency: string | undefined): BudgetSetting | null | undefined {
  if (d.kind === "") return null;
  if (d.kind === "hours") {
    const h = Number(d.amount.replace(",", "."));
    return Number.isFinite(h) && h > 0 ? { kind: "hours", hours: h, period: d.period } : undefined;
  }
  const minor = currency ? parseMoneyToMinor(d.amount, currency) : null;
  return minor && minor > 0 ? { kind: "money", amount_minor: minor, period: d.period } : undefined;
}

interface Props {
  value: BudgetDraft;
  onChange: (d: BudgetDraft) => void;
  /** The currency a money budget is counted in; no currency = money is not offered. */
  currency?: string;
}

/** Budget: none / hours / money, an amount, and whether it is for all time or per month. */
export function BudgetFields({ value, onChange, currency }: Props) {
  const set = (patch: Partial<BudgetDraft>) => onChange({ ...value, ...patch });
  return (
    <div className="budget-fields" role="group" aria-label="Budget">
      <select aria-label="Budget kind" value={value.kind} onChange={(e) => set({ kind: e.target.value as BudgetDraft["kind"] })}>
        <option value="">No budget</option>
        <option value="hours">Hours</option>
        {currency && <option value="money">Money ({currency})</option>}
      </select>
      {value.kind !== "" && (
        <>
          <input
            aria-label={value.kind === "hours" ? "Budget in hours" : `Budget in ${currency}`}
            inputMode="decimal"
            placeholder={value.kind === "hours" ? "e.g. 40" : "e.g. 2000"}
            value={value.amount}
            onChange={(e) => set({ amount: e.target.value })}
          />
          <select aria-label="Budget period" value={value.period} onChange={(e) => set({ period: e.target.value as BudgetDraft["period"] })}>
            <option value="total">in total</option>
            <option value="month">per month</option>
          </select>
        </>
      )}
    </div>
  );
}
