import { z } from 'zod';
import { and, asc, desc, eq, gte, lte, sql, type SQL } from 'drizzle-orm';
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
  /** Fases del sueño (segundos) y ventana de sueño en hora local "HH:mm", leídas del payload bruto de Garmin. */
  sleepDeepSeconds: z.number().nullable(),
  sleepLightSeconds: z.number().nullable(),
  sleepRemSeconds: z.number().nullable(),
  sleepAwakeSeconds: z.number().nullable(),
  sleepStart: z.string().nullable(),
  sleepEnd: z.string().nullable(),
  /** EXCELLENT | GOOD | FAIR | POOR según Garmin. */
  sleepQualifier: z.string().nullable(),
  stepGoal: z.number().nullable(),
});

/** Número en una ruta del jsonb `raw`, o null si falta o no es numérico (Garmin a veces manda null o cadenas). */
const rawNum = (path: string): SQL<number | null> =>
  sql`(case when jsonb_typeof(${dailyHealth.raw} #> ${`{${path}}`}::text[]) = 'number' then round((${dailyHealth.raw} #>> ${`{${path}}`}::text[])::numeric)::int end)`.mapWith(
    (v: unknown) => (v == null ? null : Number(v)),
  );
const rawStr = (path: string): SQL<string | null> =>
  sql<string | null>`(case when jsonb_typeof(${dailyHealth.raw} #> ${`{${path}}`}::text[]) = 'string' then ${dailyHealth.raw} #>> ${`{${path}}`}::text[] end)`;
/** Los *TimestampLocal de Garmin son epoch ms de la hora de pared local: se formatean en UTC para no desplazarlos. */
const rawClock = (path: string): SQL<string | null> =>
  sql<string | null>`(case when jsonb_typeof(${dailyHealth.raw} #> ${`{${path}}`}::text[]) = 'number' then to_char(to_timestamp((${dailyHealth.raw} #>> ${`{${path}}`}::text[])::numeric / 1000) at time zone 'UTC', 'HH24:MI') end)`;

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
      .select({ day: cols.day, steps: cols.steps, restingHr: cols.restingHr, sleepSeconds: cols.sleepSeconds, sleepScore: cols.sleepScore, stressAvg: cols.stressAvg, bodyBatteryHigh: cols.bodyBatteryHigh, bodyBatteryLow: cols.bodyBatteryLow, respirationAvg: cols.respirationAvg, spo2Avg: cols.spo2Avg, hrvLastNightAvg: cols.hrvLastNightAvg, caloriesTotal: cols.caloriesTotal, intensityMinutes: cols.intensityMinutes,
        sleepDeepSeconds: rawNum('sleep,dailySleepDTO,deepSleepSeconds'),
        sleepLightSeconds: rawNum('sleep,dailySleepDTO,lightSleepSeconds'),
        sleepRemSeconds: rawNum('sleep,dailySleepDTO,remSleepSeconds'),
        sleepAwakeSeconds: rawNum('sleep,dailySleepDTO,awakeSleepSeconds'),
        sleepStart: rawClock('sleep,dailySleepDTO,sleepStartTimestampLocal'),
        sleepEnd: rawClock('sleep,dailySleepDTO,sleepEndTimestampLocal'),
        sleepQualifier: rawStr('sleep,dailySleepDTO,sleepScores,overall,qualifierKey'),
        stepGoal: rawNum('summary,dailyStepGoal'),
      })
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
