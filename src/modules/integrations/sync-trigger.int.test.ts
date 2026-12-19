import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { createDb } from '../../db/client.js';
import { integrations, users } from '../../db/schema/index.js';
import { encryptSecret } from '../../lib/crypto.js';
import { buildServer } from '../../server.js';
import type { Env } from '../../config.js';

// Integración contra Postgres real: en CI hay servicio postgres y DATABASE_URL; en local se salta si no existe.
const url = process.env.DATABASE_URL;
const KEY = '0'.repeat(64);
const HOUR = 3600_000;

describe.skipIf(!url)('sincronización de Garmin bajo demanda', () => {
  const { db, pool } = createDb(url ?? 'postgres://invalid');
  let app: FastifyInstance;
  let userId: string;
  let headers: Record<string, string>;

  beforeAll(async () => {
    const env = {
      NODE_ENV: 'test',
      PORT: 0,
      DATABASE_URL: url!,
      ENCRYPTION_KEY: KEY,
      JWT_SECRET: 'test-only-not-a-secret-test-only-not-a-secret',
      APP_ORIGIN: 'http://localhost:5173',
      RP_ID: 'localhost',
      RP_NAME: "NySo's",
      TZ: 'Europe/Madrid',
      ALLOW_SIGNUP: false,
      GARMIN_MIN_SYNC_HOURS: 3,
    } satisfies Env;
    app = await buildServer(env, db);
    const [u] = await db.insert(users).values({ email: `sync-${Date.now()}@test.local`, passwordHash: 'x' }).returning();
    userId = u!.id;
    headers = { authorization: `Bearer ${app.jwt.sign({ sub: userId })}` };
  });

  afterAll(async () => {
    await db.delete(users).where(eq(users.id, userId));
    await app?.close();
    await pool.end();
  });

  const trigger = () => app.inject({ method: 'POST', url: '/integrations/garmin/sync', headers });
  const setRow = (values: Partial<typeof integrations.$inferInsert>) =>
    db
      .insert(integrations)
      .values({ userId, provider: 'garmin', secretEnc: encryptSecret('k', KEY), ...values })
      .onConflictDoUpdate({ target: [integrations.userId, integrations.provider], set: values });

  it('404 si Garmin no está conectado', async () => {
    expect((await trigger()).statusCode).toBe(404);
  });

  it('no sincroniza si la última fue hace menos de 3 h y dice cuándo podrá', async () => {
    const last = new Date(Date.now() - 1 * HOUR);
    await setRow({ lastSyncAt: last, syncLockedUntil: null, rateLimitedUntil: null });
    const res = await trigger();
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ started: false, reason: 'fresh', nextSyncAt: new Date(last.getTime() + 3 * HOUR).toISOString() });

    const status = await app.inject({ method: 'GET', url: '/integrations/garmin', headers });
    expect(status.json()).toMatchObject({ syncing: false, nextSyncAt: new Date(last.getTime() + 3 * HOUR).toISOString() });
  });

  it('no lanza otra si ya hay una en curso', async () => {
    await setRow({ lastSyncAt: new Date(Date.now() - 4 * HOUR), syncLockedUntil: new Date(Date.now() + 60_000), rateLimitedUntil: null });
    expect((await trigger()).json()).toMatchObject({ started: false, reason: 'running' });
    expect((await app.inject({ method: 'GET', url: '/integrations/garmin', headers })).json()).toMatchObject({ syncing: true });
  });

  it('respeta el enfriamiento de Garmin aunque hayan pasado 3 h', async () => {
    const until = new Date(Date.now() + 30 * 60_000);
    await setRow({ lastSyncAt: new Date(Date.now() - 4 * HOUR), syncLockedUntil: null, rateLimitedUntil: until });
    expect((await trigger()).json()).toMatchObject({ started: false, reason: 'rate_limited', nextSyncAt: until.toISOString() });
  });

  it('el botón (force) sincroniza aunque no hayan pasado 3 h, con un suelo de 2 min', async () => {
    const force = () => app.inject({ method: 'POST', url: '/integrations/garmin/sync', headers, payload: { force: true } });
    await setRow({ lastSyncAt: new Date(Date.now() - 30_000), syncLockedUntil: null, rateLimitedUntil: null });
    const early = await force();
    expect(early.json()).toMatchObject({ started: false, reason: 'fresh' });
    expect(new Date(early.json().nextSyncAt).getTime()).toBeLessThanOrEqual(Date.now() + 2 * 60_000);

    // El botón nunca se salta el enfriamiento de Garmin (máx. 6 llamadas/min a esta ruta: no se repiten los demás casos).
    await setRow({ lastSyncAt: new Date(Date.now() - 1 * HOUR), syncLockedUntil: null, rateLimitedUntil: new Date(Date.now() + 60_000) });
    expect((await force()).json()).toMatchObject({ started: false, reason: 'rate_limited' });
  });
});
