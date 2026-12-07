// app/api/webhooks/receptionistplus-stripe/route.ts
//
// Stripe webhook receiver for ReceptionistPlus: one-off top-ups
// (checkout.session.completed), monthly packages (invoice.paid adds the
// month's minutes; customer.subscription.* keeps receptionist_subscriptions
// in sync). Separate endpoint from the subscription/plans Stripe flow
// (which lives in n8n) — this app owns signature verification and the
// resulting Supabase writes directly for this product line only.

import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { stripe, creditsForPriceId, packForMonthlyPriceId } from '@/lib/receptionistPlusStripe';
import type Stripe from 'stripe';

const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL!;
const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY!;

function adminClient() {
  return createClient(supabaseUrl, serviceRoleKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
}

async function handleCheckoutCompleted(session: Stripe.Checkout.Session) {
  if (session.metadata?.product !== 'receptionistplus_credits') return;

  const companySlug = session.metadata?.company_slug;
  if (!companySlug) {
    console.error('[receptionistplus-webhook] checkout.session.completed missing company_slug metadata', session.id);
    return;
  }

  // Prefer the credits amount from metadata (set at Checkout creation time);
  // fall back to a price-id lookup in case metadata is ever missing.
  let credits = Number(session.metadata?.credits);
  if (!credits) {
    const lineItems = await stripe.checkout.sessions.listLineItems(session.id, { limit: 1 });
    credits = creditsForPriceId(lineItems.data[0]?.price?.id) ?? 0;
  }
  if (!credits || credits <= 0) {
    console.error('[receptionistplus-webhook] could not resolve credits for session', session.id);
    return;
  }

  const admin = adminClient();

  // One transaction: duplicate check, balance increment, log row
  // (migration 1790500000). Falls back to the old steps until it exists.
  const { error: rpcError } = await admin.rpc('receptionist_add_purchase', {
    p_company_slug: companySlug,
    p_credits: credits,
    p_checkout_session: session.id,
    p_note: `Stripe payment_intent: ${session.payment_intent ?? 'n/a'}`,
  });
  if (!rpcError) return;
  if (rpcError.code !== 'PGRST202') {
    console.error('[receptionistplus-webhook] receptionist_add_purchase failed', rpcError);
    throw new Error('credit top-up failed');
  }

  // Idempotency guard against Stripe's at-least-once delivery.
  const { data: existing } = await admin
    .from('receptionist_credit_transactions')
    .select('id')
    .eq('stripe_checkout_session', session.id)
    .maybeSingle();

  if (existing) {
    return;
  }

  const { data: balanceRow } = await admin
    .from('receptionist_credits')
    .select('balance_credits')
    .eq('company_slug', companySlug)
    .maybeSingle();

  const currentBalance = Number(balanceRow?.balance_credits ?? 0);
  const newBalance = currentBalance + credits;

  const { error: txError } = await admin.from('receptionist_credit_transactions').insert({
    company_slug: companySlug,
    delta_credits: credits,
    balance_after: newBalance,
    type: 'purchase',
    stripe_checkout_session: session.id,
    note: `Stripe payment_intent: ${session.payment_intent ?? 'n/a'}`,
  });

  if (txError) {
    console.error('[receptionistplus-webhook] failed to insert transaction', txError);
    return;
  }

  const { error: balanceError } = await admin
    .from('receptionist_credits')
    .upsert({ company_slug: companySlug, balance_credits: newBalance, updated_at: new Date().toISOString() });

  if (balanceError) {
    console.error('[receptionistplus-webhook] failed to update balance', balanceError);
  }
}

const SUBSCRIPTION_PRODUCT = 'receptionistplus_subscription';

function priceIdOf(price: string | Stripe.Price | null | undefined): string | null {
  if (!price) return null;
  return typeof price === 'string' ? price : price.id;
}

/** A paid month of a monthly package: add its minutes (idempotent per invoice). */
async function handleInvoicePaid(invoice: Stripe.Invoice) {
  const details = invoice.parent?.subscription_details;
  if (details?.metadata?.product !== SUBSCRIPTION_PRODUCT) return;

  // First month and every renewal. A mid-month pack switch (proration
  // invoice) adds nothing: the new pack's minutes come with the next renewal.
  if (invoice.billing_reason !== 'subscription_create' && invoice.billing_reason !== 'subscription_cycle') return;

  const companySlug = details.metadata?.company_slug;
  if (!companySlug || !invoice.id) {
    console.error('[receptionistplus-webhook] invoice.paid missing company_slug', invoice.id);
    return;
  }

  // The pack the invoice actually charged (it may have been switched in the
  // portal since the subscription metadata was written).
  let credits: number | null = null;
  for (const line of invoice.lines?.data ?? []) {
    credits = creditsForPriceId(priceIdOf(line.pricing?.price_details?.price));
    if (credits) break;
  }
  credits = credits ?? (Number(details.metadata?.credits) || null);
  if (!credits) {
    console.error('[receptionistplus-webhook] could not resolve credits for invoice', invoice.id);
    return;
  }

  const { error } = await adminClient().rpc('receptionist_add_subscription_credits', {
    p_company_slug: companySlug,
    p_credits: credits,
    p_invoice_id: invoice.id,
    p_note: `Stripe invoice: ${invoice.id}`,
  });
  if (error) {
    console.error('[receptionistplus-webhook] receptionist_add_subscription_credits failed', error);
    throw new Error('subscription top-up failed');
  }
}

/** Keep receptionist_subscriptions in step with Stripe (created, switched, cancelled). */
async function handleSubscriptionChanged(sub: Stripe.Subscription) {
  if (sub.metadata?.product !== SUBSCRIPTION_PRODUCT) return;
  const companySlug = sub.metadata?.company_slug;
  if (!companySlug) {
    console.error('[receptionistplus-webhook] subscription missing company_slug', sub.id);
    return;
  }

  const item = sub.items?.data?.[0];
  const pack = packForMonthlyPriceId(priceIdOf(item?.price)) ?? sub.metadata?.pack ?? 'start';
  const customerId = typeof sub.customer === 'string' ? sub.customer : sub.customer.id;

  const admin = adminClient();
  // A company has one row; a newer subscription replaces an ended one, but a
  // late event for an old subscription must not overwrite the current one.
  const { data: existing } = await admin
    .from('receptionist_subscriptions')
    .select('stripe_subscription_id, status')
    .eq('company_slug', companySlug)
    .maybeSingle();
  if (
    existing &&
    existing.stripe_subscription_id !== sub.id &&
    existing.status !== 'canceled' &&
    existing.status !== 'incomplete_expired'
  ) {
    return;
  }

  const { error } = await admin.from('receptionist_subscriptions').upsert(
    {
      company_slug: companySlug,
      stripe_customer_id: customerId,
      stripe_subscription_id: sub.id,
      pack,
      status: sub.status,
      current_period_end: item?.current_period_end ? new Date(item.current_period_end * 1000).toISOString() : null,
      cancel_at_period_end: sub.cancel_at_period_end || !!sub.cancel_at,
      updated_at: new Date().toISOString(),
    },
    { onConflict: 'company_slug' }
  );
  if (error) {
    console.error('[receptionistplus-webhook] failed to save subscription', error);
    throw new Error('subscription sync failed');
  }
}

export async function POST(request: NextRequest) {
  const webhookSecret = process.env.STRIPE_RECEPTIONISTPLUS_WEBHOOK_SECRET;
  const signature = request.headers.get('stripe-signature');

  if (!webhookSecret || !signature) {
    return NextResponse.json({ ok: false, error: 'Webhook not configured' }, { status: 500 });
  }

  const rawBody = await request.text();

  let event: Stripe.Event;
  try {
    event = stripe.webhooks.constructEvent(rawBody, signature, webhookSecret);
  } catch (err) {
    console.error('[receptionistplus-webhook] signature verification failed', err);
    return NextResponse.json({ ok: false, error: 'Invalid signature' }, { status: 400 });
  }

  try {
    switch (event.type) {
      case 'checkout.session.completed':
        await handleCheckoutCompleted(event.data.object as Stripe.Checkout.Session);
        break;
      case 'invoice.paid':
        await handleInvoicePaid(event.data.object as Stripe.Invoice);
        break;
      case 'customer.subscription.created':
      case 'customer.subscription.updated':
      case 'customer.subscription.deleted':
        await handleSubscriptionChanged(event.data.object as Stripe.Subscription);
        break;
    }
  } catch {
    // 500 → Stripe retries; every handler is idempotent.
    return NextResponse.json({ ok: false, error: 'processing_failed' }, { status: 500 });
  }

  return NextResponse.json({ ok: true });
}
