-- The renewal a yearly subscriber was already told about (lib/renewalEmail.ts): its date.
ALTER TABLE billing_subscriptions ADD COLUMN renewal_notice_for TEXT;
