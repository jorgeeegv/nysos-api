import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { createDb } from '../../db/client.js';
import { integrations, users } from '../../db/schema/index.js';
import { decryptSecret } from '../../lib/crypto.js';
import { buildServer } from '../../server.js';
import type { Env } from '../../config.js';
import { GarminError, type GarminPersonalClient } from './garmin/client.js';

// Integración contra Postgres real: en CI hay servicio postgres y DATABASE_URL; en local se salta si no existe.
const url = process.env.DATABASE_URL;
const KEY = '0'.repeat(64);

describe.skipIf(!url)('clave de Garmin de cada usuario', () => {
  const { db, pool } = createDb(url ?? 'postgres://invalid');
  let app: FastifyInstance;
  const people: { id: string; headers: Record<string, string> }[] = [];

  /** Garmin falso: rechaza las claves «mala-…», no responde con «caido-…» y acepta el resto sin datos. */
  const garminClientFactory = (apiKey: string) =>
    ({
      getAccessToken: async () => {
        if (apiKey.startsWith('mala-')) throw new GarminError('rejected', 401);
        if (apiKey.startsWith('caido-')) throw new TypeError('fetch failed');
        return 'token';
      },
      userSummary: async () => null,
      dailySleep: async () => null,
      dailyHrv: async () => null,
      searchActivities: async () => [],
    }) as unknown as GarminPersonalClient;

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
    app = await buildServer(env, db, { garminClientFactory });
    for (const name of ['ana', 'luis']) {
      const [u] = await db.insert(users).values({ email: `key-${name}-${Date.now()}@test.local`, passwordHash: 'x' }).returning();
      people.push({ id: u!.id, headers: { authorization: `Bearer ${app.jwt.sign({ sub: u!.id })}` } });
    }
  });

  afterAll(async () => {
    // La primera sincronización corre en segundo plano: se espera a que suelte el bloqueo antes de borrar.
    await vi.waitFor(async () => expect((await Promise.all(people.map(stored))).some((r) => r?.syncLockedUntil)).toBe(false), { timeout: 20_000, interval: 200 });
    for (const p of people) await db.delete(users).where(eq(users.id, p.id));
    await app?.close();
    await pool.end();
  }, 30_000);

  const stored = async (p: { id: string }) => (await db.select().from(integrations).where(eq(integrations.userId, p.id)))[0];
  const save = (p: { headers: Record<string, string> }, apiKey: string, keyExpiresOn: string | null = null) =>
    app.inject({ method: 'PUT', url: '/integrations/garmin', headers: p.headers, payload: { apiKey, keyExpiresOn } });
  const status = (p: { headers: Record<string, string> }) => app.inject({ method: 'GET', url: '/integrations/garmin', headers: p.headers });

  it('se guarda cifrada, solo para su dueño y no se devuelve nunca', async () => {
    const [ana, luis] = people as [(typeof people)[0], (typeof people)[0]];
    const res = await save(ana, '  clave-de-ana-123  ', '2027-06-01');
    expect(res.statusCode).toBe(202);
    expect(res.body).not.toContain('clave-de-ana-123');

    const row = await stored(ana);
    expect(row!.secretEnc).not.toContain('clave-de-ana-123');
    expect(decryptSecret(row!.secretEnc, KEY)).toBe('clave-de-ana-123');

    const mine = await status(ana);
    expect(mine.json()).toMatchObject({ connected: true, keyExpiresAt: '2027-06-01T00:00:00.000Z' });
    expect(mine.body).not.toContain('clave-de-ana-123');
    expect(mine.body).not.toContain(row!.secretEnc);
    expect((await status(luis)).json()).toMatchObject({ connected: false });
  });

  it('cada usuario tiene la suya y puede cambiarla', async () => {
    const [ana, luis] = people as [(typeof people)[0], (typeof people)[0]];
    expect((await save(luis, 'clave-de-luis-123')).statusCode).toBe(202);
    expect((await save(ana, 'clave-nueva-de-ana')).statusCode).toBe(202);
    expect(decryptSecret((await stored(ana))!.secretEnc, KEY)).toBe('clave-nueva-de-ana');
    expect((await stored(ana))!.keyExpiresAt).toBeNull();
    expect(decryptSecret((await stored(luis))!.secretEnc, KEY)).toBe('clave-de-luis-123');
  });

  it('si la nueva no vale o Garmin no responde, conserva la anterior', async () => {
    const ana = people[0]!;
    const rejected = await save(ana, 'mala-clave-123');
    expect([rejected.statusCode, rejected.json()]).toEqual([400, { error: 'garmin_key_rejected' }]);
    const down = await save(ana, 'caido-clave-123');
    expect([down.statusCode, down.json()]).toEqual([502, { error: 'garmin_unavailable' }]);
    expect(decryptSecret((await stored(ana))!.secretEnc, KEY)).toBe('clave-nueva-de-ana');
  });
});
