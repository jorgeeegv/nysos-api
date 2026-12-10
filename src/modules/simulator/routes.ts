import { z } from 'zod';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { simulate } from './engine.js';

const pct = z.number().min(0).max(1);

const SimulationBody = z
  .object({
    monthlyNetIncomeCents: z.number().int().nonnegative(),
    spendPct: pct,
    savePct: pct,
    investPct: pct,
    startCashCents: z.number().int(),
    startPortfolioCents: z.number().int().nonnegative(),
    annualReturn: z.number().min(-0.5).max(0.5),
    annualInflation: z.number().min(-0.1).max(0.5),
    annualSalaryGrowth: z.number().min(-0.5).max(0.5).optional(),
    horizonYears: z.number().int().min(1).max(60),
    fixedMonthlyExpensesCents: z.number().int().nonnegative().optional(),
  })
  .refine((b) => Math.abs(b.spendPct + b.savePct + b.investPct - 1) < 1e-9, {
    message: 'spendPct + savePct + investPct must equal 1',
  });

const Point = z.object({
  month: z.number(),
  cashCents: z.number(),
  portfolioCents: z.number(),
  contributedCents: z.number(),
  netWorthCents: z.number(),
  netWorthRealCents: z.number(),
});

export const simulatorRoutes: FastifyPluginAsyncZod = async (app) => {
  app.post(
    '/simulate',
    {
      onRequest: [app.authenticate],
      schema: {
        tags: ['simulator'],
        body: SimulationBody,
        response: { 200: z.object({ points: z.array(Point), final: Point, warnings: z.array(z.string()) }) },
      },
    },
    async (req) => simulate(req.body),
  );
};
