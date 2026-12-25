import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { createDb } from '../../../db/client.js';
import { dailyHealth, integrations, users, watchSettings } from '../../../db/schema/index.js';
import { encryptSecret } from '../../../lib/crypto.js';
import { addDays, isoDateInTz } from '../../../lib/dates.js';
import { buildServer } from '../../../server.js';
import type { Env } from '../../../config.js';
import type { GarminPersonalClient } from '../garmin/client.js';
import { syncIntegration } from '../garmin/sync.js';

// Integración contra Postgres real: en CI hay servicio postgres y DATABASE_URL; en local se salta si no existe.
const url = process.env.DATABASE_URL;
const KEY = '0'.repeat(64);

describe.skipIf(!url)('reloj: Garmin o Xiaomi', () => {
  const { db, pool } = createDb(url ?? 'postgres://invalid');
  let app: FastifyInstance;
  let userId: string;
  let headers: Record<string, string>;
  let token: string;
  const today = isoDateInTz(new Date(), 'Europe/Madrid');
  const yesterday = addDays(today, -1);
  const old = addDays(today, -2);

  beforeAll(async () => {
    const env = {
      NODE_ENV: 'test',
      PORT: 0,
      DATABASE_URL: url!,
      ENCRYPTION_KEY: KEY,
      JWT_SECRET: 'test-only-not-a-secret-test-only-not-a-secret',
      APP_ORIGIN: 'http://localhost:5173',
      RP_ID: 'localhost',
      RP_NAME: 'Cultus',
      TZ: 'Europe/Madrid',
      ALLOW_SIGNUP: false,
      GARMIN_MIN_SYNC_HOURS: 3,
    } satisfies Env;
    app = await buildServer(env, db);
    const [u] = await db.insert(users).values({ email: `watch-${Date.now()}@test.local`, passwordHash: 'x' }).returning();
    userId = u!.id;
    headers = { authorization: `Bearer ${app.jwt.sign({ sub: userId })}` };
  });
  afterAll(async () => {
    await db.delete(users).where(eq(users.id, userId));
    await app?.close();
    await pool.end();
  });

  const ingest = (payload: object, t = token) => app.inject({ method: 'POST', url: '/integrations/watch/ingest', headers: { authorization: `Bearer ${t}` }, payload });
  const row = async (day: string) => (await db.select().from(dailyHealth).where(and(eq(dailyHealth.userId, userId), eq(dailyHealth.day, day))))[0];

  it('empieza en Garmin y, al elegir Xiaomi, deja de llamar a Garmin sin borrar la clave', async () => {
    expect((await app.inject({ url: '/integrations/watch', headers })).json()).toEqual({ brand: 'garmin', tokenCreatedAt: null, lastReceivedAt: null });
    await db.insert(integrations).values({ userId, provider: 'garmin', secretEnc: encryptSecret('k', KEY) });
    const res = await app.inject({ method: 'PUT', url: '/integrations/watch', headers, payload: { brand: 'xiaomi' } });
    expect(res.json()).toMatchObject({ brand: 'xiaomi' });
    expect((await app.inject({ method: 'POST', url: '/integrations/garmin/sync', headers })).statusCode).toBe(404);
    expect(await db.select().from(integrations).where(eq(integrations.userId, userId))).toHaveLength(1);
  });

  it('el token se entrega una vez y solo se guarda su hash', async () => {
    const res = await app.inject({ method: 'POST', url: '/integrations/watch/token', headers });
    token = res.json().token;
    expect(token).toMatch(/^nyh_/);
    expect((await app.inject({ url: '/integrations/watch', headers })).body).not.toContain(token);
    const [saved] = await db.select().from(watchSettings).where(eq(watchSettings.userId, userId));
    expect(saved!.tokenHash).not.toContain(token);
    expect((await ingest({ steps: '' }, 'nyh_otro')).statusCode).toBe(401);
    expect((await ingest({ steps: 'ayer | 10' })).statusCode).toBe(422);
  });

  it('guarda pasos y sueño, respeta los días de Garmin y un reenvío parcial no baja los datos', async () => {
    await db.insert(dailyHealth).values({ userId, day: old, steps: 9000, raw: { summary: {} } });
    const res = await ingest({
      steps: `${old}T10:00:00+01:00 | 5\n${yesterday}T10:00:00+01:00 | 4000\n${yesterday}T12:00:00+01:00 | 1000\n${today}T08:00:00+01:00 | 300`,
      sleep: `${yesterday}T23:00:00+01:00 | ${today}T05:00:00+01:00 | Principal\n${today}T05:00:00+01:00 | ${today}T06:00:00+01:00 | Profundo`,
    });
    expect(res.statusCode).toBe(200);
    expect((await row(old))!.steps).toBe(9000);
    await ingest({ steps: `${yesterday}T12:00:00+01:00 | 1000\n${today}T08:00:00+01:00 | 700` });
    expect((await row(yesterday))!.steps).toBe(5000);

    const daily = (await app.inject({ url: `/training/daily?from=${today}&to=${today}`, headers })).json();
    expect(daily[0]).toMatchObject({ steps: 700, sleepSeconds: 7 * 3600, sleepDeepSeconds: 3600, sleepStart: '23:00', sleepEnd: '06:00', sleepScore: null });
    const night = (await app.inject({ url: `/training/sleep?day=${today}`, headers })).json();
    expect(night).toMatchObject({ score: null, durationSeconds: 7 * 3600, windowMinutes: 420 });
  });

  it('guarda los entrenos con su deporte y reenviarlos no los duplica ni pierde la distancia', async () => {
    const line = `${yesterday}T18:00:00+01:00 | ${yesterday}T18:50:00+01:00`;
    const res = await ingest({ workouts: `${line} | Natación | 1.500 m | 400 kcal\n${yesterday}T07:00:00+01:00 | ${yesterday}T08:00:00+01:00 | Entrenamiento de fuerza tradicional` });
    expect(res.json()).toEqual({ days: 0, workouts: 2, skipped: 0 });
    await ingest({ workouts: `${line} | Natación` });

    const list = (await app.inject({ url: `/training/activities?from=${yesterday}&to=${today}`, headers })).json();
    expect(list).toHaveLength(2);
    expect(list[0]).toMatchObject({ source: 'xiaomi', sport: 'swimming', type: 'Natación', durationS: 3000, distanceM: 1500, calories: 400, metrics: { avgSpeedMs: 0.5 } });
    expect(list[1]).toMatchObject({ sport: 'strength', distanceM: null });
  });

  it('al volver a Garmin el Atajo deja de escribir y se conservan los días del Xiaomi', async () => {
    await app.inject({ method: 'PUT', url: '/integrations/watch', headers, payload: { brand: 'garmin' } });
    expect((await ingest({ steps: `${today}T09:00:00+01:00 | 9999` })).statusCode).toBe(409);
    const [integration] = await db.select().from(integrations).where(eq(integrations.userId, userId));
    const fake = { userSummary: async () => ({ totalSteps: 1 }), dailySleep: async () => null, dailyHrv: async () => null, searchActivities: async () => [{ activityId: 77, activityType: { typeKey: 'lap_swimming' }, startTimeGMT: `${today} 06:00:00`, duration: 1800, distance: 1000, averageSwolf: 40 }] } as unknown as GarminPersonalClient;
    await syncIntegration({ db, encryptionKey: KEY, timeZone: 'Europe/Madrid', log: { info: () => {}, warn: () => {} }, clientFactory: () => fake }, integration!, { backfillDays: 2 });
    expect((await row(yesterday))!.steps).toBe(5000);
    expect((await row(today))!.steps).toBe(1);
    const [latest] = (await app.inject({ url: `/training/activities?from=${today}&to=${today}`, headers })).json();
    expect(latest).toMatchObject({ source: 'garmin', sport: 'swimming', distanceM: 1000, metrics: { swolf: 40 } });
  });
});
