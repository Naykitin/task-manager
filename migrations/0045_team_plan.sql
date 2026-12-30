-- Which paid plan a subscription is for (shared/plans.ts): Pro or Team.
ALTER TABLE billing_subscriptions ADD COLUMN plan TEXT NOT NULL DEFAULT 'pro' CHECK (plan IN ('pro', 'team'));
-- While a plan change is being paid (routes/billing.ts change): no second one until then.
ALTER TABLE billing_subscriptions ADD COLUMN change_until TEXT;
