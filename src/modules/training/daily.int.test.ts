import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { createDb } from '../../db/client.js';
import { dailyHealth, users } from '../../db/schema/index.js';
import { buildServer } from '../../server.js';
import type { Env } from '../../config.js';

// Integración contra Postgres real: en CI hay servicio postgres y DATABASE_URL; en local se salta si no existe.
const url = process.env.DATABASE_URL;

describe.skipIf(!url)('GET /training/daily: detalle de sueño y pasos', () => {
  const { db, pool } = createDb(url ?? 'postgres://invalid');
  let app: FastifyInstance;
  let userId: string;
  let headers: Record<string, string>;

  beforeAll(async () => {
    const env = {
      NODE_ENV: 'test',
      PORT: 0,
      DATABASE_URL: url!,
      ENCRYPTION_KEY: '0'.repeat(64),
      JWT_SECRET: 'test-only-not-a-secret-test-only-not-a-secret',
      APP_ORIGIN: 'http://localhost:5173',
      RP_ID: 'localhost',
      RP_NAME: 'Cultus',
      TZ: 'Europe/Madrid',
      ALLOW_SIGNUP: false,
      GARMIN_MIN_SYNC_HOURS: 3,
    } satisfies Env;
    app = await buildServer(env, db);
    const [u] = await db.insert(users).values({ email: `daily-${Date.now()}@test.local`, passwordHash: 'x' }).returning();
    userId = u!.id;
    headers = { authorization: `Bearer ${app.jwt.sign({ sub: userId })}` };
    // 23:40 → 07:10 en hora local (epoch ms de la hora de pared, como lo manda Garmin).
    const start = Date.UTC(2026, 11, 10, 23, 40);
    const end = Date.UTC(2026, 11, 11, 7, 10);
    await db.insert(dailyHealth).values([
      {
        userId,
        day: '2026-12-11',
        steps: 8421,
        sleepSeconds: 25_200,
        sleepScore: 84,
        raw: {
          summary: { totalSteps: 8421, dailyStepGoal: 9000 },
          sleep: {
            dailySleepDTO: {
              deepSleepSeconds: 5400,
              lightSleepSeconds: 14_400,
              remSleepSeconds: 5400.4,
              awakeSleepSeconds: 1800,
              sleepStartTimestampLocal: start,
              sleepEndTimestampLocal: end,
              sleepScores: { overall: { value: 84, qualifierKey: 'GOOD' } },
            },
          },
          hrv: null,
        },
      },
      { userId, day: '2026-12-12', steps: 120, raw: { summary: { dailyStepGoal: '¿?' }, sleep: null, hrv: null } },
      // Forma real de la Personal API: DailySleepDTO plano y columnas vacías (las guardó el mapper antiguo).
      {
        userId,
        day: '2026-12-13',
        steps: 5000,
        sleepSeconds: 26_000,
        sleepScore: null,
        raw: {
          summary: { dailyStepGoal: 8000, sleepingSeconds: 26_000, restingHeartRate: 49, lastSevenDaysAvgRestingHeartRate: 51, bodyBatteryDuringSleep: 54, bodyBatteryAtWakeTime: 81, maxStressLevel: 92, restStressPercentage: 48.25, lowStressPercentage: 30, mediumStressPercentage: 15, highStressPercentage: 6.75, bodyBatteryMostRecentValue: 63, bodyBatteryChargedValue: 58, bodyBatteryDrainedValue: 40 },
          sleep: {
            sleepTimeSeconds: 26_460,
            sleepStartTimestampGMT: '2026-12-12T22:31:00.0',
            sleepEndTimestampGMT: '2026-12-13T06:10:00.0',
            sleepStartTimestampLocal: Date.UTC(2026, 11, 12, 23, 31),
            sleepEndTimestampLocal: '2026-12-13T07:10:00.0',
            deepSleepSeconds: 4860,
            lightSleepSeconds: 14_700,
            remSleepSeconds: 6900,
            awakeSleepSeconds: 1080,
            deviceRemCapable: true,
            averageRespirationValue: 14.6,
            lowestRespirationValue: 11,
            highestRespirationValue: 19,
            averageSpO2Value: 95.4,
            lowestSpO2Value: 89,
            highestSpO2Value: 99,
            awakeCount: 2,
            avgSleepStress: 14.2,
            avgHeartRate: 53.7,
            sleepScoreFeedback: 'POSITIVE_LONG_AND_DEEP',
            breathingDisruptionSeverity: 'LOW',
            sleepNeed: { baseline: 480, actual: 500, recommendedBedtimeStartMins: -60, recommendedBedtimeEndMins: -15 },
            sleepAlignment: { optimalSleepWindowStartMins: -45, optimalSleepWindowEndMins: 435 },
            sleepScores: {
              overall: { value: 86, qualifierKey: 'GOOD' },
              totalDuration: { value: 90, qualifierKey: 'EXCELLENT', optimalStart: 28_800, optimalEnd: 28_800 },
              stress: { value: 88, qualifierKey: 'GOOD' },
              remPercentage: { value: 95, qualifierKey: 'EXCELLENT', optimalStart: 21, optimalEnd: 31, idealStartInSeconds: 5557, idealEndInSeconds: 8203 },
              deepPercentage: { value: 70, qualifierKey: 'FAIR', optimalStart: 16, optimalEnd: 33, idealStartInSeconds: 4234, idealEndInSeconds: 8732 },
              restlessness: { qualifierKey: 'GOOD' },
            },
          },
          hrv: {
            hrvSummary: { lastNightAvg: 61, lastNight5MinHigh: 88, weeklyAvg: 58, status: 'BALANCED', baseline: { balancedLow: 52, balancedUpper: 70 } },
            hrvReadings: [
              { hrvValue: 70, readingTimeGMT: '2026-12-12T22:41:00.0' },
              { hrvValue: 55, readingTimeGMT: '2026-12-12T22:36:00.0' },
            ],
          },
        },
      },
    ]);
  });

  afterAll(async () => {
    await db.delete(users).where(eq(users.id, userId));
    await app?.close();
    await pool.end();
  });

  it('extrae fases, ventana, calificación y meta de pasos del payload bruto', async () => {
    const res = await app.inject({ method: 'GET', url: '/training/daily?from=2026-12-11&to=2026-12-12', headers });
    expect(res.statusCode).toBe(200);
    const [a, b] = res.json();
    expect(a).toMatchObject({
      day: '2026-12-11',
      sleepScore: 84,
      sleepDeepSeconds: 5400,
      sleepLightSeconds: 14_400,
      sleepRemSeconds: 5400,
      sleepAwakeSeconds: 1800,
      sleepStart: '23:40',
      sleepEnd: '07:10',
      sleepQualifier: 'GOOD',
      stepGoal: 9000,
    });
    // Sin datos de sueño o con tipos inesperados: null, nunca un 500.
    expect(b).toMatchObject({ day: '2026-12-12', steps: 120, sleepDeepSeconds: null, sleepStart: null, sleepQualifier: null, stepGoal: null, stressMax: null, bodyBatteryCurrent: null });
  });

  it('entiende el DailySleepDTO plano de la Personal API aunque las columnas estén vacías', async () => {
    const res = await app.inject({ method: 'GET', url: '/training/daily?from=2026-12-13&to=2026-12-13', headers });
    expect(res.json()[0]).toMatchObject({ sleepScore: 86, sleepSeconds: 26_460, sleepQualifier: 'GOOD', sleepRemSeconds: 6900, sleepStart: '23:31', sleepEnd: '07:10', respirationAvg: 14.6, spo2Avg: 95.4, stepGoal: 8000, stressMax: 92, stressRestPct: 48.3, stressHighPct: 6.8, bodyBatteryCurrent: 63, bodyBatteryCharged: 58, bodyBatteryDrained: 40, bodyBatteryAtWake: 81 });
  });

  it('GET /training/sleep desglosa la noche', async () => {
    const res = await app.inject({ method: 'GET', url: '/training/sleep?day=2026-12-13', headers });
    expect(res.statusCode).toBe(200);
    const d = res.json();
    expect(d).toMatchObject({
      score: 86,
      qualifier: 'GOOD',
      feedback: 'POSITIVE_LONG_AND_DEEP',
      durationSeconds: 26_460,
      needSeconds: 30_000,
      start: '23:31',
      end: '07:10',
      windowMinutes: 459,
      optimalWindow: { start: '23:15', end: '07:15' },
      recommendedBedtime: { start: '23:00', end: '23:45' },
      phases: { deep: 4860, light: 14_700, rem: 6900, awake: 1080, remCapable: true },
      ideal: { rem: { optimalStart: 21, optimalEnd: 31, idealStartSeconds: 5557 }, deep: { qualifier: 'FAIR' } },
      awakeCount: 2,
      heartRate: { avg: 54, resting: 49, resting7d: 51 },
      hrv: { avg: 61, high5m: 88, weeklyAvg: 58, status: 'BALANCED', baselineLow: 52, baselineHigh: 70, series: [[5, 55], [10, 70]] },
      respiration: { avg: 14.6, min: 11, max: 19 },
      spo2: { avg: 95.4, min: 89, max: 99 },
      breathingDisruption: 'LOW',
      stress: { avg: 14.2 },
      bodyBattery: { charged: 54, atWake: 81 },
    });
    expect(d.factors.map((f: { key: string }) => f.key)).toEqual(['totalDuration', 'stress', 'restlessness', 'remPercentage', 'deepPercentage']);
    expect((await app.inject({ method: 'GET', url: '/training/sleep?day=2020-01-01', headers })).statusCode).toBe(404);
  });
});
