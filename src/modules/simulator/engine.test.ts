import { describe, expect, it } from 'vitest';
import { simulate } from './engine.js';

const base = {
  monthlyNetIncomeCents: 200_000,
  spendPct: 0.5,
  savePct: 0.2,
  investPct: 0.3,
  startCashCents: 0,
  startPortfolioCents: 0,
  annualReturn: 0,
  annualInflation: 0,
  horizonYears: 1,
};

describe('simulate', () => {
  it('with 0% return, portfolio equals contributions', () => {
    const r = simulate(base);
    expect(r.points).toHaveLength(13);
    expect(r.final.portfolioCents).toBe(12 * 60_000);
    expect(r.final.cashCents).toBe(12 * 40_000);
    expect(r.final.contributedCents).toBe(12 * 60_000);
  });

  it('compounds monthly so a lump sum grows by the annual rate in 12 months', () => {
    const r = simulate({ ...base, investPct: 0, savePct: 0.5, startPortfolioCents: 1_000_000, annualReturn: 0.06 });
    expect(r.final.portfolioCents).toBe(1_060_000);
  });

  it('deflates net worth by inflation', () => {
    const r = simulate({ ...base, monthlyNetIncomeCents: 0, startCashCents: 1_020_000, annualInflation: 0.02 });
    expect(r.final.netWorthRealCents).toBe(1_000_000);
  });

  it('rejects splits that do not add up to 100%', () => {
    expect(() => simulate({ ...base, spendPct: 0.6 })).toThrow(RangeError);
  });

  it('warns when spending is below real fixed expenses', () => {
    const r = simulate({ ...base, fixedMonthlyExpensesCents: 150_000 });
    expect(r.warnings).toContain('SPEND_BELOW_FIXED_EXPENSES');
  });
});
