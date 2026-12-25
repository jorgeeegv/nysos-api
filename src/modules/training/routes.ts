import { z } from 'zod';
import { and, asc, desc, eq, gte, lte, sql } from 'drizzle-orm';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import type { Db } from '../../db/client.js';
import { activities, dailyHealth } from '../../db/schema/index.js';
import { ACTIVITY_SOURCES, SPORTS, describeActivity, type ActivitySource } from '../integrations/activities/index.js';
import { clock, mapSleepDetail, sleepDto } from './sleep-detail.js';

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
  /** Del resumen diario de Garmin (UserDailySummary). */
  stressMax: z.number().nullable(),
  /** % del día medido en cada tramo de estrés: reposo 0-25, bajo 26-50, medio 51-75, alto 76-100. */
  stressRestPct: z.number().nullable(),
  stressLowPct: z.number().nullable(),
  stressMediumPct: z.number().nullable(),
  stressHighPct: z.number().nullable(),
  bodyBatteryCurrent: z.number().nullable(),
  bodyBatteryCharged: z.number().nullable(),
  bodyBatteryDrained: z.number().nullable(),
  bodyBatteryAtWake: z.number().nullable(),
});

const SUMMARY_EXTRA = ['stressMax', 'stressRestPct', 'stressLowPct', 'stressMediumPct', 'stressHighPct', 'bodyBatteryCurrent', 'bodyBatteryCharged', 'bodyBatteryDrained', 'bodyBatteryAtWake'] as const;
const intOrNull = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : null);
const round1 = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v * 10) / 10 : null);

/**
 * Campos de sueño de /daily. Las columnas se rellenaron con un mapper que solo entendía { dailySleepDTO }, así que
 * para los días ya guardados se recalculan del payload (la Personal API lo manda plano).
 */
function dailySleepFields(sleep: unknown, row: { sleepSeconds: number | null; sleepScore: number | null; respirationAvg: number | null; spo2Avg: number | null }) {
  const dto = sleepDto(sleep);
  const overall = (dto.sleepScores && typeof dto.sleepScores === 'object' ? (dto.sleepScores as Record<string, unknown>).overall : null) as Record<string, unknown> | null;
  return {
    sleepSeconds: intOrNull(dto.sleepTimeSeconds) ?? row.sleepSeconds,
    sleepScore: row.sleepScore ?? intOrNull(overall?.value),
    respirationAvg: row.respirationAvg ?? round1(dto.averageRespirationValue),
    spo2Avg: row.spo2Avg ?? round1(dto.averageSpO2Value),
    sleepDeepSeconds: intOrNull(dto.deepSleepSeconds),
    sleepLightSeconds: intOrNull(dto.lightSleepSeconds),
    sleepRemSeconds: intOrNull(dto.remSleepSeconds),
    sleepAwakeSeconds: intOrNull(dto.awakeSleepSeconds),
    sleepStart: clock(dto.sleepStartTimestampLocal),
    sleepEnd: clock(dto.sleepEndTimestampLocal),
    sleepQualifier: typeof overall?.qualifierKey === 'string' ? overall.qualifierKey : null,
  };
}

const N = z.number().nullable();
const S = z.string().nullable();
const ScoreItem = z.object({ value: N, qualifier: S, optimalStart: N, optimalEnd: N, idealStartSeconds: N, idealEndSeconds: N });
const Window = z.object({ start: z.string(), end: z.string() }).nullable();
const SleepDetail = z.object({
  day: z.string(),
  score: N,
  qualifier: S,
  feedback: S,
  insight: S,
  durationSeconds: N,
  needSeconds: N,
  napSeconds: N,
  start: S,
  end: S,
  windowMinutes: N,
  optimalWindow: Window,
  recommendedBedtime: Window,
  phases: z.object({ deep: N, light: N, rem: N, awake: N, unmeasurable: N, remCapable: z.boolean().nullable() }),
  ideal: z.object({ deep: ScoreItem, light: ScoreItem, rem: ScoreItem }),
  factors: z.array(ScoreItem.extend({ key: z.enum(['totalDuration', 'stress', 'awakeCount', 'restlessness', 'remPercentage', 'lightPercentage', 'deepPercentage']) })),
  awakeCount: N,
  heartRate: z.object({ avg: N, resting: N, resting7d: N }),
  hrv: z.object({ avg: N, high5m: N, weeklyAvg: N, status: S, baselineLow: N, baselineHigh: N, series: z.array(z.tuple([z.number(), z.number()])) }),
  respiration: z.object({ avg: N, min: N, max: N }),
  spo2: z.object({ avg: N, min: N, max: N, eventsBelow: N }),
  breathingDisruption: S,
  stress: z.object({ avg: N }),
  bodyBattery: z.object({ charged: N, atWake: N }),
});

