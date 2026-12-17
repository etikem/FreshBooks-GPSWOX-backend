import { describe, it, expect } from 'vitest';
import { extractAtNumber, extractInvoiceNumbers, toE164 } from '../src/services/bank-import.service';
import { decideAccess } from '../src/services/balance.engine';

describe('bank import – recognition', () => {
  it('finds invoice numbers written by clients', () => {
    expect(extractInvoiceNumbers('invoice 012220')).toEqual(['012220']);
    expect(extractInvoiceNumbers('INV-12220')).toEqual(['012220']);
    expect(extractInvoiceNumbers('Factuur nr 013861')).toEqual(['013861']);
    expect(extractInvoiceNumbers('fact#13462')).toEqual(['013462']);
    expect(extractInvoiceNumbers('betaling 012345 maand dec')).toEqual(['012345']);
  });
  it('does not take random numbers as invoice numbers', () => {
    expect(extractInvoiceNumbers('ref 1234567890')).toEqual([]);
    expect(extractInvoiceNumbers('POS 20261201 0123456')).toEqual([]);
    expect(extractInvoiceNumbers('salary 0123')).toEqual([]);
  });
  it('AT-number still wins as before', () => {
    expect(extractAtNumber('Factuur nr 013861 AT-1216805')).toBe('1216805');
  });
});

describe('notify – phone numbers', () => {
  it('normalises Curaçao numbers', () => {
    expect(toE164('5668720')).toBe('+59995668720');
    expect(toE164('+5999 566-8720')).toBe('+59995668720');
    expect(toE164('005999 6753000')).toBe('+59996753000');
    expect(toE164('+297 5601234')).toBe('+2975601234');
    expect(toE164('123')).toBeNull();
  });
});

describe('prepaid anchor → expiry', () => {
  it('6 months paid on 15 Dec → access until 10 July (anchor = +5 months)', () => {
    const anchor = new Date('2027-05-15T12:00:00Z'); // effectivePaidAt + (6-1) months
    const d = decideAccess({ isUnlimited: false, latestPaymentAt: anchor, now: new Date('2026-12-17T00:00:00Z') });
    expect(d.effectiveAccessExpiresAt?.toISOString()).toBe('2027-06-10T08:00:00.000Z');
  });
});
