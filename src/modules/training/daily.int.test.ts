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
      RP_NAME: "NySo's",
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
    expect(b).toMatchObject({ day: '2026-12-12', steps: 120, sleepDeepSeconds: null, sleepStart: null, sleepQualifier: null, stepGoal: null });
  });
});
