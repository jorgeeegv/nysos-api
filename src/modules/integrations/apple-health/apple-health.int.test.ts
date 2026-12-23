import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { inArray } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { createDb } from '../../../db/client.js';
import { users } from '../../../db/schema/index.js';
import { buildServer } from '../../../server.js';
import type { Env } from '../../../config.js';

const url = process.env.DATABASE_URL;

describe.skipIf(!url)('Apple Salud por Atajo', () => {
  const { db, pool } = createDb(url ?? 'postgres://invalid');
  const emails = ['a', 'b'].map((x) => `apple-health-${x}-${Date.now()}@test.local`);
  let app: FastifyInstance;
  let jwt = '';
  let other = '';
  let token = '';
  const day = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);
  const call = (method: 'GET' | 'POST' | 'DELETE', path: string, auth = jwt) => app.inject({ method, url: `/integrations/apple-health${path}`, headers: { authorization: `Bearer ${auth}` } });
  const ingest = (payload: object, auth = token) => app.inject({ method: 'POST', url: '/integrations/apple-health/ingest', headers: { authorization: `Bearer ${auth}` }, payload });
  const daily = async (auth = jwt) => (await call('GET', `/daily?from=${day(10)}&to=${day(0)}`, auth)).json<{ day: string; steps: number | null; weightKg: number | null }[]>();

  beforeAll(async () => {
    app = await buildServer(
      {
        NODE_ENV: 'test',
        PORT: 0,
        DATABASE_URL: url!,
        ENCRYPTION_KEY: '0'.repeat(64),
        JWT_SECRET: 'test-only-not-a-secret-test-only-not-a-secret',
        APP_ORIGIN: 'https://nysos.example',
        RP_ID: 'localhost',
        RP_NAME: "NySo's",
        TZ: 'UTC',
        ALLOW_SIGNUP: false,
        GARMIN_MIN_SYNC_HOURS: 3,
      } satisfies Env,
      db,
    );
    const rows = await db.insert(users).values(emails.map((email) => ({ email, passwordHash: 'x' }))).returning();
    [jwt, other] = rows.map((u) => app.jwt.sign({ sub: u.id })) as [string, string];
  });
  afterAll(async () => {
    await db.delete(users).where(inArray(users.email, emails));
    await app?.close();
    await pool.end();
  });

  it('exige sesión para conectar y token propio para enviar', async () => {
    expect((await call('GET', '/', 'x')).statusCode).toBe(401);
    expect((await ingest({ steps: 1 }, jwt)).statusCode).toBe(401);
    expect((await ingest({ steps: 1 }, 'nyh_nope')).statusCode).toBe(401);
    token = (await call('POST', '/token')).json<{ token: string }>().token;
    expect(token).toMatch(/^nyh_/);
    expect((await call('GET', '/')).json()).toMatchObject({ configured: true, lastUsedAt: null });
  });

  it('guarda por día y solo lo ve su usuario', async () => {
    const res = await ingest({ steps: `9000\n8000\n1500`, stepsDates: `${day(2)}\n${day(1)}\n${day(0)}`, weight: '72,4', weightDates: day(0) });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ days: { steps: 3, sleep: 0, weight: 1, restingHr: 0 } });
    expect((await daily()).map((d) => d.steps)).toEqual([9000, 8000, 1500]);
    expect(await daily(other)).toEqual([]);
    expect((await call('GET', '/')).json<{ lastUsedAt: string | null }>().lastUsedAt).not.toBeNull();
  });

  it('el día más antiguo del envío no baja; el resto se corrige y conserva lo que no llega', async () => {
    await ingest({ steps: `100\n7500\n4000`, stepsDates: `${day(2)}\n${day(1)}\n${day(0)}` });
    const rows = await daily();
    expect(rows.map((d) => d.steps)).toEqual([9000, 7500, 4000]);
    expect(rows.at(-1)?.weightKg).toBeCloseTo(72.4);
  });

  it('sin datos o con fechas ilegibles responde 422 con explicación', async () => {
    expect((await ingest({ steps: '', stepsDates: '' })).statusCode).toBe(422);
    expect((await ingest({ steps: '1', stepsDates: 'ayer' })).json()).toMatchObject({ error: expect.stringContaining('ISO 8601') });
  });

  it('desconectar revoca el token y borra los datos', async () => {
    expect((await call('DELETE', '/')).statusCode).toBe(204);
    expect((await ingest({ steps: 1, stepsDates: day(0) })).statusCode).toBe(401);
    expect(await daily()).toEqual([]);
  });
});
