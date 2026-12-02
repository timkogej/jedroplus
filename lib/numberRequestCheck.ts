// lib/numberRequestCheck.ts
//
// Checks the company details in a Receptionist+ number request, in the form
// and again in the API. The provider rejects an order without a real
// address, and a request once came in with the tax number typed into the
// address field and an 11-digit number as the tax number (2026-12-02).

import { parseVat } from '@/lib/vat';

/** A street or place name and a house number or postcode, not just digits. */
export function isPlausibleAddress(raw: string): boolean {
  const text = raw.trim();
  return text.length >= 5 && /\p{L}{3,}/u.test(text) && /\d/.test(text);
}

/** Slovenian tax number: 8 digits, mod 11 check digit. */
function siCheckDigitOk(digits: string): boolean {
  const weights = [8, 7, 6, 5, 4, 3, 2];
  const sum = weights.reduce((s, w, i) => s + w * Number(digits[i]), 0);
  const control = 11 - (sum % 11);
  if (control === 11) return false;
  return (control === 10 ? 0 : control) === Number(digits[7]);
}

/** Croatian OIB: 11 digits, ISO 7064 MOD 11,10. */
function hrCheckDigitOk(digits: string): boolean {
  let a = 10;
  for (let i = 0; i < 10; i++) {
    a = (a + Number(digits[i])) % 10;
    if (a === 0) a = 10;
    a = (a * 2) % 11;
  }
  const control = 11 - a;
  return (control === 10 ? 0 : control) === Number(digits[10]);
}

/**
 * Empty is fine (the field is optional). Otherwise an EU VAT number in the
 * format of its country: with a prefix ("SI12345678", "ATU12345678"), or
 * without one in the format of the company's country or the number's
 * country. Slovenian and Croatian numbers must also pass their check digit.
 */
export function isPlausibleVat(raw: string, countries: Array<string | null | undefined>): boolean {
  if (!raw.trim()) return true;
  const candidates = [...countries, null];
  return candidates.some((country) => {
    const vat = parseVat(raw, country);
    if (!vat) return false;
    if (vat.country === 'SI') return siCheckDigitOk(vat.number);
    if (vat.country === 'HR') return hrCheckDigitOk(vat.number);
    return true;
  });
}
