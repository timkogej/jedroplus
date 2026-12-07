// app/api/receptionistplus/portal/route.ts
//
// Opens the Stripe customer portal for the company's Receptionist+ monthly
// package: switch pack, change the card, see invoices, cancel. Owner only.

import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { authenticateRequest, resolveUserCompany } from '@/lib/auth/apiAuth';
import { forbiddenUnlessOwner } from '@/lib/auth/ownerAccess';
import { stripe } from '@/lib/receptionistPlusStripe';
import { routing } from '@/i18n/routing';

const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL!;
const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY!;

export async function POST(request: NextRequest) {
  if (!process.env.STRIPE_SECRET_KEY) {
    return NextResponse.json({ ok: false, error: 'Stripe ni konfiguriran' }, { status: 500 });
  }

  const authResult = await authenticateRequest(request);
  if ('response' in authResult) return authResult.response;

  const { user } = authResult;
  const { uuid: companyUuid } = await resolveUserCompany(user.id);
  if (!companyUuid) {
    return NextResponse.json({ ok: false, error: 'Company ni najdena' }, { status: 400 });
  }

  const notOwner = await forbiddenUnlessOwner(user.id, companyUuid);
  if (notOwner) return notOwner;

  let locale: string = routing.defaultLocale;
  try {
    const body = await request.json();
    if ((routing.locales as readonly string[]).includes(body?.locale)) locale = body.locale;
  } catch {
    // no body: default locale
  }

  const admin = createClient(supabaseUrl, serviceRoleKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
  const { data: company } = await admin.from('companies').select('slug').eq('id', companyUuid).maybeSingle();
  const companySlug = company?.slug as string | undefined;
  if (!companySlug) {
    return NextResponse.json({ ok: false, error: 'Company slug ni najden' }, { status: 400 });
  }

  const { data: subscription } = await admin
    .from('receptionist_subscriptions')
    .select('stripe_customer_id')
    .eq('company_slug', companySlug)
    .maybeSingle();
  const customerId = subscription?.stripe_customer_id as string | undefined;
  if (!customerId) {
    return NextResponse.json({ ok: false, error: 'no_subscription' }, { status: 404 });
  }

  const origin = request.headers.get('origin') ?? process.env.NEXT_PUBLIC_APP_URL ?? '';
  const session = await stripe.billingPortal.sessions.create({
    customer: customerId,
    return_url: `${origin}/${locale}/receptionist-plus?tab=krediti`,
    locale: locale as 'sl' | 'en' | 'de' | 'hr' | 'it',
    // Optional: a portal configuration that offers only the three monthly
    // Receptionist+ prices for switching (Stripe dashboard → Customer portal).
    ...(process.env.STRIPE_RECEPTIONISTPLUS_PORTAL_CONFIG_ID
      ? { configuration: process.env.STRIPE_RECEPTIONISTPLUS_PORTAL_CONFIG_ID }
      : {}),
  });

  return NextResponse.json({ ok: true, url: session.url });
}
