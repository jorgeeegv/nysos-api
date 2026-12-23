import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { createDb } from '../../db/client.js';
import { users } from '../../db/schema/index.js';
import { buildServer } from '../../server.js';
import type { Env } from '../../config.js';

// Integración contra Postgres real: en CI hay servicio postgres y DATABASE_URL; en local se salta si no existe.
const url = process.env.DATABASE_URL;

describe.skipIf(!url)('presupuesto y objetivos', () => {
  const { db, pool } = createDb(url ?? 'postgres://invalid');
  let app: FastifyInstance;
  const emails = [`plan-a-${Date.now()}@test.local`, `plan-b-${Date.now()}@test.local`];
  const tokens: string[] = [];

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
    for (const email of emails) {
      const [u] = await db.insert(users).values({ email, passwordHash: 'x' }).returning();
      tokens.push(app.jwt.sign({ sub: u!.id }));
    }
  });

  afterAll(async () => {
    for (const email of emails) await db.delete(users).where(eq(users.email, email));
    await app?.close();
    await pool.end();
  });

  const as = (i: number) => ({ authorization: `Bearer ${tokens[i]}` });

  it('no deja usar cuentas ni categorías de otro usuario', async () => {
    const account = async (i: number) =>
      (await app.inject({ method: 'POST', url: '/finance/accounts', headers: as(i), payload: { name: 'Principal', kind: 'checking' } })).json().id as string;
    const category = async (i: number) =>
      (await app.inject({ method: 'POST', url: '/finance/categories', headers: as(i), payload: { name: 'Comida', nature: 'need' } })).json().id as string;
    const [mine, theirs, theirCategory] = [await account(0), await account(1), await category(1)];
    const tx = { kind: 'expense', amountCents: 100, currency: 'EUR', occurredOn: '2026-12-01', accountId: mine };
    const post = async (payload: object) => (await app.inject({ method: 'POST', url: '/finance/transactions', headers: as(0), payload })).statusCode;

    expect(await post({ ...tx, accountId: theirs })).toBe(404);
    expect(await post({ ...tx, kind: 'transfer', toAccountId: theirs })).toBe(404);
    expect(await post({ ...tx, categoryId: theirCategory })).toBe(404);
    expect(await post(tx)).toBe(201);
    const child = await app.inject({ method: 'POST', url: '/finance/categories', headers: as(0), payload: { name: 'Fruta', nature: 'need', parentId: theirCategory } });
    expect(child.statusCode).toBe(404);
  });

  it('el presupuesto empieza vacío, se guarda con upsert y valida que gasto + ahorro ≤ ingresos', async () => {
    expect((await app.inject({ method: 'GET', url: '/finance/budget', headers: as(0) })).json()).toBeNull();

    const bad = await app.inject({ method: 'PUT', url: '/finance/budget', headers: as(0), payload: { monthlyIncomeCents: 1000, spendLimitCents: 900, savingsTargetCents: 200 } });
    expect(bad.statusCode).toBe(400);

    for (const spend of [150_000, 140_000]) {
      const res = await app.inject({ method: 'PUT', url: '/finance/budget', headers: as(0), payload: { monthlyIncomeCents: 250_000, spendLimitCents: spend, savingsTargetCents: 60_000 } });
      expect(res.statusCode).toBe(200);
    }
    const got = (await app.inject({ method: 'GET', url: '/finance/budget', headers: as(0) })).json();
    expect(got).toMatchObject({ monthlyIncomeCents: 250_000, spendLimitCents: 140_000, savingsTargetCents: 60_000 });
  });

  it('crea objetivos con mediciones, y nadie más puede verlos ni tocarlos', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/goals',
      headers: as(0),
      payload: { kind: 'weight', title: 'Bajar a 78 kg', unit: 'kg', startValue: 84, targetValue: 78, startDate: '2026-11-01' },
    });
    expect(created.statusCode).toBe(201);
    const goal = created.json<{ id: string; deadline: string | null }>();
    expect(goal.deadline).toBeNull();

    for (const [recordedOn, value] of [['2026-11-15', 83.1], ['2026-12-01', 82.4]] as const) {
      expect((await app.inject({ method: 'POST', url: `/goals/${goal.id}/entries`, headers: as(0), payload: { recordedOn, value } })).statusCode).toBe(201);
    }
    const list = (await app.inject({ method: 'GET', url: '/goals', headers: as(0) })).json<{ entries: { value: number }[] }[]>();
    expect(list).toHaveLength(1);
    expect(list[0]!.entries.map((e) => e.value)).toEqual([83.1, 82.4]);

    // Otro usuario: no lo ve, no puede editarlo ni añadirle mediciones.
    expect((await app.inject({ method: 'GET', url: '/goals', headers: as(1) })).json()).toEqual([]);
    expect((await app.inject({ method: 'PATCH', url: `/goals/${goal.id}`, headers: as(1), payload: { title: 'x' } })).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url: `/goals/${goal.id}/entries`, headers: as(1), payload: { recordedOn: '2026-12-02', value: 1 } })).statusCode).toBe(404);
    await app.inject({ method: 'DELETE', url: `/goals/${goal.id}`, headers: as(1) });

    // Archivar lo saca de la lista por defecto.
    expect((await app.inject({ method: 'PATCH', url: `/goals/${goal.id}`, headers: as(0), payload: { archived: true } })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/goals', headers: as(0) })).json()).toEqual([]);
    expect((await app.inject({ method: 'GET', url: '/goals?archived=true', headers: as(0) })).json()).toHaveLength(1);
  });
});
