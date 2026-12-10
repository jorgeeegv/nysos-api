import { z } from 'zod';
import { and, asc, desc, eq, gte, lte } from 'drizzle-orm';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import type { Db } from '../../db/client.js';
import { activities, dailyHealth } from '../../db/schema/index.js';

const Range = z.object({ from: z.iso.date(), to: z.iso.date() }).refine((r) => r.from <= r.to, { message: 'from must be <= to' });

const Daily = z.object({
  day: z.string(),
  steps: z.number().nullable(),
  restingHr: z.number().nullable(),
  sleepSeconds: z.number().nullable(),
  sleepScore: z.number().nullable(),
  stressAvg: z.number().nullable(),
  bodyBatteryHigh: z.number().nullable(),
  bodyBatteryLow: z.number().nullable(),
  respirationAvg: z.number().nullable(),
  spo2Avg: z.number().nullable(),
  hrvLastNightAvg: z.number().nullable(),
  caloriesTotal: z.number().nullable(),
  intensityMinutes: z.number().nullable(),
});

const Activity = z.object({
  id: z.uuid(),
  type: z.string(),
  name: z.string().nullable(),
  startedAt: z.string(),
  durationS: z.number(),
  distanceM: z.number().nullable(),
  avgHr: z.number().nullable(),
  maxHr: z.number().nullable(),
  elevationGainM: z.number().nullable(),
  calories: z.number().nullable(),
});

export const trainingRoutes: FastifyPluginAsyncZod<{ db: Db }> = async (app, { db }) => {
  app.addHook('onRequest', app.authenticate);

  app.get('/daily', { schema: { tags: ['training'], querystring: Range, response: { 200: z.array(Daily) } } }, async (req) => {
    const { from, to } = req.query;
    const cols = dailyHealth;
    return db
      .select({ day: cols.day, steps: cols.steps, restingHr: cols.restingHr, sleepSeconds: cols.sleepSeconds, sleepScore: cols.sleepScore, stressAvg: cols.stressAvg, bodyBatteryHigh: cols.bodyBatteryHigh, bodyBatteryLow: cols.bodyBatteryLow, respirationAvg: cols.respirationAvg, spo2Avg: cols.spo2Avg, hrvLastNightAvg: cols.hrvLastNightAvg, caloriesTotal: cols.caloriesTotal, intensityMinutes: cols.intensityMinutes })
      .from(dailyHealth)
      .where(and(eq(dailyHealth.userId, req.user.sub), gte(dailyHealth.day, from), lte(dailyHealth.day, to)))
      .orderBy(asc(dailyHealth.day));
  });

  app.get('/activities', { schema: { tags: ['training'], querystring: Range, response: { 200: z.array(Activity) } } }, async (req) => {
    const { from, to } = req.query;
    const rows = await db
      .select({ id: activities.id, type: activities.type, name: activities.name, startedAt: activities.startedAt, durationS: activities.durationS, distanceM: activities.distanceM, avgHr: activities.avgHr, maxHr: activities.maxHr, elevationGainM: activities.elevationGainM, calories: activities.calories })
      .from(activities)
      .where(and(eq(activities.userId, req.user.sub), gte(activities.startedAt, new Date(`${from}T00:00:00Z`)), lte(activities.startedAt, new Date(`${to}T23:59:59Z`))))
      .orderBy(desc(activities.startedAt));
    return rows.map((r) => ({ ...r, startedAt: r.startedAt.toISOString() }));
  });
};
