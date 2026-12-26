-- Subscriptions. Stripe holds the cards and the billing; this only mirrors what Stripe reports.
ALTER TABLE users ADD COLUMN stripe_customer_id TEXT;
ALTER TABLE users ADD COLUMN stripe_subscription_id TEXT;
ALTER TABLE users ADD COLUMN sub_status TEXT;
ALTER TABLE users ADD COLUMN period_start INTEGER;
ALTER TABLE users ADD COLUMN period_end INTEGER;
ALTER TABLE users ADD COLUMN cancel_at_period_end INTEGER NOT NULL DEFAULT 0;
-- 1 when the subscription above belongs to Stripe's live mode, 0 for test mode. Test subscriptions count for nothing on a live site.
ALTER TABLE users ADD COLUMN sub_live INTEGER NOT NULL DEFAULT 0;
CREATE UNIQUE INDEX users_stripe_customer ON users (stripe_customer_id) WHERE stripe_customer_id IS NOT NULL;

-- Every webhook event already handled, so a repeated delivery does nothing.
CREATE TABLE stripe_events (id TEXT PRIMARY KEY, type TEXT NOT NULL, received_at INTEGER NOT NULL);

-- One row per paid invoice. The paid pool may spend only what these rows have funded.
CREATE TABLE payments (
  invoice_id TEXT PRIMARY KEY,
  customer_id TEXT,
  funded_micro INTEGER NOT NULL,
  paid_at INTEGER NOT NULL,
  livemode INTEGER NOT NULL DEFAULT 0,
  refunded INTEGER NOT NULL DEFAULT 0,
  -- The charge whose refund or dispute took this payment back, so the same charge never takes back two.
  reversed_by TEXT
);
CREATE INDEX payments_customer ON payments (customer_id, paid_at);

-- While payments are in test mode, only these addresses may subscribe.
CREATE TABLE testers (email TEXT PRIMARY KEY);
