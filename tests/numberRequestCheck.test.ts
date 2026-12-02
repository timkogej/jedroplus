// Preverjanje naslova in davčne v zahtevi za številko Receptionist+.
import { describe, expect, it } from 'vitest';
import { isPlausibleAddress, isPlausibleVat } from '@/lib/numberRequestCheck';

describe('isPlausibleAddress', () => {
  it('sprejme pravi naslov', () => {
    expect(isPlausibleAddress('Slovenska cesta 1, 1000 Ljubljana')).toBe(true);
    expect(isPlausibleAddress('Brezovica 5')).toBe(true);
    expect(isPlausibleAddress('Mariahilfer Straße 12, 1060 Wien')).toBe(true);
  });
  it('zavrne samo številke ali samo besedilo', () => {
    expect(isPlausibleAddress('63366444')).toBe(false); // zahteva 2. 12. 2026
    expect(isPlausibleAddress('Ljubljana')).toBe(false);
    expect(isPlausibleAddress('a 1')).toBe(false);
  });
});

describe('isPlausibleVat', () => {
  it('prazno je v redu', () => {
    expect(isPlausibleVat('', ['SI'])).toBe(true);
  });
  it('slovenska s kontrolno števko', () => {
    expect(isPlausibleVat('63366444', ['SI', 'AT'])).toBe(true);
    expect(isPlausibleVat('SI 6336 6444', ['AT'])).toBe(true);
    expect(isPlausibleVat('63366445', ['SI'])).toBe(false);
  });
  it('zavrne 11 števk za slovensko podjetje z avstrijsko številko', () => {
    expect(isPlausibleVat('30575476433', ['SI', 'AT'])).toBe(false); // zahteva 2. 12. 2026
  });
  it('avstrijska in hrvaška', () => {
    expect(isPlausibleVat('ATU12345678', ['SI'])).toBe(true);
    expect(isPlausibleVat('U12345678', ['AT'])).toBe(true);
    expect(isPlausibleVat('12345678', ['AT'])).toBe(false);
    expect(isPlausibleVat('HR94577403194', ['SI'])).toBe(true);
    expect(isPlausibleVat('HR94577403195', ['SI'])).toBe(false);
  });
});
