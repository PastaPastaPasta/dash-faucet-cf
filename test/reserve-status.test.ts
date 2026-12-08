import { describe, expect, it } from 'vitest';
import { reserveCoverage } from '../public/reserve-status.js';

describe('reserve coverage at the reported daily payout budget', () => {
  it('requires at least a full day for a healthy reserve', () => {
    expect(reserveCoverage(1, 100_000_000, 'tDASH').state).toBe('good');
    expect(reserveCoverage(0.99999999, 100_000_000, 'tDASH').state).toBe('warn');
    expect(reserveCoverage(0, 100_000_000, 'tDASH').state).toBe('warn');
  });

  it('does not infer health from missing or malformed balances and budgets', () => {
    for (const balance of [NaN, Infinity, -1]) {
      expect(reserveCoverage(balance, 100_000_000, 'DASH')).toEqual({ state: 'unknown', label: 'Balance unavailable' });
    }
    for (const budget of [undefined, NaN, Infinity, 0, -1]) {
      expect(reserveCoverage(1000, budget, 'DASH')).toEqual({ state: 'unknown', label: 'Daily payout budget unavailable' });
    }
  });

  it('names the threshold and network currency without rounding a low balance up', () => {
    expect(reserveCoverage(0.00000002, 3, 'tDASH')).toEqual({ state: 'warn', label: 'Under a day of payouts · 0.00000003 tDASH/day' });
  });

  it('prefers the measured runway, warning below the configured days', () => {
    expect(reserveCoverage(5000, 50_000_000_000, 'tDASH', { days: 38.4, warnDays: 7 })).toEqual({
      state: 'good', label: "About 38.4 days left at the past week's rate",
    });
    expect(reserveCoverage(800, 50_000_000_000, 'tDASH', { days: 6.2, warnDays: 7 }).state).toBe('warn');
    // Plenty of days at a slow rate, but not a full day at the budget.
    expect(reserveCoverage(100, 50_000_000_000, 'tDASH', { days: 30, warnDays: 7 }).state).toBe('warn');
  });

  it('falls back to the budget when there is no runway yet', () => {
    expect(reserveCoverage(1, 100_000_000, 'tDASH', { days: undefined, warnDays: 7 }).label).toBe('Covers a day of payouts · 1 tDASH/day');
  });

  it('warns below the reserve threshold, however long the runway', () => {
    expect(reserveCoverage(2400, 50_000_000_000, 'tDASH', { days: 30, warnDays: 7, warnBelowSats: 250_000_000_000 })).toEqual({
      state: 'warn', label: "About 30 days left at the past week's rate · Below the 2,500 tDASH reserve alarm",
    });
    expect(reserveCoverage(2600, 50_000_000_000, 'tDASH', { days: 30, warnDays: 7, warnBelowSats: 250_000_000_000 }).state).toBe('good');
    expect(reserveCoverage(2400, 50_000_000_000, 'tDASH', { warnBelowSats: 250_000_000_000 })).toEqual({
      state: 'warn', label: 'Below the 2,500 tDASH reserve alarm',
    });
  });
});
