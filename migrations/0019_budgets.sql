-- Budgets on a client or a board: a limit in hours (stored as seconds) or in money
-- (minor units of the client's currency), for all time or per calendar month.
-- All three NULL = no budget. Additive: nothing existing changes.
ALTER TABLE clients ADD COLUMN budget_kind TEXT CHECK (budget_kind IN ('hours', 'money'));
ALTER TABLE clients ADD COLUMN budget_amount INTEGER CHECK (budget_amount IS NULL OR budget_amount > 0);
ALTER TABLE clients ADD COLUMN budget_period TEXT CHECK (budget_period IN ('total', 'month'));
ALTER TABLE boards ADD COLUMN budget_kind TEXT CHECK (budget_kind IN ('hours', 'money'));
ALTER TABLE boards ADD COLUMN budget_amount INTEGER CHECK (budget_amount IS NULL OR budget_amount > 0);
ALTER TABLE boards ADD COLUMN budget_period TEXT CHECK (budget_period IN ('total', 'month'));
