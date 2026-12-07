-- Receptionist+ monthly packages (Zagon / Standard / Profi as a Stripe
-- subscription instead of one-off credit packs).
--
-- receptionist_subscriptions: one row per company, kept in sync by the
-- Stripe webhook (customer.subscription.*). Only the service role touches it.
--
-- receptionist_add_subscription_credits: adds a paid month's minutes,
-- idempotent per Stripe invoice id (stored in stripe_checkout_session, the
-- column receptionist_add_purchase already uses for its duplicate check).
-- Unused minutes carry over to the next month.

BEGIN;

CREATE TABLE IF NOT EXISTS receptionist_subscriptions (
    company_slug text PRIMARY KEY,
    stripe_customer_id text NOT NULL,
    stripe_subscription_id text NOT NULL UNIQUE,
    pack text NOT NULL,                       -- zagon | standard | profi
    status text NOT NULL,                     -- Stripe subscription status
    current_period_end timestamptz,
    cancel_at_period_end boolean NOT NULL DEFAULT false,
    updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE receptionist_subscriptions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON receptionist_subscriptions FROM anon, authenticated;

CREATE OR REPLACE FUNCTION receptionist_add_subscription_credits(
  p_company_slug text,
  p_credits numeric,
  p_invoice_id text,
  p_note text DEFAULT NULL
)
RETURNS numeric
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  new_balance numeric;
BEGIN
  IF p_credits IS NULL OR p_credits <= 0 THEN
    RAISE EXCEPTION 'credits must be positive';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('receptionist_purchase:' || p_invoice_id));

  IF EXISTS (
    SELECT 1 FROM receptionist_credit_transactions WHERE stripe_checkout_session = p_invoice_id
  ) THEN
    RETURN NULL;
  END IF;

  INSERT INTO receptionist_credits (company_slug, balance_credits, updated_at)
  VALUES (p_company_slug, p_credits, now())
  ON CONFLICT (company_slug) DO UPDATE
    SET balance_credits = receptionist_credits.balance_credits + EXCLUDED.balance_credits,
        updated_at = now()
  RETURNING balance_credits INTO new_balance;

  INSERT INTO receptionist_credit_transactions
    (company_slug, delta_credits, balance_after, type, stripe_checkout_session, note)
  VALUES
    (p_company_slug, p_credits, new_balance, 'subscription', p_invoice_id, p_note);

  RETURN new_balance;
END $$;
REVOKE ALL ON FUNCTION receptionist_add_subscription_credits(text, numeric, text, text) FROM PUBLIC, anon, authenticated;

COMMIT;

-- Rollback:
--   DROP FUNCTION IF EXISTS receptionist_add_subscription_credits(text, numeric, text, text);
--   DROP TABLE IF EXISTS receptionist_subscriptions;
