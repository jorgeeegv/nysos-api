/**
 * Allocation simulator: projects net worth month by month for a given split of
 * net income between spending, cash savings and investment.
 *
 *   C(t+1) = C(t) * (1 + r_m) + I(t) * p_invest,   r_m = (1 + r)^(1/12) - 1
 *   L(t+1) = L(t) + I(t) * p_save
 *   real(t) = (C(t) + L(t)) / (1 + inflation)^(t/12)
 *
 * All money values are integer cents; percentages are fractions (0.2 = 20%).
 */
export interface SimulationInput {
  monthlyNetIncomeCents: number;
  spendPct: number;
  savePct: number;
  investPct: number;
  startCashCents: number;
  startPortfolioCents: number;
  annualReturn: number;
  annualInflation: number;
  annualSalaryGrowth?: number;
  horizonYears: number;
  /** Real fixed monthly expenses, used to flag unviable scenarios. */
  fixedMonthlyExpensesCents?: number;
}

export interface SimulationPoint {
  month: number;
  cashCents: number;
  portfolioCents: number;
  contributedCents: number;
  netWorthCents: number;
  netWorthRealCents: number;
}

export interface SimulationResult {
  points: SimulationPoint[];
  final: SimulationPoint;
  warnings: string[];
}

const EPSILON = 1e-9;

export function simulate(input: SimulationInput): SimulationResult {
  const { spendPct, savePct, investPct } = input;
  if ([spendPct, savePct, investPct].some((p) => p < 0 || p > 1)) {
    throw new RangeError('Percentages must be between 0 and 1');
  }
  if (Math.abs(spendPct + savePct + investPct - 1) > EPSILON) {
    throw new RangeError('spendPct + savePct + investPct must equal 1');
  }
  if (!Number.isInteger(input.horizonYears) || input.horizonYears < 1 || input.horizonYears > 60) {
    throw new RangeError('horizonYears must be an integer between 1 and 60');
  }

  const warnings: string[] = [];
  const spendCents = input.monthlyNetIncomeCents * spendPct;
  if (input.fixedMonthlyExpensesCents !== undefined && spendCents < input.fixedMonthlyExpensesCents) {
    warnings.push('SPEND_BELOW_FIXED_EXPENSES');
  }

  const rMonthly = Math.pow(1 + input.annualReturn, 1 / 12) - 1;
  const months = input.horizonYears * 12;
  let income = input.monthlyNetIncomeCents;
  let cash = input.startCashCents;
  let portfolio = input.startPortfolioCents;
  let contributed = 0;

  const point = (month: number): SimulationPoint => {
    const netWorth = cash + portfolio;
    return {
      month,
      cashCents: Math.round(cash),
      portfolioCents: Math.round(portfolio),
      contributedCents: Math.round(contributed),
      netWorthCents: Math.round(netWorth),
      netWorthRealCents: Math.round(netWorth / Math.pow(1 + input.annualInflation, month / 12)),
    };
  };

  const points: SimulationPoint[] = [point(0)];
  for (let m = 1; m <= months; m++) {
    if (m > 1 && (m - 1) % 12 === 0 && input.annualSalaryGrowth) {
      income *= 1 + input.annualSalaryGrowth;
    }
    portfolio = portfolio * (1 + rMonthly) + income * investPct;
    cash += income * savePct;
    contributed += income * investPct;
    points.push(point(m));
  }

  return { points, final: points[points.length - 1]!, warnings };
}
