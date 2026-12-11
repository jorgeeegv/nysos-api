import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { createDb } from '../../db/client.js';
import { accounts, budgets, pushSubscriptions, users } from '../../db/schema/index.js';
import { buildServer } from '../../server.js';
import type { Env } from '../../config.js';

const sent: { endpoint: string; body: string }[] = [];
vi.mock('web-push', async (orig) => {
  const real = await orig<typeof import('web-push')>();
  return {
    ...real,
    sendNotification: vi.fn(async (sub: { endpoint: string }, body: string) => {
      sent.push({ endpoint: sub.endpoint, body });
      return { statusCode: 201, body: '', headers: {} };
    }),
  };
});

const url = process.env.DATABASE_URL;
const titles = () => sent.map((s) => (JSON.parse(s.body) as { notification: { title: string } }).notification.title);

describe.skipIf(!url)('webhook de ingesta y avisos de finanzas', () => {
  const { db, pool } = createDb(url ?? 'postgres://invalid');
  let app: FastifyInstance;
  const email = `ingest-${Date.now()}@test.local`;
  let userId = '';
  let jwt = '';
  let ingestToken = '';
  let caixa = '';
  let cobee = '';
  const month = new Date().toISOString().slice(0, 7);
  const today = `${month}-${new Date().toISOString().slice(8, 10)}`;
  const ingest = (body: object, token = ingestToken) =>
    app.inject({ method: 'POST', url: '/finance/ingest', headers: { authorization: `Bearer ${token}` }, payload: body });

  beforeAll(async () => {
    const env = {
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
      VAPID_PUBLIC_KEY: 'B'.repeat(87),
      VAPID_PRIVATE_KEY: 'k'.repeat(43),
    } satisfies Env;
    app = await buildServer(env, db);
    const [u] = await db.insert(users).values({ email, passwordHash: 'x' }).returning();
    userId = u!.id;
    jwt = app.jwt.sign({ sub: userId });
    const [a, b] = await db
      .insert(accounts)
      .values([
        { userId, name: 'CaixaBank', kind: 'checking' },
        { userId, name: 'Cobee', kind: 'other' },
      ])
      .returning();
    caixa = a!.id;
    cobee = b!.id;
    await db.insert(pushSubscriptions).values({ userId, endpoint: `https://web.push.apple.com/${email}`, p256dh: 'p', auth: 'a' });
    await db.insert(budgets).values({ userId, monthlyIncomeCents: 200000, spendLimitCents: 10000, savingsTargetCents: 50000 });
  });

  beforeEach(() => {
    sent.length = 0;
  });

  afterAll(async () => {
    await db.delete(users).where(eq(users.email, email));
    await app?.close();
    await pool.end();
  });

  it('sin token o con token falso responde 401', async () => {
    expect((await ingest({ amount: '1 €' }, '')).statusCode).toBe(401);
    expect((await ingest({ amount: '1 €' }, 'nyf_nope')).statusCode).toBe(401);
  });

  it('crea el token con cuenta por defecto y solo lo enseña una vez', async () => {
    const res = await app.inject({ method: 'POST', url: '/finance/ingest-token', headers: { authorization: `Bearer ${jwt}` }, payload: { defaultAccountId: caixa } });
    expect(res.statusCode).toBe(200);
    ingestToken = res.json<{ token: string }>().token;
    expect(ingestToken).toMatch(/^nyf_/);
    const info = await app.inject({ method: 'GET', url: '/finance/ingest-token', headers: { authorization: `Bearer ${jwt}` } });
    expect(info.json()).toMatchObject({ configured: true, defaultAccountId: caixa });
    expect(info.body).not.toContain(ingestToken);
  });

  it('pago con Cartera: pendiente, en la cuenta por defecto y con aviso push', async () => {
    const res = await ingest({ amount: '12,34 €', merchant: 'MERCADONA', card: 'Visa CaixaBank' });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ kind: 'expense', amountCents: 1234, merchant: 'Mercadona', accountId: caixa, duplicate: false });
    await vi.waitFor(() => expect(titles()).toContain('💸 −12,34 € · Mercadona'));
    const pending = await app.inject({ method: 'GET', url: '/finance/transactions/pending', headers: { authorization: `Bearer ${jwt}` } });
    expect(pending.json()).toEqual([expect.objectContaining({ status: 'pending', source: 'shortcut', amountCents: 1234 })]);
  });

  it('la notificación del banco del mismo pago no lo duplica', async () => {
    const res = await ingest({ text: 'Compra de 12,34 € en MERCADONA con tu tarjeta' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ duplicate: true });
    await new Promise((r) => setTimeout(r, 50));
    expect(sent).toHaveLength(0);
  });

  it('elige la cuenta por nombre y avisa al pasar del 80 % del presupuesto', async () => {
    const res = await ingest({ text: 'Has pagado 70,00 € en Restaurante Pepe', account: 'Cobee' });
    expect(res.json()).toMatchObject({ accountId: cobee, amountCents: 7000, merchant: 'Restaurante Pepe' });
    await vi.waitFor(() => expect(titles()).toEqual(expect.arrayContaining([expect.stringContaining('82 % del presupuesto')])));
  });

  it('el aviso de presupuesto no se repite y el de tope superado sale una vez', async () => {
    await ingest({ amount: 1, merchant: 'Kiosco' });
    await vi.waitFor(() => expect(titles()).toHaveLength(1));
    await new Promise((r) => setTimeout(r, 50));
    expect(titles().some((t) => t.includes('presupuesto'))).toBe(false);

    sent.length = 0;
    await app.inject({
      method: 'POST',
      url: '/finance/transactions',
      headers: { authorization: `Bearer ${jwt}` },
      payload: { kind: 'expense', amountCents: 2000, occurredOn: today, accountId: caixa },
    });
    await vi.waitFor(() => expect(titles()).toEqual(['🚨 Has superado el presupuesto del mes']));
  });

  it('un ingreso por notificación es ingreso', async () => {
    const res = await ingest({ text: 'Has recibido una transferencia de 1.850,00 € de ACME SL' });
    expect(res.json()).toMatchObject({ kind: 'income', amountCents: 185000 });
    // El aviso sale en segundo plano: esperarlo para que no caiga en el test siguiente.
    await vi.waitFor(() => expect(titles()).toEqual([expect.stringContaining('+1850,00')]));
  });

  it('revisar: PATCH confirma y valida que la cuenta sea del usuario', async () => {
    const [p] = (await app.inject({ method: 'GET', url: '/finance/transactions/pending', headers: { authorization: `Bearer ${jwt}` } })).json<{ id: string }[]>();
    const bad = await app.inject({ method: 'PATCH', url: `/finance/transactions/${p!.id}`, headers: { authorization: `Bearer ${jwt}` }, payload: { accountId: '00000000-0000-4000-8000-000000000000' } });
    expect(bad.statusCode).toBe(404);
    const ok = await app.inject({ method: 'PATCH', url: `/finance/transactions/${p!.id}`, headers: { authorization: `Bearer ${jwt}` }, payload: { status: 'confirmed', note: 'ok' } });
    expect(ok.json()).toMatchObject({ status: 'confirmed', note: 'ok' });
  });

  it('con los avisos de nuevos movimientos apagados no se envía nada', async () => {
    await app.inject({ method: 'PUT', url: '/finance/notifications', headers: { authorization: `Bearer ${jwt}` }, payload: { newTransactions: false, budget: true } });
    await ingest({ amount: '3,10 €', merchant: 'Bar' });
    await new Promise((r) => setTimeout(r, 100));
    expect(sent).toHaveLength(0);
  });

  it('rotar el token invalida el anterior', async () => {
    const old = ingestToken;
    await app.inject({ method: 'POST', url: '/finance/ingest-token', headers: { authorization: `Bearer ${jwt}` }, payload: {} });
    expect((await ingest({ amount: 1 }, old)).statusCode).toBe(401);
  });
});
