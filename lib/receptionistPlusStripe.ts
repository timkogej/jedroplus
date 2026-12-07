// lib/receptionistPlusStripe.ts
//
// Stripe client + pack config for ReceptionistPlus. Each pack is sold as a
// monthly subscription (minutes added on every paid invoice) and, for
// subscribers who run out mid-month, as a one-off top-up. Deliberately
// separate from the Jedro+ plans Stripe flow (handled entirely by n8n) and
// from POS.

import Stripe from 'stripe';

const secretKey = process.env.STRIPE_SECRET_KEY;

export const stripe = new Stripe(secretKey ?? '', {
  apiVersion: '2026-07-29.dahlia',
});

export type ReceptionistPlusPackKey = 'zagon' | 'standard' | 'profi';

export const RECEPTIONISTPLUS_PACKS: Record<
  ReceptionistPlusPackKey,
  {
    label: string;
    credits: number;
    /** One-off top-up price. */
    priceId: string | undefined;
    /** Recurring monthly price (same amount as the top-up). */
    monthlyPriceId: string | undefined;
  }
> = {
  zagon: {
    label: 'Zagon',
    credits: 100,
    priceId: process.env.STRIPE_RECEPTIONISTPLUS_ZAGON_PRICE_ID,
    monthlyPriceId: process.env.STRIPE_RECEPTIONISTPLUS_ZAGON_MONTHLY_PRICE_ID,
  },
  standard: {
    label: 'Standard',
    credits: 300,
    priceId: process.env.STRIPE_RECEPTIONISTPLUS_STANDARD_PRICE_ID,
    monthlyPriceId: process.env.STRIPE_RECEPTIONISTPLUS_STANDARD_MONTHLY_PRICE_ID,
  },
  profi: {
    label: 'Profi',
    credits: 750,
    priceId: process.env.STRIPE_RECEPTIONISTPLUS_PROFI_PRICE_ID,
    monthlyPriceId: process.env.STRIPE_RECEPTIONISTPLUS_PROFI_MONTHLY_PRICE_ID,
  },
};

/** Reverse lookup used by the webhook handler: Stripe Price ID -> credit amount. */
export function creditsForPriceId(priceId: string | null | undefined): number | null {
  if (!priceId) return null;
  for (const pack of Object.values(RECEPTIONISTPLUS_PACKS)) {
    if (pack.priceId === priceId || pack.monthlyPriceId === priceId) return pack.credits;
  }
  return null;
}

/** Monthly Stripe Price ID -> pack key (the owner can switch packs in the portal). */
export function packForMonthlyPriceId(priceId: string | null | undefined): ReceptionistPlusPackKey | null {
  if (!priceId) return null;
  for (const [key, pack] of Object.entries(RECEPTIONISTPLUS_PACKS)) {
    if (pack.monthlyPriceId === priceId) return key as ReceptionistPlusPackKey;
  }
  return null;
}

/** Subscription statuses that count as "has a monthly package". */
export const ACTIVE_SUBSCRIPTION_STATUSES = ['active', 'trialing', 'past_due'];