const Activity = z.object({
  id: z.uuid(),
  source: z.enum(ACTIVITY_SOURCES),
  /** Deporte común a todos los relojes; `type` es el nombre original de cada uno. */
  sport: z.enum(SPORTS),
  type: z.string(),
  name: z.string().nullable(),
  startedAt: z.string(),
  durationS: z.number(),
  distanceM: z.number().nullable(),
  avgHr: z.number().nullable(),
  maxHr: z.number().nullable(),
  elevationGainM: z.number().nullable(),
  calories: z.number().nullable(),
  /** Métricas propias del deporte (unidades del SI). null = no aplica o el reloj no la da. */
  metrics: z.object({
    movingSeconds: N,
    avgSpeedMs: N,
    cadence: N,
    powerW: N,
    swolf: N,
    poolLengthM: N,
    sets: N,
    reps: N,
    trainingEffect: N,
  }),
});

export const trainingRoutes: FastifyPluginAsyncZod<{ db: Db }> = async (app, { db }) => {
  app.addHook('onRequest', app.authenticate);

  app.get('/daily', { schema: { tags: ['training'], querystring: Range, response: { 200: z.array(Daily) } } }, async (req) => {
    const { from, to } = req.query;
    const c = dailyHealth;
    const rows = await db
      .select({ day: c.day, steps: c.steps, restingHr: c.restingHr, sleepSeconds: c.sleepSeconds, sleepScore: c.sleepScore, stressAvg: c.stressAvg, bodyBatteryHigh: c.bodyBatteryHigh, bodyBatteryLow: c.bodyBatteryLow, respirationAvg: c.respirationAvg, spo2Avg: c.spo2Avg, hrvLastNightAvg: c.hrvLastNightAvg, caloriesTotal: c.caloriesTotal, intensityMinutes: c.intensityMinutes,
        // Solo los subárboles necesarios del jsonb, no el payload entero.
        sleep: sql<unknown>`${c.raw} -> 'sleep'`,
        stepGoal: sql<unknown>`${c.raw} #> '{summary,dailyStepGoal}'`,
        extra: sql<Record<string, unknown> | null>`jsonb_build_object(
          'stressMax', ${c.raw} #> '{summary,maxStressLevel}',
          'stressRestPct', ${c.raw} #> '{summary,restStressPercentage}',
          'stressLowPct', ${c.raw} #> '{summary,lowStressPercentage}',
          'stressMediumPct', ${c.raw} #> '{summary,mediumStressPercentage}',
          'stressHighPct', ${c.raw} #> '{summary,highStressPercentage}',
          'bodyBatteryCurrent', ${c.raw} #> '{summary,bodyBatteryMostRecentValue}',
          'bodyBatteryCharged', ${c.raw} #> '{summary,bodyBatteryChargedValue}',
          'bodyBatteryDrained', ${c.raw} #> '{summary,bodyBatteryDrainedValue}',
          'bodyBatteryAtWake', ${c.raw} #> '{summary,bodyBatteryAtWakeTime}')`,
      })
      .from(dailyHealth)
      .where(and(eq(dailyHealth.userId, req.user.sub), gte(dailyHealth.day, from), lte(dailyHealth.day, to)))
      .orderBy(asc(dailyHealth.day));
    return rows.map(({ sleep, stepGoal, extra, ...row }) => ({
      ...row,
      ...dailySleepFields(sleep, row),
      stepGoal: intOrNull(stepGoal),
      ...(Object.fromEntries(SUMMARY_EXTRA.map((k) => [k, round1(extra?.[k])])) as Record<(typeof SUMMARY_EXTRA)[number], number | null>),
    }));
  });

  app.get('/sleep', { schema: { tags: ['training'], querystring: z.object({ day: z.iso.date() }), response: { 200: SleepDetail, 404: z.object({ message: z.string() }) } } }, async (req, reply) => {
    const [row] = await db
      .select({ raw: dailyHealth.raw, restingHr: dailyHealth.restingHr })
      .from(dailyHealth)
      .where(and(eq(dailyHealth.userId, req.user.sub), eq(dailyHealth.day, req.query.day)))
      .limit(1);
    if (!row) return reply.code(404).send({ message: 'Sin datos de Garmin para ese día' });
    return mapSleepDetail(req.query.day, row.raw, row.restingHr);
  });

  app.get('/activities', { schema: { tags: ['training'], querystring: Range, response: { 200: z.array(Activity) } } }, async (req) => {
    const { from, to } = req.query;
    const rows = await db
      .select({ id: activities.id, source: activities.source, raw: activities.raw, type: activities.type, name: activities.name, startedAt: activities.startedAt, durationS: activities.durationS, distanceM: activities.distanceM, avgHr: activities.avgHr, maxHr: activities.maxHr, elevationGainM: activities.elevationGainM, calories: activities.calories })
      .from(activities)
      .where(and(eq(activities.userId, req.user.sub), gte(activities.startedAt, new Date(`${from}T00:00:00Z`)), lte(activities.startedAt, new Date(`${to}T23:59:59Z`))))
      .orderBy(desc(activities.startedAt));
    return rows.map(({ raw, ...r }) => {
      const source = r.source as ActivitySource;
      return { ...r, source, ...describeActivity(source, { ...r, raw }), startedAt: r.startedAt.toISOString() };
    });
  });
};
