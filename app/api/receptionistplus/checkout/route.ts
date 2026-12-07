// app/api/receptionistplus/checkout/route.ts
//
// Creates a Stripe Checkout Session for a ReceptionistPlus pack:
// - kind 'monthly' (default): mode 'subscription', the pack's minutes are
//   added on every paid invoice (webhook invoice.paid).
// - kind 'topup': mode 'payment', one-off minutes for a company that already
//   has a monthly package and ran out mid-month.
// Separate from the Jedro+ plans checkout in n8n (lib/api/billingClient.ts).

import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { requireCompanyAccess, resolveUserCompany } from '@/lib/auth/apiAuth';
import { forbiddenUnlessOwner } from '@/lib/auth/ownerAccess';
import {
  stripe,
  RECEPTIONISTPLUS_PACKS,
  ReceptionistPlusPackKey,
  ACTIVE_SUBSCRIPTION_STATUSES,
} from '@/lib/receptionistPlusStripe';
import { routing } from '@/i18n/routing';
import type Stripe from 'stripe';

const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL!;
const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY!;

type CheckoutBody = {
  company_id: string;
  pack: ReceptionistPlusPackKey;
  kind?: 'monthly' | 'topup';
  /** App locale, so the owner comes back to the same language. */
  locale?: string;
};

// App locales that Stripe Checkout also speaks.
const STRIPE_LOCALES: Record<string, Stripe.Checkout.SessionCreateParams.Locale> = {
  sl: 'sl',
  en: 'en',
  de: 'de',
  hr: 'hr',
  it: 'it',
};

export async function POST(request: NextRequest) {
  if (!process.env.STRIPE_SECRET_KEY) {
    return NextResponse.json({ ok: false, error: 'Stripe ni konfiguriran' }, { status: 500 });
  }

  let body: CheckoutBody;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ ok: false, error: 'Invalid JSON body' }, { status: 400 });
  }

  const { company_id, pack } = body;
  const kind = body.kind === 'topup' ? 'topup' : 'monthly';
  const locale = (routing.locales as readonly string[]).includes(body.locale ?? '')
    ? (body.locale as string)
    : routing.defaultLocale;

  if (!company_id || !pack || !(pack in RECEPTIONISTPLUS_PACKS)) {
    return NextResponse.json({ ok: false, error: 'company_id and a valid pack are required' }, { status: 400 });
  }

  const authResult = await requireCompanyAccess(request, company_id);
  if ('response' in authResult) return authResult.response;

  const { user } = authResult;
  const { uuid: companyUuid } = await resolveUserCompany(user.id);
  if (!companyUuid) {
    return NextResponse.json({ ok: false, error: 'Company ni najdena' }, { status: 400 });
  }

  const notOwner = await forbiddenUnlessOwner(user.id, companyUuid);
  if (notOwner) return notOwner;

  const packConfig = RECEPTIONISTPLUS_PACKS[pack];
  const priceId = kind === 'monthly' ? packConfig.monthlyPriceId : packConfig.priceId;
  if (!priceId) {
    return NextResponse.json(
      { ok: false, error: 'Cene niso konfigurirane. Kontaktirajte administratorja.' },
      { status: 503 }
    );
  }

  const admin = createClient(supabaseUrl, serviceRoleKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  });

  const { data: company } = await admin
    .from('companies')
    .select('slug')
    .eq('id', companyUuid)
    .maybeSingle();

  const companySlug = company?.slug as string | undefined;
  if (!companySlug) {
    return NextResponse.json({ ok: false, error: 'Company slug ni najden' }, { status: 400 });
  }

  const { data: subscription } = await admin
    .from('receptionist_subscriptions')
    .select('stripe_customer_id, status')
    .eq('company_slug', companySlug)
    .maybeSingle();
  const hasMonthly = !!subscription && ACTIVE_SUBSCRIPTION_STATUSES.includes(subscription.status as string);

  // Switching or cancelling goes through the Stripe portal, so a second
  // subscription can't be started by double-clicking; top-ups only on top
  // of a monthly package.
  if (kind === 'monthly' && hasMonthly) {
    return NextResponse.json({ ok: false, error: 'already_subscribed' }, { status: 409 });
  }
  if (kind === 'topup' && !hasMonthly) {
    return NextResponse.json({ ok: false, error: 'no_subscription' }, { status: 409 });
  }
  const existingCustomer = (subscription?.stripe_customer_id as string | undefined) || undefined;

  const origin = request.headers.get('origin') ?? process.env.NEXT_PUBLIC_APP_URL ?? '';

  // STRIPE_AUTOMATIC_TAX=1 once Stripe Tax is set up in the dashboard (it
  // fails without it): VAT by the buyer's country, reverse charge for a valid
  // EU VAT number the buyer enters, billing address, and an invoice.
  const automaticTax = process.env.STRIPE_AUTOMATIC_TAX === '1';
  const tax: Partial<Stripe.Checkout.SessionCreateParams> = automaticTax
    ? {
        automatic_tax: { enabled: true },
        tax_id_collection: { enabled: true },
        billing_address_collection: 'required',
        ...(existingCustomer ? { customer_update: { address: 'auto', name: 'auto' } } : {}),
      }
    : {};

  const metadata = {
    product: kind === 'monthly' ? 'receptionistplus_subscription' : 'receptionistplus_credits',
    company_slug: companySlug,
    pack,
    credits: String(packConfig.credits),
  };

  const common: Stripe.Checkout.SessionCreateParams = {
    ...tax,
    line_items: [{ price: priceId, quantity: 1 }],
    locale: STRIPE_LOCALES[locale] ?? 'auto',
    success_url: `${origin}/${locale}/receptionist-plus?tab=krediti&checkout=success`,
    cancel_url: `${origin}/${locale}/receptionist-plus?tab=krediti&checkout=canceled`,
    metadata,
    ...(existingCustomer ? { customer: existingCustomer } : {}),
  };

  const session =
    kind === 'monthly'
      ? await stripe.checkout.sessions.create({
          ...common,
          mode: 'subscription',
          // The webhook reads these from the subscription and its invoices.
          subscription_data: { metadata },
        })
      : await stripe.checkout.sessions.create({
          ...common,
          mode: 'payment',
          // STRIPE_AUTOMATIC_TAX=1 once Stripe Tax is set up: VAT by country,
          // reverse charge for an EU VAT number, and an invoice.
          ...(automaticTax
            ? { invoice_creation: { enabled: true }, ...(existingCustomer ? {} : { customer_creation: 'always' as const }) }
            : {}),
        });

  return NextResponse.json({ ok: true, checkout_url: session.url });
}
